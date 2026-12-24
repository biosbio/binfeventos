import { prisma } from "@/shared/lib/prisma";
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/shared/errors";
import { writeAudit, sanitizeForAudit, assertOrgActive } from "@/shared/audit";
import type { AuthContext } from "@/shared/auth";
import { assertEventOrganizer, hasApprovedEventStaffRole } from "@/modules/event-staff/service";
import type { BoxOfficeSaleInput, CloseShiftInput, OpenShiftInput } from "./schemas";
import type { CreateOrderInput } from "@/modules/sales/schemas";

// ============================================================
// Módulo boxoffice — bilheteira física (Domínio 6).
//
// Regras (documento mestre, secção 7):
// 1. Venda presencial usa o MESMO motor de encomendas — o
//    inventário central é atualizado imediatamente (Order.channel
//    = BOX_OFFICE, Order.shiftId liga a venda ao turno).
// 2. Pagamento a dinheiro segue o MESMO fluxo de confirmação
//    do módulo payments (INITIATED → confirmPayment) para que a
//    encomenda seja confirmada, o hold consumido e os bilhetes
//    emitidos de forma idempotente.
// 3. Turno regista operador, fundo inicial, vendas, movimentos
//    autorizados, esperado, contado, diferença e responsável.
// 4. Fecho com diferença é PERMITIDO: divergência registada
//    (differenceCents + notes), lançamento CASH_DIFFERENCE no
//    livro-razão e depósito em COUNTED — nunca ignorada.
// 5. Segregação anti-fraude (F1/F4/F5/F-05): quem opera o turno
//    não regista saídas de caixa do próprio turno, não confirma
//    o próprio depósito nem apaga a própria diferença; fechar
//    turno alheio só admin com justificação registada; fundo de
//    abertura confirmado por outra pessoa ou pendente registado.
// ============================================================

/** Admin da organização (ou da plataforma) para exceções registadas. */
function isCashAdmin(ctx: AuthContext): boolean {
  return ctx.permissions.has("org:manage") || ctx.permissions.has("admin:platform");
}

/** Escopo: posto da organização do contexto. */
async function scopedStation(ctx: AuthContext, stationCode: string) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  await assertOrgActive(ctx.organizationId);
  const station = await prisma.boxOfficeStation.findUnique({
    where: { organizationId_code: { organizationId: ctx.organizationId, code: stationCode } },
  });
  if (!station) throw new NotFoundError("Posto");
  if (station.status !== "ACTIVE") throw new BusinessRuleError("Posto suspenso ou encerrado.");
  return station;
}

