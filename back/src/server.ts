import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import { existsSync } from "node:fs";
import Fastify, { type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { config, fastifyTrustProxy } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { authRoutes } from "./routes/auth.js";
import { usersRoutes } from "./routes/users.js";
import { sharesRoutes } from "./routes/shares.js";
import { guestLinkRoutes } from "./routes/guestLink.route.js";
import { reviewRoutes } from "./routes/reviews.js";
import { prAnalysisRoutes } from "./routes/prAnalysis.js";
import { settingsRoutes } from "./routes/settings.js";
import { platformFailureRoutes } from "./routes/platformFailures.js";
import { githubRoutes } from "./routes/github.js";
import { runnerRoutes } from "./routes/runner.js";
import { boardRoutes } from "./routes/board.js";
import { centralRoutes } from "./routes/central.route.js";
import { definitionRequestRoutes } from "./routes/definitionRequest.route.js";
import { sessionRoutes } from "./routes/session.js";
import { agentRoutes } from "./routes/agent.js";
import { mcpRoutes } from "./routes/mcp.js";
import { oauthRoutes } from "./routes/oauth.js";
import { credentialsRoutes } from "./routes/credentials.js";
import { cardSessionRoutes } from "./routes/cardSession.js";
import { branchPrRoutes } from "./routes/branchPr.route.js";
import { chatRoutes } from "./routes/chat.js";
import { accountLoginRoutes } from "./routes/accountLogin.route.js";
import { previewRoutes, installPreviewUpgrade } from "./routes/preview.js";
import { trackSessionSockets } from "./auth/sessionSockets.js";
import { cardSdkRoutes } from "./routes/cardSdk.js";
import { voiceRoutes } from "./routes/voice.js";
import { ensurePreviewOwner } from "./auth/previewProxyAuth.js";
import { APP_VERSION } from "./config/appVersion.config.js";

const API_PATH_PREFIXES = ["/api", "/mcp", "/oauth", "/.well-known"];

export async function buildServer() {
  const app = Fastify({
    logger: false,
    bodyLimit: 16 * 1024 * 1024,
    trustProxy: fastifyTrustProxy(config.trustProxy),
  });

  await app.register(cookie);
  await app.register(cors, { origin: true, credentials: true });
  await app.register(websocket, {
    options: { maxPayload: 16 * 1024 * 1024, perMessageDeflate: false },
  });

  // limitation: `logger: false` also silences the Fastify default error handler, the only trace of a crashed route
  const requestsLoggedAsFailed = new WeakSet<FastifyRequest>();
  app.addHook("onError", async (req, _reply, err) => {
    const status = err.statusCode ?? 500;
    if (status < 500) return;
    requestsLoggedAsFailed.add(req);
    logger.error({ err, method: req.method, route: req.routeOptions.url }, "request failed");
  });
  app.addHook("onResponse", async (req, reply) => {
    const isUnloggedServerError = reply.statusCode >= 500 && !requestsLoggedAsFailed.has(req);
    if (!isUnloggedServerError) return;
    const route = req.routeOptions.url;
    logger.error({ method: req.method, route, status: reply.statusCode, detail: `${reply.statusCode} ${req.method} ${route}` }, "request answered with a server error");
  });

  app.get("/api/health", async () => ({ ok: true, version: APP_VERSION }));
  if (config.previewProxyAuth) await ensurePreviewOwner();

  await app.register(authRoutes);
  await app.register(usersRoutes);
  await app.register(sharesRoutes);
  await app.register(guestLinkRoutes);
  await app.register(settingsRoutes);
  await app.register(platformFailureRoutes);
  await app.register(githubRoutes);
  await app.register(runnerRoutes);
  await app.register(boardRoutes);
  await app.register(centralRoutes);
  await app.register(definitionRequestRoutes);
  await app.register(reviewRoutes);
  await app.register(prAnalysisRoutes);
  await app.register(sessionRoutes);
  await app.register(agentRoutes);
  await app.register(mcpRoutes);
  await app.register(oauthRoutes);
  await app.register(credentialsRoutes);
  await app.register(cardSessionRoutes);
  await app.register(branchPrRoutes);
  await app.register(chatRoutes);
  await app.register(accountLoginRoutes);
  await app.register(previewRoutes);
  await app.register(voiceRoutes);

  app.addHook("onReady", async () => {
    installPreviewUpgrade(app.server);
    trackSessionSockets(app.server);
  });
  await app.register(cardSdkRoutes);

  const staticDir = process.env.VIBEHUB_STATIC_DIR
    ? resolve(process.env.VIBEHUB_STATIC_DIR)
    : resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");

  // limitation: @fastify/static accepts a missing root silently, and every non-API request would then 404 through sendFile
  const hasBuiltUi = existsSync(join(staticDir, "index.html"));
  if (hasBuiltUi) {
    await app.register(fastifyStatic, { root: staticDir, wildcard: false });
  } else {
    logger.info({ staticDir }, "no built UI found — serving the API only (normal in development)");
  }

  const isApiPath = (url: string): boolean => API_PATH_PREFIXES.some((prefix) => url.startsWith(prefix));

  app.setNotFoundHandler(async (req, reply) => {
    if (isApiPath(req.url) || !hasBuiltUi) {
      return await reply.code(404).send({ error: "not found" });
    }
    return await reply.sendFile("index.html");
  });

  return app;
}
