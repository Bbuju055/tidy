/**
 * What the try-it server sends with every response, and what it asks of a run
 * request before spending anything on it.
 */

/**
 * The page loads only its own files: no inline script or style, no third-party
 * fonts or scripts, and it can't be framed by another site.
 */
export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  "Strict-Transport-Security": "max-age=31536000",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function withSecurityHeaders(res: Response): Response {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
}

/**
 * A run must come from this page. Another site can make its visitors' browsers
 * send a form-like POST with no preflight (text/plain), each from a real address,
 * and spend the day's live runs; it cannot send application/json without a
 * preflight this server never approves. Browsers also say where a request came
 * from (Sec-Fetch-Site, Origin): anything cross-site is refused. Tools like curl
 * send neither header and are held to the per-visitor limits as usual.
 */
export function refuseRun(req: Request): { status: number; error: string } | null {
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { status: 415, error: "send JSON with Content-Type: application/json" };

  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return { status: 403, error: "runs can only start from this page" };

  const origin = req.headers.get("origin");
  if (origin) {
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      return { status: 403, error: "runs can only start from this page" };
    }
    if (host !== req.headers.get("host")) return { status: 403, error: "runs can only start from this page" };
  }
  return null;
}