/** Abrir turno: um turno aberto por operador por posto. */
export async function openShift(ctx: AuthContext, input: OpenShiftInput) {
  const station = await scopedStation(ctx, input.stationCode);
  const isEventStaff = !ctx.permissions.has("shift:open");
  let eventId: string | null = null;
  if (isEventStaff) {
    if (!input.eventId || !(await hasApprovedEventStaffRole(ctx, input.eventId, "SELLER"))) {
      throw new ForbiddenError("shift:open");
    }
    if (
      !station.venueId ||
      !(await prisma.eventSession.findFirst({
        where: { eventId: input.eventId, venueId: station.venueId },
        select: { id: true },
      }))
    ) {
      throw new ForbiddenError("event-staff-station-scope");
    }
    eventId = input.eventId;
  }

  const open = await prisma.cashShift.findFirst({
    where: {
      stationId: station.id,
      operatorUserId: ctx.userId,
      status: { in: ["OPEN", "CLOSING"] },
    },
    select: { id: true },
  });
  if (open) throw new ConflictError("Já existe um turno aberto neste posto para si.");

  // F5: fundo de abertura não é autodeclarado como confirmado. Quem
  // confirma tem de ser outra pessoa da organização; sem confirmador, o
  // fundo fica registado como pendente de confirmação (auditoria +
  // resposta) e a confirmação do depósito por outra pessoa é que fecha
  // o ciclo sobre o esperado que inclui esse fundo.
  const floatConfirmedByUserId = input.floatConfirmedByUserId ?? null;
  if (floatConfirmedByUserId) {
    if (floatConfirmedByUserId === ctx.userId) {
      throw new BusinessRuleError(
        "O fundo de abertura tem de ser confirmado por outra pessoa, não pelo operador do turno.",
      );
    }
    const confirmerMembership = await prisma.orgMembership.findFirst({
      where: {
        organizationId: ctx.organizationId!,
        userId: floatConfirmedByUserId,
        acceptedAt: { not: null },
        user: { status: "ACTIVE" },
      },
      select: { id: true },
    });
    if (!confirmerMembership) {
      throw new BusinessRuleError(
        "Quem confirma o fundo de abertura tem de ser um membro ativo da organização.",
      );
    }
  }
  const openingFloatConfirmation =
    input.openingFloatCents === 0
      ? "NOT_REQUIRED"
      : floatConfirmedByUserId
        ? "CONFIRMED_BY_OTHER"
        : "PENDING_CONFIRMATION";

  const shift = await prisma.$transaction(async (tx) => {
    const created = await tx.cashShift.create({
      data: {
        organizationId: ctx.organizationId!,
        eventId,
        stationId: station.id,
        operatorUserId: ctx.userId,
        status: "OPEN",
        openedAtLocal: new Date(), // fuso do posto — simplificação MVP
        openingFloatCents: input.openingFloatCents,
        expectedCents: input.openingFloatCents,
      },
      select: { id: true },
    });
    await writeAudit(
      {
        organizationId: ctx.organizationId!,
        actorUserId: ctx.userId,
        action: "shift.opened",
        critical: true,
        after: sanitizeForAudit({
          shiftId: created.id,
          station: station.code,
          openingFloatCents: input.openingFloatCents,
          openingFloatConfirmation,
          floatConfirmedByUserId,
        }),
      },
      tx,
    );
    return created;
  });

  return { ...shift, openingFloatConfirmation, floatConfirmedByUserId };
}

/**
 * Venda presencial: cria encomenda no motor central com canal
 * BOX_OFFICE e confirma pagamento a dinheiro pelo fluxo normal
 * (INITIATED → confirmPayment), emitindo os bilhetes.
 */
