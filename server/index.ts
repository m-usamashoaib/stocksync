import express from "express";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { logActivity } from "./activity";
import { createChannels } from "./channels";
import { ShopifyChannel } from "./channels/shopify";
import { SimulatorChannel, loadChaos } from "./channels/simulator";
import { config } from "./config";
import { connectDB } from "./db";
import { Product } from "./models";
import { createQueue } from "./queue";
import { apiRoutes, shopifyWebhook } from "./routes";
import { SyncEngine } from "./sync";

await connectDB(config.MONGODB_URI);
await loadChaos();

const channels = createChannels();
for (const c of Object.values(channels)) if (c instanceof SimulatorChannel) await c.ensureSeeded();

const queue = createQueue(config.REDIS_URL);
const engine = new SyncEngine(channels, queue);
queue.start(engine.handlers, (name, data, err) => engine.onFinalFailure(name, data, err));

const app = express();
app.disable("x-powered-by");
app.use("/webhooks/shopify", shopifyWebhook(channels, queue)); // before any JSON parser: needs the raw body
app.use("/api", apiRoutes(channels, queue));

if (config.NODE_ENV === "production") {
  const dir = join(import.meta.dirname, "public");
  if (existsSync(dir)) {
    app.use(express.static(dir, { maxAge: "1h", index: false }));
    app.get(/^(?!\/api|\/webhooks).*/, (_req, res) => res.sendFile(join(dir, "index.html")));
  }
} else {
  // Development: serve the React dashboard through Vite with hot reload.
  const { createServer } = await import("vite");
  const vite = await createServer({ server: { middlewareMode: true }, appType: "spa" });
  app.use(vite.middlewares);
}

app.listen(config.PORT, () => {
  const modes = Object.values(channels).map((c) => `${c.name}: ${c.mode}`).join(", ");
  console.log(`StockSync on http://localhost:${config.PORT} (${modes}; queue: ${config.REDIS_URL ? "BullMQ/Redis" : "in-memory"})`);
});

// First run: import the catalog.
if (!(await Product.exists({}))) await queue.add("import", {}, { jobId: "import" });

// Periodic reconcile: the safety net for missed webhooks.
setInterval(() => void queue.add("reconcile", {}, { jobId: "reconcile" }), config.RECONCILE_EVERY_SECONDS * 1000).unref();

// Live Shopify: subscribe to inventory webhooks when we have a public URL.
if (channels.shopify instanceof ShopifyChannel && config.PUBLIC_URL) {
  const url = `${config.PUBLIC_URL.replace(/\/$/, "")}/webhooks/shopify`;
  channels.shopify
    .registerWebhook(url)
    .then((r) => logActivity({ level: "info", kind: "system", message: `Shopify webhook ${r}: ${url}` }))
    .catch((err: Error) => logActivity({ level: "error", kind: "system", message: `Shopify webhook registration failed: ${err.message}` }));
}

const shutdown = async () => {
  await queue.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
