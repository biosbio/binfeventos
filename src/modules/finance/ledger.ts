import { prisma } from "@/shared/lib/prisma";
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/shared/errors";
import { writeAudit, sanitizeForAudit } from "@/shared/audit";
import type { AuthContext } from "@/shared/auth";
import type { AdjustLedgerInput } from "./schemas";

// ============================================================
// Módulo finance — liquidações, reservas e livro-razão (Domínio 5).
//
// Regras (documento mestre, secções 9 e 11 + SEC-17):
// 1. Livro-razão IMUTÁVEL: lançamentos confirmados nunca são
//    apagados/sobrescritos; correções = lançamentos compensatórios
//    (compensatesEntryId) com dupla aprovação.
// 2. Liquidação: bruto − comissão − taxas prestador − reembolsos −
//    contestações = líquido; líquido − reservas = a liquidar.
// 3. Dupla aprovação em liquidações (preparer ≠ approver) e em
//    compensações/reservas: segunda pessoa distinta, com a mesma
//    permissão na organização, passada e validada no servidor (F7).
//    NOTA: as rotas/schemas ainda não passam `secondApproverUserId`;
//    até ligarem, estas operações recusam (fail-closed), nunca executam
//    com uma só pessoa.
// 4. Reservas financeiras baseadas no risco, com condições de
//    libertação explícitas.
// ============================================================

/**
 * F7 — dupla aprovação real: exige uma segunda pessoa, diferente de quem
 * pede, membro aceite desta organização com a permissão indicada (ou
 * PLATFORM_ADMIN). Sem fluxo de pedidos pendentes, o aprovador é passado
 * explicitamente e validado aqui; ausência = recusa.
 */
async function assertSecondApprover(
  ctx: AuthContext,
  secondApproverUserId: string | undefined,
  permission: string,
): Promise<string> {
  if (!secondApproverUserId) {
    throw new BusinessRuleError(
      "Dupla aprovação obrigatória: indique a segunda pessoa que aprovou esta operação.",
    );
  }
  if (secondApproverUserId === ctx.userId) {
    throw new BusinessRuleError("Dupla aprovação: a segunda pessoa tem de ser diferente de quem pede.");
  }
  const approver = await prisma.user.findUnique({
    where: { id: secondApproverUserId },
    select: {
      status: true,
      platformRole: true,
      memberships: {
        where: { organizationId: ctx.organizationId!, acceptedAt: { not: null } },
        select: {
          role: {
            select: {
              rolePermissions: { select: { permission: { select: { code: true } } } },
            },
          },
        },
      },
    },
  });
  const hasPermission =
    approver?.status === "ACTIVE" &&
    (approver.platformRole === "PLATFORM_ADMIN" ||
      approver.memberships.some((m) =>
        m.role.rolePermissions.some((rp) => rp.permission.code === permission),
      ));
  if (!hasPermission) {
    throw new BusinessRuleError(
      "A segunda pessoa indicada não tem permissão para aprovar esta operação nesta organização.",
    );
  }
  return secondApproverUserId;
}

