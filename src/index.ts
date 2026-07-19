import { Hono } from "hono";
import { Env, User } from "./lib/types";
import { authMiddleware } from "./middleware/auth";
import { createApiRouter } from "./api/router";

const app = new Hono<{ Bindings: Env; Variables: { user?: User } }>();

app.use("*", authMiddleware);
app.get("/api/health", (c) => c.json({ ok: true }));
app.route("/api", createApiRouter());

// SPA fallback: serve index.html for client-side routes
// This allows /conv/XXX, /settings, etc. to work on page refresh
app.get("/conv/*", async (c) => {
  // Fetch index.html from the static assets
  const url = new URL(c.req.url);
  const indexUrl = new URL("/index.html", url.origin);
  const response = await fetch(indexUrl.toString());
  return new Response(response.body, {
    headers: { "Content-Type": "text/html" },
  });
});

app.get("/settings", async (c) => {
  const url = new URL(c.req.url);
  const indexUrl = new URL("/index.html", url.origin);
  const response = await fetch(indexUrl.toString());
  return new Response(response.body, {
    headers: { "Content-Type": "text/html" },
  });
});

export default app;

export { ChatSessionDO } from "./do/chat-session";
