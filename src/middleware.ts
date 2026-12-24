import { NextResponse, type NextRequest } from "next/server";
import { httpsRedirectTarget, securityHeaders } from "@/shared/lib/request-security";

// ============================================================
// Middleware de transporte (auditoria A2/E10):
// - HTTPS forçado em produção (308, localhost isento;
//   X-Forwarded-Proto só é lido com TRUST_PROXY=true —
//   ver src/shared/lib/request-security.ts).
// - Headers de segurança em todas as respostas cobertas
//   pelo matcher (páginas, API e ficheiros de public/).
// ============================================================

export function middleware(req: NextRequest): NextResponse {
  const redirectTarget = httpsRedirectTarget({
    protocol: req.nextUrl.protocol,
    host: req.nextUrl.host,
    pathWithSearch: `${req.nextUrl.pathname}${req.nextUrl.search}`,
    forwardedProto: req.headers.get("x-forwarded-proto"),
  });

  const response = redirectTarget
    ? NextResponse.redirect(redirectTarget, 308)
    : NextResponse.next();

  for (const [name, value] of Object.entries(securityHeaders())) {
    response.headers.set(name, value);
  }
  // O Next pode voltar a adicionar X-Powered-By fora do middleware;
  // desligar de vez exige poweredByHeader:false no next.config.
  response.headers.delete("x-powered-by");
  return response;
}

export const config = {
  // Tudo exceto assets internos do Next (JS/CSS otimizados e
  // imagens processadas), que já são servidos com o tipo certo.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
