import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";

// Correções da auditoria run-1: F-01/F14, F-02, F6, F7, F9.
// Testes de comportamento onde dá sem BD (auditoria crítica) e de
// invariante no código/migração onde a regra vive em queries Prisma.

const { auditCreate } = vi.hoisted(() => ({ auditCreate: vi.fn() }));
vi.mock("@/shared/lib/prisma", () => ({
  prisma: { auditLog: { create: auditCreate } },
}));

import { writeAudit } from "../src/shared/audit";

const src = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("F7: writeAudit não engole falha em operação de dinheiro", () => {

  it("critical: propaga o erro", async () => {
    auditCreate.mockImplementation(async () => { throw new Error("db down"); });
    let thrown: unknown = null;
    try {
      await writeAudit({ organizationId: "org", action: "settlement.paid", critical: true });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("db down");
  });

  it("não-crítica: não propaga, mas regista alerta estruturado", async () => {
    auditCreate.mockImplementation(async () => { throw new Error("db down"); });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await writeAudit({ organizationId: "org", action: "event.updated" });
    const logged = JSON.parse(spy.mock.calls[0]?.[0] as string);
    expect(logged).toMatchObject({ level: "alert", event: "audit_write_failed" });
    spy.mockRestore();
  });
});

describe("F-01/F14: transferência nunca devolve QR ao aprovador", () => {
  const access = src("src/modules/access/service.ts");
  it("sem newQrToken na resposta", () => {
    expect(access).not.toContain("newQrToken");
  });
  it("aprovador diferente do requerente", () => {
    expect(access).toContain("request.requesterUserId === ctx.userId");
  });
  it("F9: portaria nega evento não publicado/esgotado", () => {
    expect(access).toContain('ticket.session.event.status !== "PUBLISHED"');
    expect(access).toContain('ticket.session.event.status !== "SOLD_OUT"');
  });
});

describe("F-02: catálogo só do responsável do evento (ou ORG_ADMIN)", () => {
  const inventory = src("src/modules/inventory/service.ts");
  it("permissão de org não salta assertEventOrganizer", () => {
    expect(inventory).not.toContain('if (!ctx.permissions.has("ticketType:manage"))');
    expect(inventory).not.toContain('if (!ctx.permissions.has("batch:manage"))');
    expect(inventory).toContain("assertCatalogManager");
  });
  it("listEvents filtra por responsável/co-organizador", () => {
    const events = src("src/modules/events/service.ts");
    expect(events).toContain("{ responsibleUserId: ctx.userId }");
  });
});

describe("F6/F7/F9: liquidação, dupla aprovação e cancelamento", () => {
  const ledger = src("src/modules/finance/ledger.ts");
  it("deduz caixa BOX_OFFICE já recolhida (depósito confirmado)", () => {
    expect(ledger).toContain('channel: "BOX_OFFICE"');
    expect(ledger).toContain('deposits: { some: { status: "CONFIRMED" } }');
    expect(ledger).toContain("cashCollectedCents");
  });
  it("reembolsos por data de conclusão, só COMPLETED", () => {
    expect(ledger).toContain('status: "COMPLETED"');
    expect(ledger).toContain("refundPaidAt");
  });
  it("reservas só do período, ligadas e consumidas uma vez", () => {
    expect(ledger).toContain("settlementId: null");
    expect(ledger).toContain("data: { settlementId: settlement.id }");
  });
  it("compensação/reservas exigem segunda pessoa validada", () => {
    expect(ledger).toContain("assertSecondApprover");
    expect(ledger).toContain("secondApproverUserId === ctx.userId");
  });
  it("liquidação congelada com evento cancelado com vendas", () => {
    expect(ledger).toContain('session: { event: { status: "CANCELLED" } }');
  });
  it("F9: cancelar com vendas só PLATFORM_ADMIN", () => {
    const events = src("src/modules/events/service.ts");
    expect(events).toContain('to === "CANCELLED" && confirmedOrders > 0 && ctx.platformRole !== "PLATFORM_ADMIN"');
  });
});

describe("F7: migração de imutabilidade", () => {
  it("triggers BEFORE UPDATE OR DELETE nas duas tabelas", () => {
    const sql = src("prisma/migrations/20261120120000_immutable_audit_ledger/migration.sql");
    expect(sql).toContain('BEFORE UPDATE OR DELETE ON "audit_logs"');
    expect(sql).toContain('BEFORE UPDATE OR DELETE ON "financial_ledger_entries"');
  });
});
