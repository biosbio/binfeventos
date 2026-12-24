import { prisma } from "@/shared/lib/prisma";
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/shared/errors";
import { writeAudit, sanitizeForAudit } from "@/shared/audit";
import type { AuthContext } from "@/shared/auth";
import {
  isVerifiableProviderRef,
  proportionalTicketCancellationCount,
  type ApproveRefundInput,
  type CompleteRefundInput,
  type RequestRefundInput,
} from "./schemas";

// ============================================================
// Módulo finance — reembolsos (Domínio 5).
//
// Regras (documento mestre, secção 11 + SEC-17):
// 1. Segregação de funções: quem solicita ≠ quem aprova.
//    requestRefund exige refund:request; approveRefund exige
//    refund:approve E utilizador diferente do solicitante.
// 2. Reembolsos totais e parciais, sempre associados à venda
//    original, sem duplicações, com motivo e responsáveis.
// 3. Tudo registado no livro-razão (REFUND) — imutável.
// 4. Bilhetes da encomenda são cancelados em reembolso total e,
//    proporcionalmente (arredondado para cima), em reembolso parcial.
// 5. Concluir exige executor diferente de quem aprovou (F2), destino
//    igual ao comprador/meio original e providerRef verificável e único;
//    reembolso em dinheiro exige saída de caixa REFUND_PAID ligada.
// ============================================================

