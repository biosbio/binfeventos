import { describe, expect, it } from "vitest";
import {
  clientIpFromHeaders,
  httpsRedirectTarget,
  isValidIp,
  securityHeaders,
  sessionCookieName,
  sessionCookieSecure,
} from "../src/shared/lib/request-security";

function headers(values: Record<string, string>) {
  return { get: (name: string) => values[name.toLowerCase()] ?? null };
}

describe("A5/E4: IP só com TRUST_PROXY=true", () => {
  it("ignora X-Forwarded-For/X-Real-IP forjados sem proxy fiável", () => {
    const forged = headers({ "x-forwarded-for": "1.2.3.4", "x-real-ip": "5.6.7.8" });
    expect(clientIpFromHeaders(forged, {})).toBe("unknown");
    expect(clientIpFromHeaders(forged, { TRUST_PROXY: "false" })).toBe("unknown");
  });

  it("com TRUST_PROXY=true usa o primeiro X-Forwarded-For válido", () => {
    const proxied = headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" });
    expect(clientIpFromHeaders(proxied, { TRUST_PROXY: "true" })).toBe("203.0.113.9");
  });

  it("rejeita valores que não são IP e cai para X-Real-IP/unknown", () => {
    const env = { TRUST_PROXY: "true" };
    expect(clientIpFromHeaders(headers({ "x-forwarded-for": "não-é-ip", "x-real-ip": "198.51.100.2" }), env)).toBe("198.51.100.2");
    expect(clientIpFromHeaders(headers({ "x-forwarded-for": "999.1.1.1" }), env)).toBe("unknown");
    expect(isValidIp("2001:db8::1")).toBe(true);
    expect(isValidIp("1.2.3.4; DROP")).toBe(false);
  });
});

describe("A2/E10: HTTPS forçado em produção", () => {
  const prod = { NODE_ENV: "production" };

  it("redireciona http -> https preservando caminho e query", () => {
    expect(httpsRedirectTarget({
      protocol: "http:", host: "eventos.example.com", pathWithSearch: "/eventos?x=1",
      forwardedProto: null, env: prod,
    })).toBe("https://eventos.example.com/eventos?x=1");
  });

  it("não redireciona https, desenvolvimento nem localhost", () => {
    expect(httpsRedirectTarget({ protocol: "https:", host: "eventos.example.com", pathWithSearch: "/", forwardedProto: null, env: prod })).toBeNull();
    expect(httpsRedirectTarget({ protocol: "http:", host: "eventos.example.com", pathWithSearch: "/", forwardedProto: null, env: { NODE_ENV: "development" } })).toBeNull();
    expect(httpsRedirectTarget({ protocol: "http:", host: "localhost:3000", pathWithSearch: "/", forwardedProto: null, env: prod })).toBeNull();
    expect(httpsRedirectTarget({ protocol: "http:", host: "127.0.0.1:3000", pathWithSearch: "/", forwardedProto: null, env: prod })).toBeNull();
  });

  it("X-Forwarded-Proto só conta com TRUST_PROXY=true", () => {
    const base = { protocol: "http:", host: "eventos.example.com", pathWithSearch: "/", forwardedProto: "https" };
    // Sem proxy fiável, o header forjado não evita o redirect.
    expect(httpsRedirectTarget({ ...base, env: prod })).toBe("https://eventos.example.com/");
    // Atrás de proxy que termina TLS, https no header chega.
    expect(httpsRedirectTarget({ ...base, env: { ...prod, TRUST_PROXY: "true" } })).toBeNull();
  });
});

describe("A2/E10: headers de segurança e cookie", () => {
  it("produção: CSP restritiva, HSTS, anti-frame, nosniff, referrer e permissions", () => {
    const h = securityHeaders({ NODE_ENV: "production" });
    expect(h["Content-Security-Policy"]).toContain("default-src 'self'");
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(h["Content-Security-Policy"]).toContain("object-src 'none'");
    expect(h["Content-Security-Policy"]).not.toContain("unsafe-eval");
    expect(h["Strict-Transport-Security"]).toContain("max-age=31536000");
    expect(h["X-Frame-Options"]).toBe("DENY");
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["Permissions-Policy"]).toContain("camera=()");
  });

  it("desenvolvimento: sem HSTS (não prender localhost em https)", () => {
    expect(securityHeaders({ NODE_ENV: "development" })["Strict-Transport-Security"]).toBeUndefined();
  });

  it("cookie __Host- + Secure só em produção", () => {
    expect(sessionCookieName({ NODE_ENV: "production" })).toBe("__Host-binf_session");
    expect(sessionCookieSecure({ NODE_ENV: "production" })).toBe(true);
    expect(sessionCookieName({ NODE_ENV: "development" })).toBe("binf_session");
    expect(sessionCookieSecure({ NODE_ENV: "development" })).toBe(false);
  });
});