export async function boxOfficeSale(ctx: AuthContext, input: BoxOfficeSaleInput) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  const station = await scopedStation(ctx, input.stationCode);

  const hold = await prisma.inventoryHold.findUnique({
    where: { id: input.holdId },
    select: { organizationId: true, userId: true, session: { select: { eventId: true } } },
  });
  if (
    !hold ||
    hold.organizationId !== ctx.organizationId ||
    hold.userId !== ctx.userId
  ) {
    throw new ForbiddenError("boxoffice-hold-not-owned");
  }
  const isEventSeller = !ctx.permissions.has("boxoffice:sell");
  if (
    isEventSeller &&
    !(await hasApprovedEventStaffRole(ctx, hold.session.eventId, "SELLER"))
  ) {
    throw new ForbiddenError("boxoffice:sell");
  }

  const shift = await prisma.cashShift.findFirst({
    where: {
      stationId: station.id,
      operatorUserId: ctx.userId,
      status: "OPEN",
      ...(isEventSeller ? { eventId: hold.session.eventId } : {}),
    },
    select: { id: true },
  });
  if (!shift) throw new BusinessRuleError("Abra um turno antes de vender.");

  // Reutiliza o motor de vendas (mesmas regras, cálculo server-side)
  const { createOrder } = await import("@/modules/sales/service");
  const checkoutInput: CreateOrderInput = {
    holdId: input.holdId,
    buyerName: input.buyerName,
    buyerEmail: input.buyerEmail,
    attendees: input.attendees,
  };
  const order = await createOrder(
    {
      ...ctx,
      permissions: new Set([...ctx.permissions, "boxoffice:sell", "order:create"]),
    },
    checkoutInput
  );

  // Marca canal BOX_OFFICE e liga ao turno
  await prisma.order.update({
    where: { id: order.orderId },
    data: { channel: "BOX_OFFICE", shiftId: shift.id },
  });

  if (input.method !== "CASH") {
    if (!input.providerCode) throw new BusinessRuleError("Selecione um prestador de pagamento.");
    const { initiatePayment } = await import("@/modules/payments/service");
    const payment = await initiatePayment(
      { ...ctx, permissions: new Set([...ctx.permissions, "boxoffice:sell"]) },
      {
        orderId: order.orderId,
        providerCode: input.providerCode,
        method: input.method,
      },
    );
    return { ...order, payment };
  }

  // Pagamento a dinheiro: prestador CASH (seed), mesmo fluxo de confirmação
  const provider = await prisma.paymentProvider.findFirst({
    where: { code: "cash", isActive: true },
  });
  if (!provider) throw new NotFoundError("Prestador CASH (executar seed).");

  // Cria em INITIATED com providerRef próprio; confirmPayment emite bilhetes
  const payment = await prisma.payment.create({
    data: {
      organizationId: ctx.organizationId!,
      orderId: order.orderId,
      providerId: provider.id,
      method: "CASH",
      status: "INITIATED",
      amountCents: order.totalCents,
      currency: order.currency,
    },
    select: { id: true },
  });
  const providerRef = `cash-${payment.id}`;
  await prisma.payment.update({
    where: { id: payment.id },
    data: { providerRef },
  });

  // Confirmação idempotente: encomenda CONFIRMED + hold consumido
  // + inventário vendido + bilhetes emitidos
  const { confirmPayment } = await import("@/modules/payments/service");
  await confirmPayment(providerRef, { source: "box_office_cash", shiftId: shift.id });

  await writeAudit({
    organizationId: ctx.organizationId!,
    actorUserId: ctx.userId,
    action: "payment.confirmed",
    after: sanitizeForAudit({
      paymentId: payment.id,
      orderId: order.orderId,
      method: "CASH",
      shiftId: shift.id,
    }),
  });

  return order;
}

/**
 * Registar movimento de caixa (não-venda) — F1/F-05.
 *
 * - Saídas (CASH_OUT/REFUND_PAID): só por utilizador com `cash:movement`
 *   (ou admin da plataforma) QUE NÃO seja o operador do turno — é essa
 *   segunda pessoa que autoriza; autoautorização do operador/organizador
 *   vendedor deixa de existir. Teto: nunca acima do esperado do turno.
 * - REFUND_PAID: só com `refundId` de reembolso APPROVED/PROCESSING da
 *   mesma organização, valor exatamente igual, pagamento original em
 *   dinheiro e pagador diferente de quem aprovou o reembolso. O reembolso
 *   passa a PROCESSING; a conclusão continua em finance/refunds.
 * - CASH_IN: só o operador do turno, ou admin com justificação registada.
 * - Tudo numa transação com lock do turno + auditoria crítica (falha de
 *   auditoria faz rollback do movimento).
 */
