import { cookies } from "next/headers";
import { prisma } from "@/shared/lib/prisma";
import { sha256 } from "@/shared/lib/security";
import { sessionCookieName, sessionCookieSecure } from "@/shared/lib/request-security";
import { assertOrgActive } from "@/shared/audit";
import { AppError, ForbiddenError, UnauthorizedError } from "@/shared/errors";
import type { PermissionCode } from "@/shared/permissions";

// ============================================================
// Sessão + Guards de autorização (SEC-01, SEC-02, SEC-03)
//
// - Sessão opaca: cookie HttpOnly/Secure/SameSite guarda o token PLANO;
//   a base guarda apenas o SHA-256 (tokenHash).
// - Contexto organizacional obrigatório para operações multiempresa.
// - requirePermission valida ABAC: permissão + pertença à organização.
// ============================================================

/**
 * Nome base do cookie em desenvolvimento. Em produção o nome real
 * leva o prefixo __Host- (ver sessionCookieName) — não usar esta
 * constante para ler/escrever o cookie.
 */
export const SESSION_COOKIE = "binf_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 horas
/** Janela curta de step-up do painel (A3): igual para login e /acesso-painel. */
export const PANEL_VERIFIED_TTL_MS = 10 * 60 * 1000; // 10 minutos

export interface AuthContext {
  userId: string;
  email: string;
  organizationId: string | null;
  permissions: Set<string>;
  mfaEnabled: boolean;
  platformRole: "USER" | "PLATFORM_ADMIN";
  sessionId: string;
  panelVerifiedUntil: Date | null;
}

/** Cria a sessão e define o cookie seguro. */
export async function createSession(
  userId: string,
  organizationId: string | null,
  panelVerified = false,
): Promise<void> {
  const token = crypto.randomUUID() + "." + crypto.randomUUID().replace(/-/g, "");
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_TTL_MS);

  await prisma.session.create({
    data: {
      userId,
      organizationId,
      tokenHash: sha256(token),
      expiresAt,
      // A3: mesmo com MFA no login, o painel só fica verificado
      // por 10 minutos — nunca pelas 12h da sessão.
      panelVerifiedUntil: panelVerified ? new Date(now + PANEL_VERIFIED_TTL_MS) : null,
    },
  });

  const store = await cookies();
  // A2: em produção, __Host- + Secure + HttpOnly + SameSite=Lax +
  // Path=/ e sem Domain (requisitos do prefixo __Host-).
  store.set(sessionCookieName(), token, {
    httpOnly: true, // SEC-03: inacessível a JavaScript
    secure: sessionCookieSecure(),
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  });
}

/** Revoga a sessão atual (logout / suspeita de abuso). */
export async function revokeCurrentSession(): Promise<void> {
  const store = await cookies();
  const token = store.get(sessionCookieName())?.value;
  if (!token) return;
  await prisma.session.updateMany({
    where: { tokenHash: sha256(token), revokedAt: null },
    data: { revokedAt: new Date() },
  });
  store.delete(sessionCookieName());
}

/** Carrega o contexto de autenticação da sessão atual ou null. */
export async function getAuthContext(): Promise<AuthContext | null> {
  const store = await cookies();
  const token = store.get(sessionCookieName())?.value;
  if (!token) return null;

  const session = await prisma.session.findUnique({
    where: { tokenHash: sha256(token) },
    include: { user: true },
  });

  if (!session) return null;
  if (session.revokedAt || session.expiresAt < new Date()) return null;
  if (session.user.status !== "ACTIVE") return null;

  // A designado a administrador só recebe privilégios de plataforma depois
  // de concluir a configuração do seu próprio MFA.
  const platformAdminActive = session.user.platformRole === "PLATFORM_ADMIN" && session.user.mfaEnabled;

  // Permissões limitadas à organização ativa da sessão (ABAC).
  // Nunca agregar permissões de organizações diferentes.
  const permissions = new Set<string>();
  if (session.organizationId) {
    const memberships = await prisma.orgMembership.findMany({
      where: {
        userId: session.userId,
        organizationId: session.organizationId,
        acceptedAt: { not: null },
      },
      include: {
        role: {
          include: {
            rolePermissions: { include: { permission: true } },
          },
        },
      },
    });
    for (const membership of memberships) {
      for (const rolePermission of membership.role.rolePermissions) {
        const code = rolePermission.permission.code;
        // Platform-wide permissions derive only from User.platformRole,
        // never from an organization membership or a custom organization role.
        if (code !== "admin:platform" && code !== "subscription:manage") {
          permissions.add(code);
        }
      }
    }
  }

  if (platformAdminActive) {
    permissions.add("admin:platform");
    permissions.add("subscription:manage");
    permissions.add("audit:read");
  }

  return {
    userId: session.user.id,
    email: session.user.email,
    organizationId: session.organizationId,
    permissions,
    mfaEnabled: session.user.mfaEnabled,
    platformRole: platformAdminActive ? "PLATFORM_ADMIN" : "USER",
    sessionId: session.id,
    panelVerifiedUntil: session.panelVerifiedUntil,
  };
}

/** Exige sessão válida. */
export async function requireAuth(): Promise<AuthContext> {
  const ctx = await getAuthContext();
  if (!ctx) throw new UnauthorizedError();
  return ctx;
}

/**
 * Exige sessão + permissão + contexto organizacional (ABAC).
 * A permissão só vale DENTRO da organização ativa da sessão.
 */
export async function requirePermission(permission: PermissionCode): Promise<AuthContext> {
  const ctx = await requirePanelAuth();
  if (!ctx.organizationId && !ctx.permissions.has("admin:platform")) {
    throw new ForbiddenError("no-active-organization");
  }
  if (!ctx.permissions.has(permission)) {
    throw new ForbiddenError(permission);
  }
  if (ctx.organizationId && ctx.platformRole !== "PLATFORM_ADMIN") {
    await assertOrgActive(ctx.organizationId);
  }
  return ctx;
}

/** Utilizador autenticado pertence à organização indicada? */
export async function isMemberOf(ctx: AuthContext, organizationId: string): Promise<boolean> {
  // Nunca confiar apenas no organizationId guardado na sessão: a
  // associação pode ter sido revogada depois da criação da sessão.
  const membership = await prisma.orgMembership.findFirst({
    where: {
      userId: ctx.userId,
      organizationId,
      acceptedAt: { not: null },
    },
    select: { id: true },
  });
  return membership !== null;
}

/** Exige autenticação reforçada recente para qualquer rota sob /painel. */
export async function requirePanelAuth(): Promise<AuthContext> {
  const ctx = await requireAuth();
  if (!ctx.panelVerifiedUntil || ctx.panelVerifiedUntil.getTime() <= Date.now()) {
    throw new AppError("PANEL_STEP_UP_REQUIRED", 401, "Autenticação reforçada necessária.");
  }
  return ctx;
}

/** Marca apenas a sessão atual como validada, por uma janela curta. */
export async function markPanelVerified(sessionId: string): Promise<void> {
  const { prisma } = await import("@/shared/lib/prisma");
  await prisma.session.updateMany({
    where: { id: sessionId, revokedAt: null, expiresAt: { gt: new Date() } },
    data: { panelVerifiedUntil: new Date(Date.now() + PANEL_VERIFIED_TTL_MS) },
  });
}
