-- F1/F2/F3 (auditoria de fraude): segregação em caixa, reembolso e
-- revisão manual de pagamento. Só colunas opcionais novas.

-- F3: primeira decisão da revisão manual acima do teto; a execução exige
-- um segundo revisor diferente do primeiro.
ALTER TABLE "payments"
  ADD COLUMN "manualReviewFirstReviewerUserId" UUID,
  ADD COLUMN "manualReviewFirstDecision" TEXT,
  ADD COLUMN "manualReviewFirstAt" TIMESTAMP(3);

-- F3: obrigação de reembolso criada ao recusar pagamento já capturado
-- (ex.: 'CAPTURED_PAYMENT_DECLINED'), mesmo sem encomenda confirmada.
ALTER TABLE "refunds"
  ADD COLUMN "obligationSource" TEXT;

-- F1: REFUND_PAID ligado a um Refund aprovado; único (NULLs múltiplos
-- permitidos) para o mesmo reembolso nunca sair duas vezes em dinheiro.
-- registeredByUserId = quem registou; authorizedByUserId = quem autorizou.
ALTER TABLE "cash_movements"
  ADD COLUMN "refundId" UUID,
  ADD COLUMN "registeredByUserId" UUID;

CREATE UNIQUE INDEX "cash_movements_refundId_key"
  ON "cash_movements"("refundId");