export async function registerCashMovement(
  ctx: AuthContext,
  input: {
    shiftId: string;
    type: "CASH_IN" | "CASH_OUT" | "REFUND_PAID";
    amountCents: number;
    reason: string;
    refundId?: string;
  }
) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new BusinessRuleError("O valor do movimento tem de ser positivo.");
  }
  const shift = await prisma.cashShift.findUnique({ where: { id: input.shiftId } });
  if (!shift || shift.organizationId !== ctx.organizationId) throw new NotFoundError("Turno");
  if (shift.status !== "OPEN" && shift.status !== "CLOSING") {
    throw new ConflictError("Turno fechado não aceita movimentos.");
  }

  const isOperator = shift.operatorUserId === ctx.userId;
  const isExit = input.type !== "CASH_IN";

  if (isExit) {
    if (!ctx.permissions.has("cash:movement") && !ctx.permissions.has("admin:platform")) {
      throw new ForbiddenError("cash:movement");
    }
    if (isOperator) {
      throw new BusinessRuleError(
        "Quem opera o turno não regista saídas da própria caixa: é preciso outra pessoa com cash:movement.",
      );
    }
    if (input.amountCents > shift.expectedCents) {
      throw new BusinessRuleError(
        "A saída não pode exceder o valor esperado em caixa neste turno.",
      );
    }
  } else if (!isOperator) {
    // Mexer na caixa alheia: só admin, com justificação registada.
    if (!isCashAdmin(ctx) || input.reason.trim().length < 10) {
      throw new ForbiddenError("cash:movement");
    }
  }

  let refund: {
    id: string;
    organizationId: string;
    amountCents: number;
    status: string;
    approvedByUserId: string | null;
    payment: { method: string };
  } | null = null;
  if (input.type === "REFUND_PAID") {
    if (!input.refundId) {
      throw new BusinessRuleError("REFUND_PAID exige o refundId de um reembolso aprovado.");
    }
    refund = await prisma.refund.findUnique({
      where: { id: input.refundId },
      select: {
        id: true,
        organizationId: true,
        amountCents: true,
        status: true,
        approvedByUserId: true,
        payment: { select: { method: true } },
      },
    });
    if (!refund || refund.organizationId !== ctx.organizationId) {
      throw new NotFoundError("Reembolso");
    }
    if (refund.status !== "APPROVED" && refund.status !== "PROCESSING") {
      throw new ConflictError("Só reembolsos aprovados podem ser pagos em caixa.");
    }
    if (input.amountCents !== refund.amountCents) {
      throw new BusinessRuleError(
        "O valor pago em caixa tem de ser exatamente o valor do reembolso aprovado.",
      );
    }
    if (refund.payment.method !== "CASH") {
      throw new BusinessRuleError(
        "Reembolso de pagamento que não foi em dinheiro não sai da caixa: devolve-se pelo meio original.",
      );
    }
    if (refund.approvedByUserId && refund.approvedByUserId === ctx.userId) {
      throw new BusinessRuleError(
        "Segregação de funções: quem aprovou o reembolso não o paga em caixa.",
      );
    }
  } else if (input.refundId) {
    throw new BusinessRuleError("refundId só é aceite em movimentos REFUND_PAID.");
  }

  const movement = await prisma.$transaction(async (tx) => {
    // Lock do turno: teto e estado são revalidados sobre valores frescos,
    // sem corrida com fecho/venda/movimento concorrente.
    await tx.$queryRaw`SELECT "id" FROM "cash_shifts" WHERE "id" = ${shift.id}::uuid FOR UPDATE`;
    const fresh = await tx.cashShift.findUnique({
      where: { id: shift.id },
      select: { status: true, expectedCents: true, operatorUserId: true },
    });
    if (!fresh || (fresh.status !== "OPEN" && fresh.status !== "CLOSING")) {
      throw new ConflictError("Turno fechado não aceita movimentos.");
    }
    if (isExit && fresh.operatorUserId === ctx.userId) {
      throw new BusinessRuleError(
        "Quem opera o turno não regista saídas da própria caixa.",
      );
    }
    if (isExit && input.amountCents > fresh.expectedCents) {
      throw new BusinessRuleError(
        "A saída não pode exceder o valor esperado em caixa neste turno.",
      );
    }

    if (refund) {
      const alreadyPaid = await tx.cashMovement.findFirst({
        where: { refundId: refund.id },
        select: { id: true },
      });
      if (alreadyPaid) {
        throw new ConflictError("Este reembolso já foi pago em caixa.");
      }
      const claimed = await tx.refund.updateMany({
        where: {
          id: refund.id,
          organizationId: ctx.organizationId!,
          status: { in: ["APPROVED", "PROCESSING"] },
        },
        data: { status: "PROCESSING" },
      });
      if (claimed.count !== 1) {
        throw new ConflictError("O reembolso já não está aprovado para pagamento.");
      }
    }

    const delta = input.type === "CASH_IN" ? input.amountCents : -input.amountCents;
    const shifted = await tx.cashShift.updateMany({
      where: {
        id: shift.id,
        status: { in: ["OPEN", "CLOSING"] },
        ...(isExit ? { expectedCents: { gte: input.amountCents } } : {}),
      },
      data: { expectedCents: { increment: delta } },
    });
    if (shifted.count !== 1) {
      throw new ConflictError("O turno foi alterado durante o movimento. Recarregue a caixa.");
    }

    const created = await tx.cashMovement.create({
      data: {
        shiftId: shift.id,
        type: input.type,
        amountCents: input.amountCents,
        reason: input.reason,
        // Saída: quem regista é a segunda pessoa que autoriza. Entrada do
        // próprio operador não tem autorizador; entrada de admin, ele.
        authorizedByUserId: isExit || !isOperator ? ctx.userId : null,
        registeredByUserId: ctx.userId,
        refundId: refund?.id ?? null,
      },
      select: { id: true },
    });

    await writeAudit(
      {
        organizationId: ctx.organizationId!,
        actorUserId: ctx.userId,
        // TODO(audit): acrescentar "cash.movement_registered" à união
        // AuditAction em shared/audit.ts (fora dos ficheiros deste agente).
        action: "cash.movement_registered" as never,
        critical: true,
        before: sanitizeForAudit({ shiftId: shift.id, expectedCents: fresh.expectedCents }),
        after: sanitizeForAudit({
          movementId: created.id,
          shiftId: shift.id,
          operatorUserId: fresh.operatorUserId,
          type: input.type,
          amountCents: input.amountCents,
          reason: input.reason,
          refundId: refund?.id ?? null,
          expectedCents: fresh.expectedCents + delta,
        }),
      },
      tx,
    );
    return created;
  });

  return { movementId: movement.id, shiftId: shift.id, type: input.type };
}

