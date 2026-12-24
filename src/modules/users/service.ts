import { authenticator } from "otplib";
import { prisma } from "@/shared/lib/prisma";
import {
  hashPassword,
  verifyPassword,
  rateLimit,
  encryptMfaSecret,
  decryptMfaSecret,
  isEncryptedMfaSecret,
} from "@/shared/lib/security";
import { AppError, BusinessRuleError, ConflictError, UnauthorizedError } from "@/shared/errors";
import { createSession, revokeCurrentSession } from "@/shared/auth";
import { isKnownIp } from "@/shared/lib/request-security";
import { writeAudit } from "@/shared/audit";
import type { LoginInput, RegisterInput } from "./schemas";

// ============================================================
// Módulo users — lógica de negócio de contas.
// Regras de segurança:
// - Login com rate limit (SEC-03/SEC-05) e mensagem genérica em falha.
// - MFA TOTP obrigatório para administradores da plataforma.
// - Auditoria de auth via writeAudit com organizationId da 1ª org do
//   utilizador (Auditoria exige contexto organizacional; contas sem org
//   ficam auditadas pela org do convite aceito, ou logadas em server log).
// ============================================================

/** Registro de novo utilizador. */
export async function registerUser(input: RegisterInput, ip?: string): Promise<{ id: string }> {
  // E1 anti-bot: rate-limit persistente ANTES do hash Argon2
  // (cada registo anónimo custa CPU). Por IP conhecido (só com
  // TRUST_PROXY=true — ver request-security) e por email; sem IP
  // fiável, um teto global protege a CPU em vez de um bucket
  // "unknown" partilhado que bloquearia todos ao mesmo tempo.
  const hourMs = 60 * 60 * 1000;
  if (isKnownIp(ip) && await rateLimit(`register:ip:${ip}`, 10, hourMs)) {
    throw new AppError("RATE_LIMITED", 429, "Demasiados registos. Aguarde antes de tentar novamente.");
  }
  if (await rateLimit(`register:email:${input.email}`, 5, hourMs)) {
    throw new AppError("RATE_LIMITED", 429, "Demasiados registos. Aguarde antes de tentar novamente.");
  }
  if (!isKnownIp(ip) && await rateLimit("register:global", 100, hourMs)) {
    throw new AppError("RATE_LIMITED", 429, "Demasiados registos. Aguarde antes de tentar novamente.");
  }

  // Honeypot: campo invisível que só bots preenchem.
  if (input.website?.trim()) {
    console.log("[audit] user.register_honeypot", { ip });
    throw new BusinessRuleError("Não foi possível concluir o registo. Tente novamente.");
  }

  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) {
    throw new ConflictError("Email já registado.");
  }

  const user = await prisma.user.create({
    data: {
      fullName: input.fullName,
      email: input.email,
      phone: input.phone ?? null,
      passwordHash: await hashPassword(input.password),
      status: "ACTIVE",
    },
    select: { id: true },
  });

  console.log("[audit] user.registered", { userId: user.id, ip });
  return user;
}

/** Autentica; administradores ativos usam MFA e os designados completam a configuração após login. */
export async function loginUser(input: LoginInput, ip?: string): Promise<{ mfaRequired: boolean; isAdmin: boolean; mfaSetupRequired: boolean }> {
  // Rate limit por IP (só IP fiável, A5/E4) + email (SEC-05).
  // Sem proxy fiável não há bucket "unknown" partilhado: fica o
  // limite por email, que não é forjável pelo cliente.
  if (
    (isKnownIp(ip) && await rateLimit(`login:ip:${ip}`, 30, 15 * 60 * 1000)) ||
    await rateLimit(`login:email:${input.email}`, 10, 15 * 60 * 1000)
  ) {
    throw new AppError("RATE_LIMITED", 429, "Demasiadas tentativas de acesso. Aguarde quinze minutos.");
  }

  const user = await prisma.user.findUnique({ where: { email: input.email } });
  const ok = user ? await verifyPassword(user.passwordHash, input.password) : false;

  // Mensagem genérica: nunca revelar se o email existe (SEC-09)
  if (!user || !ok) {
    console.log("[audit] auth.login_failed", { email: input.email, ip });
    throw new UnauthorizedError();
  }
  if (user.status !== "ACTIVE") {
    throw new AppError("ACCOUNT_SUSPENDED", 403, "Conta suspensa ou encerrada.");
  }

  const mfaSetupRequired = user.platformRole === "PLATFORM_ADMIN" && !user.mfaEnabled;
  if (user.platformRole === "PLATFORM_ADMIN" && user.mfaEnabled && !process.env.MFA_ENCRYPTION_KEY) {
    throw new AppError("MFA_ENCRYPTION_KEY_MISSING", 500, "Configure MFA_ENCRYPTION_KEY para proteger o segredo TOTP.");
  }

  if (user.platformRole === "PLATFORM_ADMIN" && user.mfaEnabled) {
    if (!user.mfaSecret) {
      throw new AppError("MFA_MISCONFIGURED", 500, "MFA mal configurado. Contacte o suporte.");
    }
    const mfaSecret = decryptMfaSecret(user.mfaSecret);
    if (!input.totpCode || !authenticator.verify({ token: input.totpCode, secret: mfaSecret })) {
      throw new AppError("MFA_REQUIRED", 401, "Código MFA obrigatório ou inválido.");
    }
    // Migração transparente de segredos antigos em texto claro.
    if (!isEncryptedMfaSecret(user.mfaSecret) && process.env.MFA_ENCRYPTION_KEY) {
      await prisma.user.update({
        where: { id: user.id },
        data: { mfaSecret: encryptMfaSecret(mfaSecret) },
      });
    }
  }

  // Contexto organizacional: primeira associação aceita, senão null
  const membership = await prisma.orgMembership.findFirst({
    where: { userId: user.id, acceptedAt: { not: null } },
    orderBy: { acceptedAt: "asc" },
    select: { organizationId: true },
  });

  await createSession(
    user.id,
    membership?.organizationId ?? null,
    user.platformRole === "PLATFORM_ADMIN" && user.mfaEnabled,
  );
  return {
    mfaRequired: false,
    isAdmin: user.platformRole === "PLATFORM_ADMIN" && user.mfaEnabled,
    mfaSetupRequired,
  };
}

