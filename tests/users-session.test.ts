import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sessionCreate: vi.fn(),
  sessionUpdateMany: vi.fn(),
  cookieGet: vi.fn(),
  cookieSet: vi.fn(),
  cookieDelete: vi.fn(),
}));

vi.mock("@/shared/lib/prisma", () => ({
  prisma: {
    session: {
      create: mocks.sessionCreate,
      updateMany: mocks.sessionUpdateMany,
      findUnique: vi.fn().mockResolvedValue(null),
    },
    orgMembership: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn() },
  },
}));

vi.mock("@/shared/audit", () => ({ assertOrgActive: vi.fn() }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: mocks.cookieGet,
    set: mocks.cookieSet,
    delete: mocks.cookieDelete,
  }),
}));

import { createSession, markPanelVerified, PANEL_VERIFIED_TTL_MS } from "../src/shared/auth";

describe("A3: step-up do painel dura 10 minutos, não 12 horas", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessionCreate.mockResolvedValue({});
    mocks.sessionUpdateMany.mockResolvedValue({ count: 1 });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("login com MFA (panelVerified) grava janela de ~10 min e sessão de 12h", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const before = Date.now();
    await createSession("admin-1", null, true);
    const after = Date.now();

    const data = mocks.sessionCreate.mock.calls[0]![0].data;
    expect(PANEL_VERIFIED_TTL_MS).toBe(10 * 60 * 1000);
    expect(data.panelVerifiedUntil.getTime()).toBeGreaterThanOrEqual(before + PANEL_VERIFIED_TTL_MS);
    expect(data.panelVerifiedUntil.getTime()).toBeLessThanOrEqual(after + PANEL_VERIFIED_TTL_MS);
    expect(data.expiresAt.getTime() - before).toBeGreaterThan(11 * 60 * 60 * 1000);
  });

  it("sem step-up, panelVerifiedUntil fica null", async () => {
    await createSession("user-1", null, false);
    expect(mocks.sessionCreate.mock.calls[0]![0].data.panelVerifiedUntil).toBeNull();
  });

  it("markPanelVerified usa a mesma janela de 10 min", async () => {
    const before = Date.now();
    await markPanelVerified("session-1");
    const data = mocks.sessionUpdateMany.mock.calls[0]![0].data;
    expect(data.panelVerifiedUntil.getTime()).toBeGreaterThanOrEqual(before + PANEL_VERIFIED_TTL_MS);
    expect(data.panelVerifiedUntil.getTime()).toBeLessThanOrEqual(Date.now() + PANEL_VERIFIED_TTL_MS);
  });
});

describe("A2: cookie de sessão", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessionCreate.mockResolvedValue({});
  });
  afterEach(() => vi.unstubAllEnvs());

  it("produção: __Host- + Secure + HttpOnly + SameSite=Lax + Path=/ sem Domain", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await createSession("user-1", null, false);
    const [name, , options] = mocks.cookieSet.mock.calls[0]!;
    expect(name).toBe("__Host-binf_session");
    expect(options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    expect(options.domain).toBeUndefined();
  });

  it("desenvolvimento: nome simples sem Secure (HTTP local/LAN)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    await createSession("user-1", null, false);
    const [name, , options] = mocks.cookieSet.mock.calls[0]!;
    expect(name).toBe("binf_session");
    expect(options).toMatchObject({ httpOnly: true, secure: false, sameSite: "lax", path: "/" });
  });
});
