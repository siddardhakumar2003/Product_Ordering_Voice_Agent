import { existsSync } from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { config } from "./config.js";
import { getDb } from "./db.js";
import { registerCallWs } from "./voice/wsHandler.js";

const app = Fastify({ logger: true });

await app.register(fastifyWebsocket);

app.get("/api/retailers", async () => {
  const db = getDb();
  return db
    .prepare(
      `SELECT retailer_id as retailerId, name, city, state, preferred_language as preferredLanguage, outlet_type as outletType
       FROM retailers ORDER BY name`
    )
    .all();
});

app.get("/api/scenarios", async () => {
  const db = getDb();
  return db.prepare(`SELECT scenario_id as scenarioId, scenario_name as scenarioName FROM call_scenarios ORDER BY scenario_id`).all();
});

registerCallWs(app);

// web/dist only exists once the frontend has been built (M6) — don't fail startup before then.
const webDist = path.resolve(process.cwd(), "web/dist");
if (existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist });
  app.setNotFoundHandler((req, reply) => {
    if (req.raw.url?.startsWith("/api") || req.raw.url?.startsWith("/ws")) {
      reply.code(404).send({ error: "not_found" });
    } else {
      reply.sendFile("index.html");
    }
  });
} else {
  app.log.warn("web/dist not found — frontend not built yet, API/WS endpoints still served");
}

app.listen({ port: config.port, host: "0.0.0.0" }).then(() => {
  app.log.info(`Marico telecalling agent listening on :${config.port}`);
});
