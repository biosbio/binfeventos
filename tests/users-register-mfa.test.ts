import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  createUser: vi.fn(),
  updateUser: vi.fn(),
  findOrganization: vi.fn(),
  txUpdateUser: vi.fn(),
  txUpdateSessions: vi.fn(),
  rateLimit: vi.fn(),
  hashPassword: vi.fn(),
  verifyPassword: vi.fn(),
  encryptMfaSecret: vi.fn(),
  decryptMfaSecret: vi.fn(),
  verifyTotp: vi.fn(),
  generateSecret: vi.fn(),
  keyuri: vi.fn(),
}));

vi.mock("@/shared/lib/prisma", () => ({
  prisma: {
    user: { findUnique: mocks.findUser, create: mocks.createUser, update: mocks.updateUser },
    organization: { findFirst: mocks.findOrganization },
    orgMembership: { findFirst: vi.fn() },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        user: { update: mocks.txUpdateUser },
        session: { updateMany: mocks.txUpdateSessions },
      }),
  },
}));

vi.mock("@/shared/lib/security", () => ({
  hashPassword: mocks.hashPassword,
  verifyPassword: mocks.verifyPassword,
  rateLimit: mocks.rateLimit,
  encryptMfaSecret: mocks.encryptMfaSecret,
  decryptMfaSecret: mocks.decryptMfaSecret,
  isEncryptedMfaSecret: vi.fn().mockReturnValue(true),
}));

vi.mock("@/shared/auth", () => ({
  createSession: vi.fn(),
  revokeCurrentSession: vi.fn(),
}));

vi.mock("@/shared/audit", () => ({ writeAudit: vi.fn() }));

vi.mock("otplib", () => ({
  authenticator: {
    verify: mocks.verifyTotp,
    generateSecret: mocks.generateSecret,
    keyuri: mocks.keyuri,
  },
}));

import { beginEnableMfa, confirmEnableMfa, registerUser } from "../src/modules/users/service";

const validRegister = {
  fullName: "Ana Silva",
  email: "ana@example.com",
  phone: "+245955123456",
  password: "SenhaF0rte2026",
};

describe("E1: registo com rate-limit persistente e honeypot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rateLimit.mockResolvedValue(false);
    mocks.findUser.mockResolvedValue(null);
    mocks.hashPassword.mockResolvedValue("hash");
    mocks.createUser.mockResolvedValue({ id: "user-1" });
  });

  it("aplica limites por IP conhecido e por email antes de criar", async () => {
    await expect(registerUser(validRegister, "203.0.113.9")).resolves.toEqual({ id: "user-1" });
    expect(mocks.rateLimit).toHaveBeenCalledWith("register:ip:203.0.113.9", 10, 60 * 60 * 1000);
    expect(mocks.rateLimit).toHaveBeenCalledWith("register:email:ana@example.com", 5, 60 * 60 * 1000);
  });

  it("sem IP fiável usa teto global em vez de bucket unknown", async () => {
    await registerUser(validRegister, "unknown");
    expect(mocks.rateLimit).not.toHaveBeenCalledWith(expect.stringContaining("register:ip:"), expect.anything(), expect.anything());
    expect(mocks.rateLimit).toHaveBeenCalledWith("register:global", 100, 60 * 60 * 1000);
  });

  it("429 quando o limite é atingido, sem hash nem criação", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(registerUser(validRegister, "203.0.113.9")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(mocks.hashPassword).not.toHaveBeenCalled();
    expect(mocks.createUser).not.toHaveBeenCalled();
  });

  it("honeypot preenchido é rejeitado sem criar conta", async () => {
    await expect(registerUser({ ...validRegister, website: "http://spam.example" }, "203.0.113.9"))
      .rejects.toMatchObject({ code: "BUSINESS_RULE" });
    expect(mocks.createUser).not.toHaveBeenCalled();
    expect(mocks.hashPassword).not.toHaveBeenCalled();
  });
});

describe("A4: enrolamento MFA exige reautenticação", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rateLimit.mockResolvedValue(false);
    mocks.verifyPassword.mockResolvedValue(true);
    mocks.verifyTotp.mockReturnValue(true);
    mocks.generateSecret.mockReturnValue("BASE32SECRET");
    mocks.encryptMfaSecret.mockReturnValue("enc:v1:...");
    mocks.decryptMfaSecret.mockReturnValue("BASE32SECRET");
    mocks.keyuri.mockReturnValue("otpauth://totp/BINF");
    mocks.updateUser.mockResolvedValue({});
    mocks.txUpdateUser.mockResolvedValue({});
    mocks.txUpdateSessions.mockResolvedValue({ count: 2 });
    mocks.findOrganization.mockResolvedValue(null);
    mocks.findUser.mockResolvedValue({
      email: "admin@example.com",
      mfaEnabled: false,
      mfaSecret: "enc:v1:...",
      passwordHash: "hash",
    });
  });

  it("setup com password errada não gera nem grava segredo", async () => {
    mocks.verifyPassword.mockResolvedValue(false);
    await expect(beginEnableMfa("user-1", "errada", "203.0.113.9"))
      .rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it("setup tem rate-limit por utilizador", async () => {
    mocks.rateLimit.mockResolvedValue(true);
    await expect(beginEnableMfa("user-1", "certa")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(mocks.rateLimit).toHaveBeenCalledWith("mfa-setup:user-1", 5, 5 * 60 * 1000);
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
  });

  it("setup com password certa grava segredo cifrado", async () => {
    await expect(beginEnableMfa("user-1", "certa")).resolves.toMatchObject({ secret: "BASE32SECRET" });
    expect(mocks.updateUser).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { mfaSecret: "enc:v1:..." },
    });
  });

  it("confirm com password errada não ativa MFA nem revoga sessões", async () => {
    mocks.verifyPassword.mockResolvedValue(false);
    await expect(confirmEnableMfa("user-1", "123456", "errada", "session-atual"))
      .rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect(mocks.txUpdateUser).not.toHaveBeenCalled();
    expect(mocks.txUpdateSessions).not.toHaveBeenCalled();
  });

  it("confirm válido ativa MFA e revoga as outras sessões, mantendo a atual", async () => {
    await confirmEnableMfa("user-1", "123456", "certa", "session-atual");
    expect(mocks.txUpdateUser).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { mfaEnabled: true },
    });
    expect(mocks.txUpdateSessions).toHaveBeenCalledWith({
      where: { userId: "user-1", revokedAt: null, id: { not: "session-atual" } },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it("confirm sem sessão atual conhecida revoga todas (fail-closed)", async () => {
    await confirmEnableMfa("user-1", "123456", "certa");
    expect(mocks.txUpdateSessions).toHaveBeenCalledWith({
      where: { userId: "user-1", revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });
});