/**
 * Inicia ativação de MFA: gera segredo + URL otpauth (QR a ler na app).
 * A4: exige reautenticação com a password atual e tem rate-limit —
 * uma sessão roubada, só por si, não chega para registar o
 * autenticador do atacante.
 */
export async function beginEnableMfa(userId: string, password: string, ip?: string): Promise<{
  otpauthUrl: string;
  secret: string;
}> {
  if (await rateLimit(`mfa-setup:${userId}`, 5, 5 * 60 * 1000)) {
    throw new AppError("RATE_LIMITED", 429, "Demasiadas tentativas. Aguarde cinco minutos.");
  }
  if (isKnownIp(ip) && await rateLimit(`mfa-setup:ip:${ip}`, 10, 15 * 60 * 1000)) {
    throw new AppError("RATE_LIMITED", 429, "Demasiadas tentativas. Aguarde quinze minutos.");
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, mfaEnabled: true, passwordHash: true },
  });
  if (!user) throw new UnauthorizedError();
  if (!(await verifyPassword(user.passwordHash, password))) {
    throw new AppError("INVALID_CREDENTIALS", 401, "Password inválida.");
  }
  if (user.mfaEnabled) {
    throw new BusinessRuleError("MFA já está ativo. Não é permitido substituir o segredo sem um fluxo de recuperação.");
  }

  const secret = authenticator.generateSecret();
  // Guarda o segredo ANTES de ativar; confirmação acontece depois
  await prisma.user.update({
    where: { id: userId },
    data: { mfaSecret: encryptMfaSecret(secret) },
  });

  const otpauthUrl = authenticator.keyuri(user.email, "BINF EVENTOS", secret);
  return { otpauthUrl, secret };
}

/**
 * Confirma ativação de MFA com o primeiro código válido.
 * A4: exige outra vez a password atual e, ao ativar, revoga
 * todas as OUTRAS sessões (a atual continua) para sessões
 * antigas/roubadas não sobreviverem à ativação do MFA.
 * Sem currentSessionId revoga todas (fail-closed).
 */
export async function confirmEnableMfa(
  userId: string,
  totpCode: string,
  password: string,
  currentSessionId?: string,
): Promise<void> {
  if (await rateLimit(`mfa-enable:${userId}`, 5, 5 * 60 * 1000)) {
    throw new AppError("RATE_LIMITED", 429, "Demasiadas tentativas. Aguarde cinco minutos.");
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { mfaSecret: true, mfaEnabled: true, passwordHash: true },
  });
  if (!user) throw new UnauthorizedError();
  if (!(await verifyPassword(user.passwordHash, password))) {
    throw new AppError("INVALID_CREDENTIALS", 401, "Password inválida.");
  }
  if (user.mfaEnabled) {
    throw new BusinessRuleError("MFA já está ativo. Não é permitido substituir o segredo sem um fluxo de recuperação.");
  }
  if (!user.mfaSecret) {
    throw new BusinessRuleError("Ative o MFA antes de confirmar.");
  }
  if (!authenticator.verify({ token: totpCode, secret: decryptMfaSecret(user.mfaSecret) })) {
    throw new AppError("INVALID_MFA_CODE", 422, "Código inválido. Tente novamente.");
  }
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { mfaEnabled: true } });
    await tx.session.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(currentSessionId ? { id: { not: currentSessionId } } : {}),
      },
      data: { revokedAt: new Date() },
    });
  });
  const auditOrganization = await prisma.organization.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true } });
  if (auditOrganization) {
    await writeAudit({ organizationId: auditOrganization.id, actorUserId: userId, action: "auth.mfa_enabled", after: { mfaEnabled: true } });
  } else {
    console.log("[audit] auth.mfa_enabled", { userId });
  }
}

/** Logout: revoga a sessão atual. */
export async function logoutUser(): Promise<void> {
  await revokeCurrentSession();
}
