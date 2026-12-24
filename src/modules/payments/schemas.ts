import { z } from "zod";

// ============================================================
// Módulo payments — validação de entrada (SEC-09).
// Valores monetários NUNCA vêm do cliente: o montante é sempre
// derivado do Payment/Order na base, validado no servidor.
// ============================================================

export const initiatePaymentSchema = z.object({
  orderId: z.string().uuid(),
  providerCode: z.string().trim().min(2).max(40),
  method: z.enum(["CARD", "MOBILE_MONEY", "DIGITAL_WALLET", "BANK_TRANSFER", "CASH"]),
  idempotencyKey: z.string().min(16).max(128).optional(),
});

export const webhookSchema = z.object({
  providerCode: z.string().trim().min(2).max(40),
  // corpo bruto chega como string — verificado pelo adaptador
  rawBody: z.string().min(1),
});

export const queryStatusSchema = z.object({
  paymentId: z.string().uuid(),
});

/**
 * F3: acima deste valor, a revisão manual exige duas pessoas diferentes —
 * a primeira regista a decisão e só um segundo revisor a executa.
 * 50 000 cêntimos = 500,00 na moeda da encomenda.
 */
export const MANUAL_REVIEW_SECOND_REVIEW_THRESHOLD_CENTS = 50_000;

export const manualReviewSchema = z.object({
  paymentId: z.string().uuid(),
  decision: z.enum(["CONFIRM", "DECLINE"]),
  evidenceNotes: z.string().trim().min(10, "Evidência obrigatória (Opção C).").max(2000),
});

export type InitiatePaymentInput = z.infer<typeof initiatePaymentSchema>;
export type ManualReviewInput = z.infer<typeof manualReviewSchema>;