/**
 * Fechar turno: contagem, diferença registada (nunca ignorada) — F-05.
 * Só o operador do turno fecha o seu turno (com shift:close, como
 * vendedor do evento, ou sendo admin). Turno alheio: só admin da
 * organização/plataforma e com justificação registada — organizador do
 * evento NÃO fecha o turno de outro vendedor.
 */
export async function closeShift(ctx: AuthContext, input: CloseShiftInput) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  const shift = await prisma.cashShift.findUnique({
    where: { id: input.shiftId },
    include: { organization: { select: { currency: true } } },
  });
  if (!shift || shift.organizationId !== ctx.organizationId) throw new NotFoundError("Turno");

  const isOperator = shift.operatorUserId === ctx.userId;
  const justification =
    input.adminJustification?.trim() ||
    (input.differenceNotes && input.differenceNotes.trim().length >= 10
      ? input.differenceNotes.trim()
      : null);
  if (isOperator) {
    if (
      !ctx.permissions.has("shift:close") &&
      !isCashAdmin(ctx) &&
      (!shift.eventId || !(await hasApprovedEventStaffRole(ctx, shift.eventId, "SELLER")))
    ) {
      throw new ForbiddenError("shift:close");
    }
  } else {
    if (!isCashAdmin(ctx)) throw new ForbiddenError("shift:close");
    if (!justification) {
      throw new BusinessRuleError(
        "Fechar o turno de outra pessoa exige justificação registada (mín. 10 caracteres).",
      );
    }
  }
  if (shift.status !== "OPEN" && shift.status !== "CLOSING") {
    throw new ConflictError("Turno já fechado.");
  }

  const result = await prisma.$transaction(async (tx) => {
    // Lock + claim de estado: fechos concorrentes não criam dois depósitos
    // nem duas diferenças, e a diferença usa o esperado fresco.
    await tx.$queryRaw`SELECT "id" FROM "cash_shifts" WHERE "id" = ${shift.id}::uuid FOR UPDATE`;
    const fresh = await tx.cashShift.findUnique({
      where: { id: shift.id },
      select: { status: true, expectedCents: true, operatorUserId: true },
    });
    if (!fresh || (fresh.status !== "OPEN" && fresh.status !== "CLOSING")) {
      throw new ConflictError("Turno já fechado.");
    }
    const differenceCents = input.countedCents - fresh.expectedCents;

    const claimed = await tx.cashShift.updateMany({
      where: { id: shift.id, status: { in: ["OPEN", "CLOSING"] } },
      data: {
        status: "CLOSED",
        countedCents: input.countedCents,
        differenceCents,
        differenceNotes:
          input.differenceNotes ??
          (differenceCents !== 0 ? "Diferença sem notas adicionais." : null),
        closedAt: new Date(),
        closedByUserId: ctx.userId,
      },
    });
    if (claimed.count !== 1) throw new ConflictError("Turno já fechado.");

    // Diferença é sempre registada no livro-razão (CASH_DIFFERENCE)
    if (differenceCents !== 0) {
      await tx.financialLedgerEntry.create({
        data: {
          organizationId: shift.organizationId,
          type: "CASH_DIFFERENCE",
          amountCents: differenceCents,
          currency: shift.organization.currency,
          description: `Turno ${shift.id}: diferença de caixa`,
          approvedByUserId: ctx.userId,
        },
      });
    }

    // Depósito inicial: valor contado fica em COUNTED
    await tx.cashDeposit.create({
      // A dívida pendente conserva o valor esperado da caixa, mesmo quando
      // o vendedor entrega menos dinheiro. O organizador lança o recebido
      // real e decide se mantém ou encerra a diferença.
      data: {
        shiftId: shift.id,
        amountCents: Math.max(input.countedCents, fresh.expectedCents),
        outstandingCents: Math.max(input.countedCents, fresh.expectedCents),
        status: "COUNTED",
      },
    });

    await writeAudit(
      {
        organizationId: shift.organizationId,
        actorUserId: ctx.userId,
        action: "shift.difference_recorded",
        critical: true,
        before: sanitizeForAudit({ expectedCents: fresh.expectedCents }),
        after: sanitizeForAudit({
          shiftId: shift.id,
          operatorUserId: fresh.operatorUserId,
          closedByOtherAdmin: !isOperator,
          adminJustification: isOperator ? null : justification,
          countedCents: input.countedCents,
          differenceCents,
        }),
      },
      tx,
    );
    return { differenceCents };
  });

  return { shiftId: shift.id, differenceCents: result.differenceCents, status: "CLOSED" };
}

