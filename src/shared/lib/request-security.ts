// ============================================================
// Segurança de pedido/transporte (auditoria A2/A5, E4/E10)
//
// Funções puras (sem imports Node) para poderem correr no
// middleware (edge) e nas rotas API, e serem testáveis.
//
// TRUST_PROXY=true SÓ quando a app está atrás de um proxy
// conhecido que SOBREScreve X-Forwarded-For / X-Real-IP /
// X-Forwarded-Proto. Sem isso, esses headers são forjáveis
// por qualquer cliente e são ignorados (IP = "unknown").
// Em produção atrás de proxy que termina TLS é OBRIGATÓRIO
// definir TRUST_PROXY=true e o proxy tem de enviar
// X-Forwarded-Proto: https, senão o redirect HTTPS entra
// em ciclo (a app só vê o pedido interno em HTTP).
// ============================================================

export type EnvLike = Record<string, string | undefined>;

export function isProduction(env: EnvLike = process.env): boolean {
  return env.NODE_ENV === "production";
}

export function trustProxy(env: EnvLike = process.env): boolean {
  return env.TRUST_PROXY?.trim().toLowerCase() === "true";
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isValidIp(value: string): boolean {
  const candidate = value.trim();
  const v4 = IPV4.exec(candidate);
  if (v4) return v4.slice(1).every((octet) => Number(octet) <= 255);
  // IPv6 (com ou sem IPv4 embutido no fim): só hex, ':' e '.'.
  if (!candidate.includes(":") || candidate.length > 45) return false;
  if (!/^[0-9a-fA-F:.]+$/.test(candidate)) return false;
  if (candidate.includes(":::")) return false;
  const groups = candidate.split(":");
  return groups.every((group) => group === "" || /^[0-9a-fA-F]{1,4}$/.test(group) || IPV4.test(group));
}

/**
 * IP do cliente para rate-limit/logs.
 * Sem TRUST_PROXY=true devolve "unknown": quem chama NÃO deve
 * usar um bucket partilhado "unknown" (bloquearia todos os
 * utilizadores); deve saltar o limite por IP e manter os
 * limites por conta/email.
 */
export function clientIpFromHeaders(
  headers: { get(name: string): string | null },
  env: EnvLike = process.env,
): string {
  if (!trustProxy(env)) return "unknown";
  const forwardedFor = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwardedFor && isValidIp(forwardedFor)) return forwardedFor;
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp && isValidIp(realIp)) return realIp;
  return "unknown";
}

export function isKnownIp(ip: string | undefined): ip is string {
  return Boolean(ip) && ip !== "unknown";
}

export function isLocalHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "::1"
  );
}

/**
 * Destino de redirect HTTP->HTTPS em produção, ou null se o
 * pedido já é HTTPS (ou é localhost, isento para dev/testes).
 * X-Forwarded-Proto só conta com TRUST_PROXY=true.
 */
export function httpsRedirectTarget(input: {
  protocol: string; // ex.: "http:" (URL.protocol)
  host: string; // ex.: "eventos.example.com" ou "example.com:8443"
  pathWithSearch: string;
  forwardedProto: string | null;
  env?: EnvLike;
}): string | null {
  const env = input.env ?? process.env;
  if (!isProduction(env)) return null;

  const host = input.host.trim().toLowerCase();
  // Host só com caracteres válidos (evita redirect para host forjado).
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(host) && !/^\[[0-9a-f:]+\](:\d{1,5})?$/.test(host)) {
    return null;
  }
  const hostname = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  if (isLocalHostname(hostname)) return null;

  let effectiveProto = input.protocol.replace(/:$/, "").toLowerCase();
  if (trustProxy(env) && input.forwardedProto) {
    effectiveProto = input.forwardedProto.split(",")[0]!.trim().toLowerCase();
  }
  if (effectiveProto === "https") return null;
  if (effectiveProto !== "http") return null;

  const path = input.pathWithSearch.startsWith("/") ? input.pathWithSearch : `/${input.pathWithSearch}`;
  return `https://${host}${path}`;
}

/** Headers de segurança para todas as respostas (middleware). */
export function securityHeaders(env: EnvLike = process.env): Record<string, string> {
  const production = isProduction(env);
  const csp = [
    "default-src 'self'",
    // Next.js injeta scripts inline de hidratação; sem nonce nesta fase.
    // 'unsafe-eval' só em desenvolvimento (HMR do Next).
    `script-src 'self' 'unsafe-inline'${production ? "" : " 'unsafe-eval'"}`,
    // Estilos inline (style={{...}}) são usados nas páginas atuais.
    "style-src 'self' 'unsafe-inline'",
    // Capas de evento podem ser URL https externa (ver E6); http fica bloqueado.
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src 'self'${production ? "" : " ws: wss:"}`,
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    ...(production ? ["upgrade-insecure-requests"] : []),
  ].join("; ");

  const headers: Record<string, string> = {
    "Content-Security-Policy": csp,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), usb=(), payment=(self)",
    "Cross-Origin-Opener-Policy": "same-origin",
    "X-DNS-Prefetch-Control": "off",
  };
  if (production) {
    // Sem "preload": irreversível na prática e exige submissão à lista.
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  }
  return headers;
}

/**
 * Nome do cookie de sessão. Em produção usa o prefixo __Host-
 * (exige Secure + Path=/ + sem Domain — cumprido em auth.ts),
 * o que impede um subdomínio de plantar/sobrepor o cookie.
 * Em desenvolvimento mantém o nome simples para HTTP local/LAN
 * continuar a funcionar. Consequência: sessões abertas antes
 * do deploy em produção deixam de ser reconhecidas (re-login).
 */
export function sessionCookieName(env: EnvLike = process.env): string {
  return isProduction(env) ? "__Host-binf_session" : "binf_session";
}

export function sessionCookieSecure(env: EnvLike = process.env): boolean {
  // Secure sempre em produção (fail-closed); em dev HTTP local
  // um cookie Secure seria descartado fora de localhost.
  return isProduction(env);
}
