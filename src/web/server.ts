/**
 * The bot's web server (WEBHOOK_PORT): /healthz for Docker, plus whatever the
 * modules mount: /webhook/:service, the AI tools at /mcp, and the approve links
 * at /auto/approve.
 */
import express, { Router } from "express";
import type { Server } from "node:http";
import type { Client } from "discord.js";
import { log } from "../core/logger.js";
import type { BotModule } from "../core/module.js";

export function startServer(port: number, modules: BotModule[], client: Client, extra: () => Record<string, unknown> = () => ({})): Server {
  const app = express();
  app.disable("x-powered-by");
  // Read everything as text and parse it ourselves: some senders forget Content-Type.
  app.use(express.text({ type: () => true, limit: "1mb" }));

  // Open in a browser to see whether Discord login and command registration worked.
  app.get("/healthz", (_req, res) => {
    res.status(200).json({
      ok: true,
      discord: client.isReady() ? "connected" : client.token === null ? "off" : "connecting",
      bot: client.isReady() ? client.user?.tag : undefined,
      ...extra(),
    });
  });

  const router = Router();
  for (const m of modules) m.routes?.(router);
  app.use(router);

  app.use((_req, res) => {
    res.status(404).json({ error: "not found" });
  });

  const server = app.listen(port, () => log.info(`http: listening on :${port} (webhooks at /webhook/<service>)`));
  server.on("error", (err) => log.error(`http: server error: ${err.message}`));
  return server;
}
