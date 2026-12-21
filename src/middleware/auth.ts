import { Context, Next } from "hono";
import { Env, User, packSessionCookie, unpackSessionCookie } from "../lib/types";
import { validateSession } from "../lib/auth";

export type AppContext = Context<{ Bindings: Env; Variables: { user?: User } }>;

export async function authMiddleware(c: AppContext, next: Next) {
  const cookie = c.req.header("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)session=([^;]+)/);

  if (match) {
    const parsed = unpackSessionCookie(match[1]);
    if (parsed) {
      const user = await validateSession(c.env.DB, parsed.userId, parsed.tokenHex);
      if (user) c.set("user", user);
    }
  }

  await next();
}

/** Reject unauthenticated API requests. Apply to every /api domain except /auth and /health. */
export async function requireUser(c: AppContext, next: Next) {
  if (!c.get("user")) {
    return c.json({ data: null, em: "unauthorized" }, 401);
  }
  await next();
}

/** Build the session cookie. `Secure` is added on https so prod cookies never travel in clear. */
export function sessionCookie(userId: number, token: Uint8Array, secure: boolean): string {
  const value = packSessionCookie(userId, token);
  return `session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${secure ? "; Secure" : ""}`;
}

export function isSecureRequest(c: AppContext): boolean {
  return new URL(c.req.url).protocol === "https:";
}
