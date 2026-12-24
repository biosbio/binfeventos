import { z } from "zod";

// ============================================================
// Módulo finance — validação de entrada (SEC-09).
// Montantes são sempre validados contra o existente na base:
// o cliente indica a intenção, o servidor limita o valor.
// ============================================================

export const requestRefundSchema = z.object({
  orderId: z.string().uuid(),
  amountCents: z.number().int().positive("Valor do reembolso deve ser positivo."),
  reason: z.string().trim().min(5, "Motivo obrigatório.").max(500),
});

export const approveRefundSchema = z.object({
  refundId: z.string().uuid(),
  decision: z.enum(["APPROVE", "REJECT"]),
  notes: z.string().trim().max(500).optional(),
});

/**
 * F2: referência do prestador/banco com formato verificável — não é texto
 * livre. Sem espaços, 8–200 caracteres, começa alfanumérico e só aceita
 * [A-Za-z0-9._:/-]; rejeita repetições triviais ("aaaaaaaa", "11111111").
 * A unicidade face a outros reembolsos concluídos é validada no serviço.
 */
export const PROVIDER_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{7,199}$/;

export function isVerifiableProviderRef(value: string): boolean {
  const ref = value.trim();
  if (!PROVIDER_REF_PATTERN.test(ref)) return false;
  if (/^(.)\1+$/.test(ref)) return false;
  return true;
}

export const completeRefundSchema = z.object({
  refundId: z.string().uuid(),
  providerRef: z
    .string()
    .trim()
    .refine(isVerifiableProviderRef, {
      message:
        "providerRef tem de ser a referência verificável do prestador/banco (8–200 caracteres, sem espaços).",
    }),
  evidenceNotes: z.string().trim().min(10).max(2000),
  // F2: destino declarado (opcional). Se vier, tem de ser exatamente o
  // comprador/meio original da encomenda/pagamento; o destino registado é
  // sempre derivado no servidor a partir da encomenda/pagamento originais.
  destinationEmail: z.string().trim().toLowerCase().email().optional(),
  destinationMethod: z
    .enum(["CARD", "MOBILE_MONEY", "DIGITAL_WALLET", "BANK_TRANSFER", "CASH"])
    .optional(),
});

/**
 * F2: quantos bilhetes um reembolso (parcial) tem de cancelar, em proporção
 * ao total já reembolsado da encomenda. Arredonda para cima: reembolsar
 * 99% de um bilhete cancela esse bilhete — nunca fica válido com o
 * dinheiro devolvido. Devolve quantos faltam cancelar agora.
 */
export function proportionalTicketCancellationCount(input: {
  totalTickets: number;
  completedRefundCents: number;
  orderTotalCents: number;
  alreadyCancelledTickets: number;
}): number {
  const { totalTickets, completedRefundCents, orderTotalCents, alreadyCancelledTickets } = input;
  if (totalTickets <= 0 || orderTotalCents <= 0 || completedRefundCents <= 0) return 0;
  const target = Math.min(
    totalTickets,
    Math.ceil((totalTickets * completedRefundCents) / orderTotalCents),
  );
  return Math.max(0, target - alreadyCancelledTickets);
}

export const prepareSettlementSchema = z.object({
  periodStart: z.coerce.date(),
  periodEnd: z.coerce.date(),
}).refine((v) => v.periodEnd > v.periodStart, {
  message: "periodEnd deve ser posterior a periodStart.",
  path: ["periodEnd"],
});

export const approveSettlementSchema = z.object({
  settlementId: z.string().uuid(),
  decision: z.enum(["APPROVE", "REJECT"]),
});

export const adjustLedgerSchema = z
  .object({
    compensatesEntryId: z.string().uuid(),
    description: z.string().trim().min(5, "Descrição obrigatória.").max(300),
    amountCents: z.number().int(), // negativo = estorno do original
    secondApproverUserId: z.string().uuid(),
  })
  .refine((v) => v.amountCents !== 0, {
    message: "Lançamento compensatório não pode ser zero.",
    path: ["amountCents"],
  });

export const reserveSchema = z.object({
  amountCents: z.number().int().positive(),
  reason: z.string().trim().min(5).max(300),
  releaseConditions: z.string().trim().max(300).optional(),
  settlementId: z.string().uuid().optional(),
  secondApproverUserId: z.string().uuid(),
});

export const releaseReserveSchema = z.object({
  reserveId: z.string().uuid(),
  notes: z.string().trim().min(3).max(300),
  secondApproverUserId: z.string().uuid(),
});

export type RequestRefundInput = z.infer<typeof requestRefundSchema>;
export type ApproveRefundInput = z.infer<typeof approveRefundSchema>;
export type CompleteRefundInput = z.infer<typeof completeRefundSchema>;
export type AdjustLedgerInput = z.infer<typeof adjustLedgerSchema>;