/**
 * Âmbito de quem confirma um depósito (F4/F5/F-05):
 * - nunca o operador do turno (não confirma o próprio dinheiro nem apaga
 *   a própria diferença com clearDifference);
 * - admin da organização/plataforma confirma qualquer depósito da org;
 * - turno de evento: só o organizador desse evento (permissão de
 *   organização não salta para eventos alheios);
 * - turno sem evento: exige `cash:deposit`.
 */
async function assertDepositConfirmer(
  ctx: AuthContext,
  shift: { operatorUserId: string; eventId: string | null },
) {
  if (shift.operatorUserId === ctx.userId) {
    throw new BusinessRuleError(
      "Quem operou o turno não confirma o próprio depósito nem apaga a própria diferença: é preciso outra pessoa.",
    );
  }
  if (isCashAdmin(ctx)) return;
  if (shift.eventId) {
    await assertEventOrganizer(ctx, shift.eventId);
    return;
  }
  if (!ctx.permissions.has("cash:deposit")) throw new ForbiddenError("cash:deposit");
}

/** Organização confirma que recebeu o dinheiro contado no fecho do turno. */
export async function confirmCashDeposit(ctx: AuthContext, input: { depositId: string; receivedCents: number; clearDifference: boolean; differenceNotes?: string }) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  const deposit = await prisma.cashDeposit.findUnique({
    where: { id: input.depositId },
    include: {
      shift: {
        select: {
          id: true,
          organizationId: true,
          eventId: true,
          status: true,
          operatorUserId: true,
        },
      },
    },
  });
  if (!deposit || deposit.shift.organizationId !== ctx.organizationId) {
    throw new NotFoundError("Entrega de caixa");
  }
  await assertDepositConfirmer(ctx, deposit.shift);
  if (deposit.status === "CONFIRMED") throw new ConflictError("Esta entrega já foi confirmada.");
  if (!["COUNTED", "HANDED_OVER", "DEPOSITED"].includes(deposit.status)) {
    throw new BusinessRuleError("Esta entrega não pode ser confirmada neste estado.");
  }
  if (input.receivedCents < 0) throw new BusinessRuleError("O valor recebido não pode ser negativo.");
  const outstandingCents = deposit.outstandingCents || deposit.amountCents;
  if (input.receivedCents > outstandingCents) throw new BusinessRuleError("O valor recebido não pode exceder o valor pendente.");
  const remainingCents = outstandingCents - input.receivedCents;
  if (remainingCents > 0 && input.clearDifference && (input.differenceNotes?.trim().length ?? 0) < 10) {
    throw new BusinessRuleError("Justifique a diferença após conversar pessoalmente com o vendedor (mín. 10 caracteres).");
  }
  const cleared = remainingCents === 0 || input.clearDifference;

  await prisma.$transaction(async (tx) => {
    const changed = await tx.cashDeposit.updateMany({
      where: {
        id: deposit.id,
        status: { in: ["COUNTED", "HANDED_OVER", "DEPOSITED"] },
      },
      data: {
        status: cleared ? "CONFIRMED" : "COUNTED",
        outstandingCents: cleared ? 0 : remainingCents,
        receivedCents: { increment: input.receivedCents },
        ...(input.differenceNotes?.trim() ? { differenceNotes: input.differenceNotes.trim() } : {}),
        handedToUserId: ctx.userId,
        ...(cleared ? { confirmedAt: new Date() } : {}),
      },
    });
    if (changed.count !== 1) throw new ConflictError("Esta entrega já foi confirmada.");
    if (cleared) await tx.cashShift.update({ where: { id: deposit.shift.id }, data: { status: "RECONCILED" } });
    await writeAudit(
      {
        organizationId: ctx.organizationId!,
        actorUserId: ctx.userId,
        action: "cash.deposit_received",
        critical: true,
        after: sanitizeForAudit({ depositId: deposit.id, shiftId: deposit.shift.id, operatorUserId: deposit.shift.operatorUserId, receivedCents: input.receivedCents, remainingCents: cleared ? 0 : remainingCents, clearDifference: input.clearDifference, differenceNotes: input.differenceNotes }),
      },
      tx,
    );
  });

  return { depositId: deposit.id, status: cleared ? "CONFIRMED" : "COUNTED", receivedCents: input.receivedCents, outstandingCents: cleared ? 0 : remainingCents };
}

