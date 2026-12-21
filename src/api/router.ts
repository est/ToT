import { Hono } from "hono";
import { Env } from "../lib/types";
import { requireUser } from "../middleware/auth";
import { createProviderRoutes } from "./providers";
import { createChatRoutes } from "./chat";
import { createAuthRoutes } from "./auth";

export function createApiRouter() {
  const api = new Hono<{ Bindings: Env }>();
  api.route("/auth", createAuthRoutes());

  // Everything else requires a session (ADR-024).
  api.use("/provider/*", requireUser);
  api.use("/chat/*", requireUser);
  api.route("/provider", createProviderRoutes());
  api.route("/chat", createChatRoutes());
  return api;
}
