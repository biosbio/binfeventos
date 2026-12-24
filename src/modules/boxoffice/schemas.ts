import { z } from "zod";

// ============================================================
// Módulo boxoffice — validação de entrada (SEC-09).
// ============================================================

export const openShiftSchema = z.object({
  stationCode: z.string().trim().min(2).max(40),
  eventId: z.string().uuid().optional(),
  openingFloatCents: z.number().int().min(0).max(10_000_000),
  // F5: quem entregou/confirmou o fundo de abertura. Tem de ser outra
  // pessoa que não o operador (validado no serviço contra a organização).
  // Sem confirmador e com fundo > 0, o turno abre com o fundo registado
  // como PENDENTE de confirmação (auditoria + resposta), nunca como
  // confirmado pelo próprio operador.
  floatConfirmedByUserId: z.string().uuid().optional(),
});

export const closeShiftSchema = z
  .object({
    shiftId: z.string().uuid(),
    countedCents: z.number().int().min(0).max(100_000_000),
    differenceNotes: z.string().trim().max(500).optional(),
    // F-05: fechar o turno de outra pessoa só é permitido a admin e com
    // justificação registada (esta ou differenceNotes, mín. 10 caracteres).
    adminJustification: z.string().trim().min(10).max(500).optional(),
  })
  .refine((v) => v.differenceNotes !== undefined, {
    // preenchido na rota quando há diferença; aqui garantimos campo
    message: "Notas obrigatórias quando há diferença.",
    path: ["differenceNotes"],
  });

export const cashMovementSchema = z
  .object({
    shiftId: z.string().uuid(),
    type: z.enum(["CASH_IN", "CASH_OUT", "REFUND_PAID"]),
    amountCents: z.number().int().positive().max(10_000_000),
    reason: z.string().trim().min(3, "Motivo obrigatório.").max(300),
    // F1: REFUND_PAID só existe ligado a um reembolso aprovado, pelo
    // valor exato desse reembolso (validado no serviço).
    refundId: z.string().uuid().optional(),
  })
  .refine((v) => v.type !== "REFUND_PAID" || Boolean(v.refundId), {
    message: "REFUND_PAID exige o refundId de um reembolso aprovado.",
    path: ["refundId"],
  })
  .refine((v) => v.type === "REFUND_PAID" || !v.refundId, {
    message: "refundId só é aceite em movimentos REFUND_PAID.",
    path: ["refundId"],
  });

export const boxOfficeSaleSchema = z.object({
  stationCode: z.string().trim().min(2).max(40),
  providerCode: z.string().trim().min(2).max(40).optional(),
  method: z.enum(["CARD", "MOBILE_MONEY", "DIGITAL_WALLET", "BANK_TRANSFER", "CASH"]).default("CASH"),
  holdId: z.string().uuid(),
  buyerName: z.string().trim().min(3).max(120),
  buyerEmail: z.string().trim().toLowerCase().email(),
  attendees: z
    .array(
      z.object({
        ticketTypeId: z.string().uuid(),
        fullName: z.string().trim().min(3).max(120),
        documentType: z.string().trim().min(2).max(30),
        documentNumber: z.string().trim().min(4).max(40),
      })
    )
    .min(1),
}).refine((value) => value.method === "CASH" || Boolean(value.providerCode), {
  message: "Selecione o prestador do meio de pagamento.",
  path: ["providerCode"],
});

export type OpenShiftInput = z.infer<typeof openShiftSchema>;
export type CloseShiftInput = z.infer<typeof closeShiftSchema>;
export type CashMovementInput = z.infer<typeof cashMovementSchema>;
export type BoxOfficeSaleInput = z.infer<typeof boxOfficeSaleSchema>;
