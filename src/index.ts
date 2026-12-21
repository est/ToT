import { Hono } from "hono";
import { Env, User } from "./lib/types";
import { authMiddleware } from "./middleware/auth";
import { createApiRouter } from "./api/router";

const app = new Hono<{ Bindings: Env; Variables: { user?: User } }>();

app.use("*", authMiddleware);
app.use("/api/*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cache-Control", "no-store");
});
app.get("/api/health", (c) => c.json({ ok: true }));
app.route("/api", createApiRouter());

// SPA fallback for client-side routes (/conv/…, /settings). Static assets are
// served by the assets binding; these paths have no asset so we return index.html.
async function serveIndex(c: any) {
  const url = new URL("/index.html", c.req.url);
  const response = c.env.ASSETS
    ? await c.env.ASSETS.fetch(new Request(url.toString(), c.req.raw))
    : await fetch(url.toString());
  if (!response.ok) return c.text("not found", 404);
  return new Response(response.body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

app.get("/conv/*", serveIndex);
app.get("/settings", serveIndex);

export default app;

export { ChatSessionDO } from "./do/chat-session";