/** Preparar liquidação do período (cálculo server-side agregado). */
export async function prepareSettlement(
  ctx: AuthContext,
  input: { periodStart: Date; periodEnd: Date }
) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("settlement:prepare")) throw new ForbiddenError("settlement:prepare");
  const { periodStart, periodEnd } = input;
  if (periodStart >= periodEnd) throw new BusinessRuleError("Período de liquidação inválido.");

  // Serializa a preparação para a mesma organização/período e impede
  // liquidações duplicadas quando dois operadores atuam em simultâneo.
  const result = await prisma.$transaction(async (tx) => {
    const lockKey = `settlement:${ctx.organizationId}`;
    await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0)) IS NULL AS locked
    `;

    const existingSettlement = await tx.settlement.findFirst({
      where: {
        organizationId: ctx.organizationId!,
        periodStart: { lt: periodEnd },
        periodEnd: { gt: periodStart },
        status: { not: "CANCELLED" },
      },
      select: { id: true },
    });
    if (existingSettlement) throw new ConflictError("Já existe uma liquidação para este período.");

    // F9: liquidação congelada enquanto houver evento cancelado com
    // vendas confirmadas do período por reembolsar.
    const cancelledWithSales = await tx.order.count({
      where: {
        organizationId: ctx.organizationId!,
        confirmedAt: { gte: periodStart, lte: periodEnd },
        status: { in: ["CONFIRMED", "PARTIALLY_REFUNDED"] },
        session: { event: { status: "CANCELLED" } },
      },
    });
    if (cancelledWithSales > 0) {
      throw new BusinessRuleError(
        "Liquidação congelada: há evento cancelado com vendas confirmadas neste período. Conclua os reembolsos antes de liquidar.",
      );
    }

    const confirmedInPeriod = {
      organizationId: ctx.organizationId!,
      confirmedAt: { gte: periodStart, lte: periodEnd },
      status: { in: ["CONFIRMED", "PARTIALLY_REFUNDED", "REFUNDED"] as const },
    };
    // F6: vendas BOX_OFFICE a dinheiro. O dinheiro já recolhido e
    // confirmado (depósito CONFIRMED do turno) já está na mão do
    // organizador — deduz-se para a plataforma não pagar duas vezes.
    // Limitação documentada: dinheiro ainda não confirmado continua no
    // a-liquidar; o financeiro deve confirmar os depósitos antes de
    // preparar a liquidação.
    const cashBoxOffice = {
      ...confirmedInPeriod,
      channel: "BOX_OFFICE" as const,
      payments: { some: { method: "CASH" as const } },
    };
    const [orders, refunds, chargebacks, commission, payments, cashTotal, cashCollected, periodReserves] =
      await Promise.all([
        tx.order.aggregate({ where: confirmedInPeriod, _sum: { totalCents: true } }),
        // F6: reembolsos contam pela data de CONCLUSÃO (dinheiro que
        // saiu), não pela criação; só COMPLETED. Sem campo completedAt:
        // refundPaidAt, senão platformConfirmedAt, senão updatedAt.
        tx.refund.aggregate({
          where: {
            organizationId: ctx.organizationId!,
            status: "COMPLETED",
            OR: [
              { refundPaidAt: { gte: periodStart, lte: periodEnd } },
              { refundPaidAt: null, platformConfirmedAt: { gte: periodStart, lte: periodEnd } },
              {
                refundPaidAt: null,
                platformConfirmedAt: null,
                updatedAt: { gte: periodStart, lte: periodEnd },
              },
            ],
          },
          _sum: { amountCents: true },
        }),
        tx.chargeback.aggregate({
          where: {
            organizationId: ctx.organizationId!,
            createdAt: { gte: periodStart, lte: periodEnd },
            status: { in: ["NOTIFIED", "EVIDENCE_GATHERING", "SUBMITTED", "LOST"] },
          },
          _sum: { amountCents: true },
        }),
        tx.order.aggregate({ where: confirmedInPeriod, _sum: { commissionCents: true } }),
        tx.payment.aggregate({
          where: {
            organizationId: ctx.organizationId!,
            confirmedAt: { gte: periodStart, lte: periodEnd },
          },
          _sum: { amountCents: true },
        }),
        tx.order.aggregate({ where: cashBoxOffice, _sum: { totalCents: true } }),
        tx.order.aggregate({
          where: {
            ...cashBoxOffice,
            cashShift: { deposits: { some: { status: "CONFIRMED" } } },
          },
          _sum: { totalCents: true },
        }),
        // F6: reservas deduzidas UMA só vez — só as constituídas neste
        // período e ainda não ligadas a liquidação; ficam ligadas a esta
        // (abaixo) e nunca voltam a deduzir. Reserva antiga por deduzir
        // tem de ser reconstituída no período da liquidação pretendida.
        tx.financialReserve.findMany({
          where: {
            organizationId: ctx.organizationId!,
            status: { in: ["ACTIVE", "PARTIALLY_RELEASED"] },
            settlementId: null,
            createdAt: { gte: periodStart, lte: periodEnd },
          },
          select: { id: true, amountCents: true },
        }),
      ]);

    const grossCents = orders._sum.totalCents ?? 0;
    const refundedCents = refunds._sum.amountCents ?? 0;
    const chargebackCents = chargebacks._sum.amountCents ?? 0;
    const commissionCents = commission._sum.commissionCents ?? 0;
    const cashCollectedCents = cashCollected._sum.totalCents ?? 0;
    // Taxa provisória de 1,5% só sobre o que passou pelo prestador
    // (dinheiro de caixa não paga taxa de prestador).
    const providerFeeCents = Math.round(
      (Math.max(0, grossCents - (cashTotal._sum.totalCents ?? 0)) * 150) / 10_000,
    );
    const netCents =
      grossCents - commissionCents - providerFeeCents - refundedCents - chargebackCents - cashCollectedCents;
    const reservedCents = periodReserves.reduce((sum, r) => sum + r.amountCents, 0);
    const payableCents = Math.max(0, netCents - reservedCents);

    const settlement = await tx.settlement.create({
      data: {
        organizationId: ctx.organizationId!,
        periodStart,
        periodEnd,
        grossCents,
        commissionCents,
        providerFeeCents,
        refundedCents,
        chargebackCents,
        netCents,
        reservedCents,
        payableCents,
        status: "PENDING",
        preparedByUserId: ctx.userId,
      },
      select: { id: true },
    });
    // Consome as reservas: ligadas a esta liquidação, não deduzem outra vez.
    if (periodReserves.length > 0) {
      await tx.financialReserve.updateMany({
        where: { id: { in: periodReserves.map((r) => r.id) }, settlementId: null },
        data: { settlementId: settlement.id },
      });
    }
    // F7: auditoria crítica dentro da transação (falha = rollback).
    await writeAudit({
      organizationId: ctx.organizationId!,
      actorUserId: ctx.userId,
      action: "settlement.prepared",
      critical: true,
      after: sanitizeForAudit({
        settlementId: settlement.id,
        payableCents,
        cashCollectedCents,
        reservedCents,
        refundedCents,
        paymentVolumeCents: payments._sum.amountCents ?? 0,
      }),
    }, tx);
    return { settlement, payableCents, paymentVolumeCents: payments._sum.amountCents ?? 0 };
  });

  return result.settlement;
}

/** Aprovar/rejeitar liquidação (dupla aprovação: preparer ≠ approver). */
export async function decideSettlement(
  ctx: AuthContext,
  input: { settlementId: string; decision: "APPROVE" | "REJECT" }
) {
  const organizationId = ctx.organizationId;
  if (!organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("settlement:approve")) throw new ForbiddenError("settlement:approve");

  const settlement = await prisma.settlement.findUnique({ where: { id: input.settlementId } });
  if (!settlement || settlement.organizationId !== organizationId) {
    throw new NotFoundError("Liquidação");
  }
  // DUPLA APROVAÇÃO
  if (settlement.preparedByUserId === ctx.userId) {
    throw new BusinessRuleError("Dupla aprovação: quem prepara não pode aprovar.");
  }
  if (settlement.status !== "PENDING") {
    throw new ConflictError(`Liquidação em estado ${settlement.status}.`);
  }

  if (input.decision === "REJECT") {
    await prisma.$transaction(async (tx) => {
      const changed = await tx.settlement.updateMany({
        where: { id: settlement.id, organizationId: organizationId, status: "PENDING" },
        data: { status: "CANCELLED", approvedByUserId: ctx.userId },
      });
      if (changed.count !== 1) throw new ConflictError("Liquidação já foi processada.");
      // Reservas consumidas por esta liquidação voltam a ficar por deduzir.
      await tx.financialReserve.updateMany({
        where: { settlementId: settlement.id },
        data: { settlementId: null },
      });
      await writeAudit({
        organizationId,
        actorUserId: ctx.userId,
        action: "settlement.rejected",
        critical: true,
        after: sanitizeForAudit({ settlementId: settlement.id }),
      }, tx);
    });
    return { approved: false };
  }

  await prisma.$transaction(async (tx) => {
    const changed = await tx.settlement.updateMany({
      where: { id: settlement.id, organizationId: organizationId, status: "PENDING" },
      data: { status: "APPROVED", approvedByUserId: ctx.userId },
    });
    if (changed.count !== 1) throw new ConflictError("Liquidação já foi processada.");

    await writeAudit({
      organizationId: organizationId,
      actorUserId: ctx.userId,
      action: "settlement.approved",
      critical: true,
      after: sanitizeForAudit({ settlementId: settlement.id, payableCents: settlement.payableCents }),
    }, tx);
    // Lançamento no livro-razão (imutável)
    await tx.financialLedgerEntry.create({
      data: {
        organizationId: settlement.organizationId,
        type: "SETTLEMENT",
        amountCents: -settlement.payableCents, // saída para o organizador
        settlementId: settlement.id,
        description: "Liquidação aprovada (dupla aprovação)",
        approvedByUserId: ctx.userId,
      },
    });
  });

  return { approved: true };
}

/** Marcar liquidação como paga (após transferência bancária). */
export async function markSettlementPaid(ctx: AuthContext, settlementId: string) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("settlement:approve")) throw new ForbiddenError("settlement:approve");
  const settlement = await prisma.settlement.findUnique({ where: { id: settlementId } });
  if (!settlement || settlement.organizationId !== ctx.organizationId) {
    throw new NotFoundError("Liquidação");
  }
  if (
    settlement.preparedByUserId === ctx.userId ||
    settlement.approvedByUserId === ctx.userId
  ) {
    throw new BusinessRuleError("Segregação de funções: quem prepara ou aprova não pode marcar o pagamento como executado.");
  }
  await prisma.$transaction(async (tx) => {
    const changed = await tx.settlement.updateMany({
      where: { id: settlement.id, organizationId: ctx.organizationId!, status: "APPROVED" },
      data: { status: "PAID", paidAt: new Date() },
    });
    if (changed.count !== 1) {
      throw new ConflictError("Apenas liquidações aprovadas e ainda não pagas podem ser marcadas como pagas.");
    }
    await writeAudit({
      organizationId: settlement.organizationId,
      actorUserId: ctx.userId,
      action: "settlement.paid",
      critical: true,
      after: sanitizeForAudit({ settlementId, payableCents: settlement.payableCents }),
    }, tx);
  });
}

/** Constituir reserva financeira baseada no risco. */
export async function createReserve(
  ctx: AuthContext,
  input: {
    amountCents: number; reason: string; releaseConditions?: string; settlementId?: string;
    /** F7: segunda pessoa (≠ quem pede, com reserve:manage) que aprovou. */
    secondApproverUserId?: string;
  }
) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("reserve:manage")) throw new ForbiddenError("reserve:manage");
  const secondApproverUserId = await assertSecondApprover(ctx, input.secondApproverUserId, "reserve:manage");

  if (input.settlementId) {
    const linkedSettlement = await prisma.settlement.findFirst({
      where: { id: input.settlementId, organizationId: ctx.organizationId },
      select: { id: true },
    });
    if (!linkedSettlement) throw new NotFoundError("Liquidação");
  }

  const reserve = await prisma.$transaction(async (tx) => {
    const created = await tx.financialReserve.create({
      data: {
        organizationId: ctx.organizationId!,
        amountCents: input.amountCents,
        reason: input.reason,
        releaseConditions: input.releaseConditions ?? null,
        settlementId: input.settlementId ?? null,
        status: "ACTIVE",
      },
      select: { id: true },
    });

    await tx.financialLedgerEntry.create({
      data: {
        organizationId: ctx.organizationId!,
        type: "RESERVE",
        amountCents: input.amountCents,
        settlementId: input.settlementId ?? null,
        description: input.reason,
        approvedByUserId: secondApproverUserId,
      },
    });
    await writeAudit({
      organizationId: ctx.organizationId!,
      actorUserId: ctx.userId,
      action: "reserve.constituted",
      critical: true,
      after: sanitizeForAudit({
        reserveId: created.id, amountCents: input.amountCents, secondApproverUserId,
      }),
    }, tx);
    return created;
  });

  return reserve;
}

/** Libertar reserva (com lançamento compensatório no razão). */
export async function releaseReserve(
  ctx: AuthContext,
  reserveId: string,
  notes: string,
  /** F7: segunda pessoa (≠ quem pede, com reserve:manage) que aprovou. */
  secondApproverUserId?: string,
) {
  const organizationId = ctx.organizationId;
  if (!organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("reserve:manage")) throw new ForbiddenError("reserve:manage");
  const approverId = await assertSecondApprover(ctx, secondApproverUserId, "reserve:manage");

  const reserve = await prisma.financialReserve.findUnique({ where: { id: reserveId } });
  if (!reserve || reserve.organizationId !== organizationId) throw new NotFoundError("Reserva");
  if (reserve.status === "RELEASED") throw new ConflictError("Reserva já libertada.");

  await prisma.$transaction(async (tx) => {
    const changed = await tx.financialReserve.updateMany({
      where: {
        id: reserve.id,
        organizationId: organizationId,
        status: { in: ["ACTIVE", "PARTIALLY_RELEASED"] },
      },
      data: { status: "RELEASED", releasedAt: new Date() },
    });
    if (changed.count !== 1) throw new ConflictError("Reserva já foi libertada.");

    await tx.financialLedgerEntry.create({
      data: {
        organizationId: reserve.organizationId,
        type: "RESERVE_RELEASE",
        amountCents: -reserve.amountCents,
        settlementId: reserve.settlementId,
        description: notes,
        approvedByUserId: approverId,
      },
    });
    await writeAudit({
      organizationId: organizationId,
      actorUserId: ctx.userId,
      action: "reserve.released",
      critical: true,
      after: sanitizeForAudit({ reserveId: reserve.id, notes, secondApproverUserId: approverId }),
    }, tx);
  });
}

/**
 * Lançamento compensatório (correção) — livro-razão imutável:
 * nunca apaga; cria entrada que compensa a original.
 * Exige ledger:adjust, compensação integral e operador diferente do aprovador original.
 */
export async function adjustLedger(
  ctx: AuthContext,
  input: AdjustLedgerInput & {
    /** F7: segunda pessoa (≠ quem pede e ≠ aprovador original, com ledger:adjust). */
    secondApproverUserId?: string;
  },
) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("ledger:adjust")) throw new ForbiddenError("ledger:adjust");
  const secondApproverUserId = await assertSecondApprover(ctx, input.secondApproverUserId, "ledger:adjust");

  const original = await prisma.financialLedgerEntry.findUnique({
    where: { id: input.compensatesEntryId },
  });
  if (!original || original.organizationId !== ctx.organizationId) {
    throw new NotFoundError("Lançamento original");
  }
  if (original.compensatesEntryId) {
    throw new BusinessRuleError("Não se compensa um lançamento compensatório.");
  }
  if (original.approvedByUserId === ctx.userId || original.approvedByUserId === secondApproverUserId) {
    throw new BusinessRuleError("Segregação de funções: nem quem pede nem a segunda pessoa podem ter aprovado o lançamento original.");
  }
  if (input.amountCents !== -original.amountCents) {
    throw new BusinessRuleError("A compensação deve anular exatamente o valor do lançamento original.");
  }

  let entry: { id: string };
  try {
    entry = await prisma.$transaction(async (tx) => {
      const created = await tx.financialLedgerEntry.create({
        data: {
          organizationId: ctx.organizationId!,
          type: "ADJUSTMENT",
          amountCents: input.amountCents,
          orderId: original.orderId,
          paymentId: original.paymentId,
          settlementId: original.settlementId,
          refundId: original.refundId,
          description: input.description,
          compensatesEntryId: original.id,
          approvedByUserId: secondApproverUserId,
        },
        select: { id: true },
      });
      await writeAudit({
        organizationId: ctx.organizationId!,
        actorUserId: ctx.userId,
        action: "ledger.adjustment",
        critical: true,
        after: sanitizeForAudit({
          adjustmentId: created.id,
          compensates: original.id,
          amountCents: input.amountCents,
          secondApproverUserId,
        }),
      }, tx);
      return created;
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2002"
    ) {
      throw new ConflictError("Este lançamento já tem uma compensação registada.");
    }
    throw error;
  }

  return entry;
}

/** Consultar livro-razão (somente leitura; imutável por definição). */
export async function readLedger(ctx: AuthContext, limit = 200) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("ledger:read")) throw new ForbiddenError("ledger:read");
  return prisma.financialLedgerEntry.findMany({
    where: { organizationId: ctx.organizationId },
    orderBy: { createdAt: "desc" },
    take: Math.min(limit, 500),
    select: {
      id: true, type: true, amountCents: true, currency: true,
      description: true, compensatesEntryId: true,
      approvedByUserId: true, createdAt: true,
    },
  });
}