/** Confirma, numa operação, os depósitos pendentes do mesmo evento/vendedor. */
export async function confirmCashDeposits(ctx: AuthContext, input: { depositIds: string[]; receivedCents: number; clearDifference: boolean; differenceNotes?: string }) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  const deposits = await prisma.cashDeposit.findMany({
    where: { id: { in: input.depositIds }, status: { in: ["COUNTED", "HANDED_OVER", "DEPOSITED"] }, shift: { organizationId: ctx.organizationId } },
    include: { shift: { select: { id: true, organizationId: true, operatorUserId: true, eventId: true } } },
    orderBy: { createdAt: "asc" },
  });
  if (!deposits.length || deposits.length !== new Set(input.depositIds).size) throw new NotFoundError("Valores pendentes de recebimento");
  const first = deposits[0];
  if (!first) throw new NotFoundError("Valores pendentes de recebimento");
  if (deposits.some((deposit) => deposit.shift.operatorUserId !== first.shift.operatorUserId || deposit.shift.eventId !== first.shift.eventId)) {
    throw new BusinessRuleError("Agrupe apenas valores do mesmo vendedor e evento.");
  }
  // Mesmo âmbito da confirmação individual: nunca o operador, organizador
  // só do seu evento, admin da org para o resto.
  await assertDepositConfirmer(ctx, first.shift);
  const totalOutstanding = deposits.reduce((sum, deposit) => sum + (deposit.outstandingCents || deposit.amountCents), 0);
  if (input.receivedCents > totalOutstanding) throw new BusinessRuleError("O valor recebido não pode exceder o total pendente do evento.");
  if (input.receivedCents < 0) throw new BusinessRuleError("O valor recebido não pode ser negativo.");
  const differenceCents = totalOutstanding - input.receivedCents;
  if (differenceCents > 0 && input.clearDifference && (input.differenceNotes?.trim().length ?? 0) < 10) throw new BusinessRuleError("Justifique a diferença após conversar pessoalmente com o vendedor (mín. 10 caracteres).");

  let remainingReceived = input.receivedCents;
  const updates: { id: string; shiftId: string; received: number; outstanding: number; cleared: boolean }[] = [];
  for (const deposit of deposits) {
    const due = deposit.outstandingCents || deposit.amountCents;
    const received = Math.min(due, remainingReceived);
    remainingReceived -= received;
    const outstanding = due - received;
    const cleared = outstanding === 0 || input.clearDifference;
    updates.push({ id: deposit.id, shiftId: deposit.shiftId, received, outstanding: cleared ? 0 : outstanding, cleared });
  }

  await prisma.$transaction(async (tx) => {
    for (const update of updates) {
      const changed = await tx.cashDeposit.updateMany({
        where: { id: update.id, status: { in: ["COUNTED", "HANDED_OVER", "DEPOSITED"] } },
        data: {
          status: update.cleared ? "CONFIRMED" : "COUNTED",
          outstandingCents: update.outstanding,
          receivedCents: { increment: update.received },
          handedToUserId: ctx.userId,
          ...(input.differenceNotes?.trim() ? { differenceNotes: input.differenceNotes.trim() } : {}),
          ...(update.cleared ? { confirmedAt: new Date() } : {}),
        },
      });
      if (changed.count !== 1) throw new ConflictError("Um dos valores já foi atualizado. Recarregue a caixa.");
    }
    for (const shiftId of new Set(updates.filter((u) => u.cleared).map((u) => u.shiftId))) {
      const unsettled = await tx.cashDeposit.count({ where: { shiftId, status: { in: ["COUNTED", "HANDED_OVER", "DEPOSITED"] } } });
      if (!unsettled) await tx.cashShift.update({ where: { id: shiftId }, data: { status: "RECONCILED" } });
    }
    await writeAudit(
      {
        organizationId: ctx.organizationId!,
        actorUserId: ctx.userId,
        action: "cash.deposit_received",
        critical: true,
        after: sanitizeForAudit({ depositIds: updates.map((u) => u.id), operatorUserId: first.shift.operatorUserId, receivedCents: input.receivedCents, pendingDifferenceCents: input.clearDifference ? 0 : differenceCents, clearDifference: input.clearDifference, differenceNotes: input.differenceNotes }),
      },
      tx,
    );
  });
  return { depositIds: updates.map((u) => u.id), receivedCents: input.receivedCents, outstandingCents: input.clearDifference ? 0 : differenceCents, status: input.clearDifference || differenceCents === 0 ? "CONFIRMED" : "COUNTED" };
}
