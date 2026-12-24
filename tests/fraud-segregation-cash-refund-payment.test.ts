import { describe, it, expect } from "vitest";
import {
  cashMovementSchema,
  closeShiftSchema,
  openShiftSchema,
} from "../src/modules/boxoffice/schemas";
import {
  completeRefundSchema,
  isVerifiableProviderRef,
  proportionalTicketCancellationCount,
} from "../src/modules/finance/schemas";
import {
  MANUAL_REVIEW_SECOND_REVIEW_THRESHOLD_CENTS,
  manualReviewSchema,
} from "../src/modules/payments/schemas";

const uuid = (n: number) =>
  `b3f1c0a0-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("F1: cashMovementSchema", () => {
  it("REFUND_PAID sem refundId é recusado", () => {
    expect(
      cashMovementSchema.safeParse({
        shiftId: uuid(1),
        type: "REFUND_PAID",
        amountCents: 1000,
        reason: "reembolso ao cliente",
      }).success,
    ).toBe(false);
  });

  it("REFUND_PAID com refundId é aceite", () => {
    expect(
      cashMovementSchema.safeParse({
        shiftId: uuid(1),
        type: "REFUND_PAID",
        amountCents: 1000,
        reason: "reembolso ao cliente",
        refundId: uuid(2),
      }).success,
    ).toBe(true);
  });

  it("CASH_OUT com refundId é recusado (saída genérica não se disfarça de reembolso)", () => {
    expect(
      cashMovementSchema.safeParse({
        shiftId: uuid(1),
        type: "CASH_OUT",
        amountCents: 1000,
        reason: "despesa",
        refundId: uuid(2),
      }).success,
    ).toBe(false);
  });
});

describe("F5/F-05: abertura e fecho de turno", () => {
  it("fundo pode trazer confirmador (outra pessoa, validado no serviço)", () => {
    const parsed = openShiftSchema.parse({
      stationCode: "GUICHE-01",
      openingFloatCents: 5000,
      floatConfirmedByUserId: uuid(3),
    });
    expect(parsed.floatConfirmedByUserId).toBe(uuid(3));
  });

  it("fecho aceita justificação de admin para turno alheio", () => {
    expect(
      closeShiftSchema.safeParse({
        shiftId: uuid(1),
        countedCents: 5000,
        differenceNotes: "",
        adminJustification: "Operador saiu doente; contagem feita com supervisor.",
      }).success,
    ).toBe(true);
    expect(
      closeShiftSchema.safeParse({
        shiftId: uuid(1),
        countedCents: 5000,
        differenceNotes: "",
        adminJustification: "curta",
      }).success,
    ).toBe(false);
  });
});

describe("F2: completeRefundSchema / providerRef verificável", () => {
  it("recusa referências inventadas/curtas/com espaços", () => {
    for (const providerRef of ["x", "ref123", "aaaaaaaa", "11111111", "ref com espacos 123", ""]) {
      expect(isVerifiableProviderRef(providerRef)).toBe(false);
      expect(
        completeRefundSchema.safeParse({
          refundId: uuid(4),
          providerRef,
          evidenceNotes: "Comprovativo do prestador verificado.",
        }).success,
      ).toBe(false);
    }
  });

  it("aceita referências de prestador/banco com formato real", () => {
    for (const providerRef of [
      "sbxrf_sbx_12345678",
      "MCX-2026-000123456",
      uuid(5),
      "TRF/2026/987654321",
    ]) {
      expect(isVerifiableProviderRef(providerRef)).toBe(true);
    }
    expect(
      completeRefundSchema.safeParse({
        refundId: uuid(4),
        providerRef: "MCX-2026-000123456",
        evidenceNotes: "Comprovativo do prestador verificado.",
        destinationEmail: "comprador@example.com",
        destinationMethod: "MOBILE_MONEY",
      }).success,
    ).toBe(true);
  });
});

describe("F2: cancelamento proporcional em reembolso parcial", () => {
  it("99% de um bilhete cancela esse bilhete", () => {
    expect(
      proportionalTicketCancellationCount({
        totalTickets: 1,
        completedRefundCents: 9900,
        orderTotalCents: 10000,
        alreadyCancelledTickets: 0,
      }),
    ).toBe(1);
  });

  it("50% de 4 bilhetes cancela 2; segundo parcial só cancela o que falta", () => {
    expect(
      proportionalTicketCancellationCount({
        totalTickets: 4,
        completedRefundCents: 5000,
        orderTotalCents: 10000,
        alreadyCancelledTickets: 0,
      }),
    ).toBe(2);
    expect(
      proportionalTicketCancellationCount({
        totalTickets: 4,
        completedRefundCents: 7500,
        orderTotalCents: 10000,
        alreadyCancelledTickets: 2,
      }),
    ).toBe(1);
  });

  it("sem reembolso ou sem bilhetes não cancela nada", () => {
    expect(
      proportionalTicketCancellationCount({
        totalTickets: 4,
        completedRefundCents: 0,
        orderTotalCents: 10000,
        alreadyCancelledTickets: 0,
      }),
    ).toBe(0);
    expect(
      proportionalTicketCancellationCount({
        totalTickets: 0,
        completedRefundCents: 5000,
        orderTotalCents: 10000,
        alreadyCancelledTickets: 0,
      }),
    ).toBe(0);
  });
});

describe("F3: revisão manual", () => {
  it("teto de segunda pessoa é 50 000 cêntimos", () => {
    expect(MANUAL_REVIEW_SECOND_REVIEW_THRESHOLD_CENTS).toBe(50_000);
  });

  it("schema continua a exigir evidência escrita", () => {
    expect(
      manualReviewSchema.safeParse({
        paymentId: uuid(6),
        decision: "CONFIRM",
        evidenceNotes: "curta",
      }).success,
    ).toBe(false);
    expect(
      manualReviewSchema.safeParse({
        paymentId: uuid(6),
        decision: "CONFIRM",
        evidenceNotes: "Estado confirmado no portal do prestador.",
      }).success,
    ).toBe(true);
  });
});