/** Solicitar reembolso (parcial ou total). */
export async function requestRefund(ctx: AuthContext, input: RequestRefundInput) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("refund:request")) throw new ForbiddenError("refund:request");

  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    include: { payments: { where: { status: "CONFIRMED" } }, tickets: true },
  });
  if (!order || order.organizationId !== ctx.organizationId) throw new NotFoundError("Encomenda");
  if (order.status !== "CONFIRMED" && order.status !== "PARTIALLY_REFUNDED") {
    throw new BusinessRuleError("Apenas encomendas confirmadas podem ser reembolsadas.");
  }
  const payment = order.payments[0];
  if (!payment) throw new BusinessRuleError("Sem pagamento confirmado para reembolsar.");

  // Serializa pedidos de reembolso por encomenda para impedir que
  // pedidos concorrentes ultrapassem o montante efetivamente pago.
  const refund = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${order.id}::uuid FOR UPDATE`;

    const freshOrder = await tx.order.findUnique({
      where: { id: order.id },
      select: { organizationId: true, status: true },
    });
    const freshPayment = await tx.payment.findUnique({
      where: { id: payment.id },
      select: { amountCents: true, status: true },
    });
    if (
      !freshOrder ||
      freshOrder.organizationId !== ctx.organizationId ||
      !["CONFIRMED", "PARTIALLY_REFUNDED"].includes(freshOrder.status) ||
      !freshPayment ||
      !["CONFIRMED", "PARTIALLY_REFUNDED"].includes(freshPayment.status)
    ) {
      throw new BusinessRuleError("A encomenda ou o pagamento já não é elegível para reembolso.");
    }

    const previousRefunds = await tx.refund.aggregate({
      where: {
        orderId: order.id,
        status: { in: ["REQUESTED", "UNDER_ANALYSIS", "SELLER_REVIEW", "ORGANIZER_REVIEW", "PLATFORM_REVIEW", "APPROVED", "PROCESSING", "REFUND_AWAITING_PLATFORM_CONFIRMATION", "COMPLETED"] },
      },
      _sum: { amountCents: true },
    });
    const alreadyRefunded = previousRefunds._sum.amountCents ?? 0;
    const refundable = freshPayment.amountCents - alreadyRefunded;

    if (input.amountCents > refundable || refundable <= 0) {
      throw new BusinessRuleError(
        `Valor máximo reembolsável: ${Math.max(0, refundable)} cêntimos (já comprometido: ${alreadyRefunded}).`
      );
    }

    const created = await tx.refund.create({
      data: {
        organizationId: ctx.organizationId!,
        orderId: order.id,
        paymentId: payment.id,
        amountCents: input.amountCents,
        reason: input.reason,
        status: "REQUESTED",
        requestedByUserId: ctx.userId,
      },
      select: { id: true },
    });
    return { ...created, isTotal: input.amountCents === refundable };
  });

  await writeAudit({
    organizationId: ctx.organizationId,
    actorUserId: ctx.userId,
    action: "refund.requested",
    after: sanitizeForAudit({
      refundId: refund.id,
      orderId: order.id,
      amountCents: input.amountCents,
      isTotal: refund.isTotal,
    }),
  });

  return { refundId: refund.id, isTotal: refund.isTotal };
}

/** Aprovar/rejeitar reembolso. Aprovação não significa que o dinheiro já foi devolvido. */
export async function decideRefund(ctx: AuthContext, input: ApproveRefundInput) {
  if (!ctx.organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("refund:approve")) throw new ForbiddenError("refund:approve");

  const refund = await prisma.refund.findUnique({ where: { id: input.refundId } });
  if (!refund || refund.organizationId !== ctx.organizationId) throw new NotFoundError("Reembolso");
  if (refund.requestedByUserId === ctx.userId) {
    throw new BusinessRuleError("Segregação de funções: quem solicita não pode aprovar.");
  }
  if (refund.status !== "REQUESTED" && refund.status !== "UNDER_ANALYSIS") {
    throw new ConflictError(`Reembolso em estado ${refund.status}.`);
  }

  const nextStatus = input.decision === "REJECT" ? "REJECTED" : "APPROVED";
  const changed = await prisma.refund.updateMany({
    where: {
      id: refund.id,
      organizationId: ctx.organizationId,
      status: { in: ["REQUESTED", "UNDER_ANALYSIS"] },
    },
    data: { status: nextStatus, approvedByUserId: ctx.userId },
  });
  if (changed.count !== 1) throw new ConflictError("Reembolso já foi processado.");

  await writeAudit({
    organizationId: ctx.organizationId,
    actorUserId: ctx.userId,
    action: input.decision === "REJECT" ? "refund.rejected" : "refund.approved",
    after: sanitizeForAudit({ refundId: refund.id, notes: input.notes ?? null }),
  });

  return { approved: input.decision === "APPROVE", refundId: refund.id };
}

/**
 * Regista a devolução efetiva após execução no prestador/banco/caixa (F2).
 *
 * - Executor ≠ aprovador (genérico, organizador ou plataforma).
 * - Destino = comprador/meio original: derivado no servidor da encomenda/
 *   pagamento; destino declarado diferente é recusado.
 * - providerRef com formato verificável, diferente da referência do
 *   pagamento original e nunca reutilizado noutro reembolso concluído.
 * - Pagamento original em dinheiro: exige movimento REFUND_PAID ligado a
 *   este reembolso (saída de caixa por segunda pessoa, ver boxoffice).
 * - Parcial cancela bilhetes proporcionalmente (para cima); sem bilhetes
 *   ISSUED suficientes para cancelar, o parcial é bloqueado — dinheiro
 *   devolvido com bilhete válido não existe.
 * - Obrigação de pagamento capturado recusado (obligationSource) pode ser
 *   concluída mesmo sem encomenda confirmada, sem a confirmar/refundar.
 */
export async function completeRefund(
  ctx: AuthContext,
  input: CompleteRefundInput,
) {
  const organizationId = ctx.organizationId;
  if (!organizationId) throw new ForbiddenError("no-active-organization");
  if (!ctx.permissions.has("refund:approve")) throw new ForbiddenError("refund:approve");
  if (!isVerifiableProviderRef(input.providerRef)) {
    throw new BusinessRuleError(
      "providerRef tem de ser a referência verificável do prestador/banco (8–200 caracteres, sem espaços).",
    );
  }

  const refund = await prisma.refund.findUnique({
    where: { id: input.refundId },
    include: {
      order: { select: { buyerEmail: true, totalCents: true, status: true } },
      payment: { select: { method: true, providerRef: true, amountCents: true } },
    },
  });
  if (!refund || refund.organizationId !== organizationId) throw new NotFoundError("Reembolso");
  if (refund.ticketId) throw new BusinessRuleError("Cancelamentos de bilhetes exigem registo do pagamento e confirmação final da plataforma.");
  if (refund.status !== "APPROVED" && refund.status !== "PROCESSING") {
    throw new ConflictError("Apenas reembolsos aprovados podem ser concluídos.");
  }
  const approverIds = [
    refund.approvedByUserId,
    refund.organizerApprovedByUserId,
    refund.platformApprovedByUserId,
  ].filter((id): id is string => Boolean(id));
  if (approverIds.includes(ctx.userId)) {
    throw new BusinessRuleError(
      "Segregação de funções: quem aprovou o reembolso não o pode concluir; é preciso outra pessoa a executar.",
    );
  }
  const orderId = refund.orderId;
  const paymentId = refund.paymentId;
  if (!orderId || !paymentId) {
    throw new BusinessRuleError("Reembolso sem encomenda ou pagamento associado.");
  }

  // Destino é o comprador/meio original — nunca um destino livre.
  const destinationEmail = refund.order.buyerEmail.trim().toLowerCase();
  const destinationMethod = refund.payment.method;
  if (input.destinationEmail && input.destinationEmail.trim().toLowerCase() !== destinationEmail) {
    throw new BusinessRuleError(
      "O destino do reembolso tem de ser o comprador original da encomenda.",
    );
  }
  if (input.destinationMethod && input.destinationMethod !== destinationMethod) {
    throw new BusinessRuleError(
      "O meio do reembolso tem de ser o meio do pagamento original.",
    );
  }
  if (refund.payment.providerRef && input.providerRef === refund.payment.providerRef) {
    throw new BusinessRuleError(
      "A referência do reembolso não pode ser a referência do pagamento original.",
    );
  }
  const reusedRef = await prisma.refund.findFirst({
    where: {
      providerRef: input.providerRef,
      status: "COMPLETED",
      id: { not: refund.id },
    },
    select: { id: true },
  });
  if (reusedRef) {
    throw new ConflictError("Esta referência já foi usada para concluir outro reembolso.");
  }

  const isCapturedDeclineObligation = Boolean(refund.obligationSource);
  let cashMovementId: string | null = null;
  if (destinationMethod === "CASH") {
    const movement = await prisma.cashMovement.findFirst({
      where: { refundId: refund.id, type: "REFUND_PAID", amountCents: refund.amountCents },
      select: { id: true },
    });
    if (!movement) {
      throw new BusinessRuleError(
        "Reembolso em dinheiro exige primeiro a saída de caixa REFUND_PAID ligada a este reembolso, registada por outra pessoa que não o operador do turno.",
      );
    }
    cashMovementId = movement.id;
  }

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId}::uuid FOR UPDATE`;
    const claimed = await tx.refund.updateMany({
      where: {
        id: refund.id,
        organizationId: organizationId,
        status: { in: ["APPROVED", "PROCESSING"] },
      },
      data: {
        status: "COMPLETED",
        providerRef: input.providerRef,
        refundExecutedByUserId: ctx.userId,
        refundRecipient: destinationEmail,
        refundMethod: destinationMethod,
        refundPaidAt: new Date(),
        refundEvidenceRef: cashMovementId ?? input.providerRef,
        refundEvidenceNotes: input.evidenceNotes,
      },
    });
    if (claimed.count !== 1) throw new ConflictError("Reembolso já foi concluído.");

    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { totalCents: true, status: true },
    });
    if (!order) throw new NotFoundError("Encomenda");
    if (
      !isCapturedDeclineObligation &&
      !["CONFIRMED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(order.status)
    ) {
      throw new BusinessRuleError("A encomenda já não permite concluir este reembolso.");
    }

    const completed = await tx.refund.aggregate({
      where: { orderId: orderId, status: "COMPLETED" },
      _sum: { amountCents: true },
    });
    const completedCents = completed._sum.amountCents ?? 0;
    const fully = !isCapturedDeclineObligation && completedCents >= order.totalCents;

    let cancelledTickets = 0;
    if (!isCapturedDeclineObligation) {
      const updatedOrder = await tx.order.updateMany({
        where: {
          id: orderId,
          organizationId: organizationId,
          status: { in: ["CONFIRMED", "PARTIALLY_REFUNDED", "REFUNDED"] },
        },
        data: { status: fully ? "REFUNDED" : "PARTIALLY_REFUNDED" },
      });
      if (updatedOrder.count !== 1) throw new ConflictError("Estado da encomenda foi alterado.");

      await tx.payment.updateMany({
        where: {
          id: paymentId,
          status: { in: ["CONFIRMED", "PARTIALLY_REFUNDED"] },
        },
        data: { status: fully ? "REFUNDED" : "PARTIALLY_REFUNDED" },
      });

      if (fully) {
        const cancelled = await tx.ticket.updateMany({
          where: { orderId: orderId, status: { in: ["ISSUED", "USED", "TRANSFERRED"] } },
          data: { status: "CANCELLED" },
        });
        cancelledTickets = cancelled.count;
      } else {
        // Parcial: cancela proporcionalmente (para cima). Se os bilhetes
        // já foram usados/transferidos e não há ISSUED suficientes, o
        // parcial fica bloqueado em vez de devolver dinheiro com bilhete
        // válido — rollback de toda a conclusão.
        const [totalTickets, alreadyCancelled] = await Promise.all([
          tx.ticket.count({ where: { orderId: orderId } }),
          tx.ticket.count({ where: { orderId: orderId, status: "CANCELLED" } }),
        ]);
        const toCancel = proportionalTicketCancellationCount({
          totalTickets,
          completedRefundCents: completedCents,
          orderTotalCents: order.totalCents,
          alreadyCancelledTickets: alreadyCancelled,
        });
        if (toCancel > 0) {
          const candidates = await tx.ticket.findMany({
            where: { orderId: orderId, status: "ISSUED" },
            orderBy: { createdAt: "asc" },
            take: toCancel,
            select: { id: true },
          });
          if (candidates.length < toCancel) {
            throw new BusinessRuleError(
              "Reembolso parcial bloqueado: não há bilhetes por usar suficientes para cancelar proporcionalmente ao valor devolvido.",
            );
          }
          const cancelled = await tx.ticket.updateMany({
            where: { id: { in: candidates.map((ticket) => ticket.id) }, status: "ISSUED" },
            data: { status: "CANCELLED" },
          });
          if (cancelled.count !== toCancel) {
            throw new ConflictError("Os bilhetes foram alterados durante o reembolso.");
          }
          cancelledTickets = cancelled.count;
        }
      }
    }

    await tx.financialLedgerEntry.create({
      data: {
        organizationId: refund.organizationId,
        type: "REFUND",
        amountCents: -refund.amountCents,
        orderId: orderId,
        refundId: refund.id,
        description: "Devolução financeira concluída e comprovada.",
        approvedByUserId: ctx.userId,
      },
    });

    await writeAudit(
      {
        organizationId: organizationId,
        actorUserId: ctx.userId,
        action: "refund.completed",
        critical: true,
        after: sanitizeForAudit({
          refundId: refund.id,
          amountCents: refund.amountCents,
          providerRef: input.providerRef,
          evidence: input.evidenceNotes,
          destinationEmail,
          destinationMethod,
          cashMovementId,
          cancelledTickets,
          fully,
        }),
      },
      tx,
    );
    return { refundId: refund.id, fully, cancelledTickets };
  });

  return {
    completed: true,
    fullyRefunded: result.fully,
    cancelledTickets: result.cancelledTickets,
  };
}
