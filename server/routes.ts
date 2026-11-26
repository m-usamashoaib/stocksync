import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { z } from "zod";
import type { ActivityDTO, ChannelId, OverviewDTO, ProductDTO } from "../shared/types";
import { bus, logActivity, notifyProductsChanged } from "./activity";
import type { Channels } from "./channels";
import { ShopifyChannel } from "./channels/shopify";
import { SimulatorChannel, getChaos, setChaos } from "./channels/simulator";
import { config } from "./config";
import { Activity, ProcessedWebhook, Product, type ProductDoc } from "./models";
import type { JobQueue } from "./queue";

const channelId = z.enum(["shopify", "etsy"]);

function toDTO(p: ProductDoc): ProductDTO {
  return {
    sku: p.sku,
    title: p.title,
    image: p.image ?? null,
    stock: p.stock,
    updatedAt: (p as ProductDoc & { updatedAt: Date }).updatedAt.toISOString(),
    listings: p.listings.map((l) => ({
      channel: l.channel as ChannelId,
      quantity: l.knownQty,
      status: l.status as ProductDTO["listings"][number]["status"],
      lastError: l.lastError ?? null,
      lastSyncedAt: l.lastSyncedAt?.toISOString() ?? null,
    })),
  };
}

/** When ADMIN_TOKEN is set, changes require it (reads stay public for the demo). */
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!config.ADMIN_TOKEN || req.headers.authorization === `Bearer ${config.ADMIN_TOKEN}`) return next();
  res.status(401).json({ error: "Admin token required" });
}

export function apiRoutes(channels: Channels, queue: JobQueue): Router {
  const r = express.Router();
  r.use(express.json());

  r.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  r.get("/overview", async (_req, res) => {
    const since = new Date(Date.now() - 86_400_000);
    const [statuses, queueStats, products, inSync, agg] = await Promise.all([
      Promise.all(Object.values(channels).map(async (c) => ({ id: c.id, name: c.name, mode: c.mode, ...(await c.status()) }))),
      queue.stats(),
      Product.countDocuments(),
      Product.countDocuments({ listings: { $not: { $elemMatch: { status: { $ne: "synced" } } } } }),
      Activity.aggregate<{ _id: string; n: number; avg: number | null }>([
        { $match: { at: { $gte: since } } },
        { $group: { _id: { $concat: ["$kind", ":", "$level"] }, n: { $sum: 1 }, avg: { $avg: "$durationMs" } } },
      ]),
    ]);
    const count = (key: string) => agg.find((a) => a._id === key)?.n ?? 0;
    const body: OverviewDTO = {
      channels: statuses,
      queue: queueStats,
      products,
      inSync,
      chaos: getChaos(),
      writeProtected: Boolean(config.ADMIN_TOKEN),
      stats24h: {
        pushes: count("push:success"),
        failures: count("push:error"),
        retries: count("retry:warning"),
        conflicts: count("conflict:warning"),
        avgPushMs: agg.find((a) => a._id === "push:success")?.avg ?? null,
      },
    };
    res.json(body);
  });

  r.get("/products", async (_req, res) => {
    const products = await Product.find().sort({ title: 1 }).lean<ProductDoc[]>();
    res.json(products.map(toDTO));
  });

  r.get("/activity", async (_req, res) => {
    const rows = await Activity.find().sort({ at: -1 }).limit(80).lean();
    const out: ActivityDTO[] = rows.map((a) => ({
      id: a._id.toString(),
      at: a.at.toISOString(),
      level: a.level as ActivityDTO["level"],
      kind: a.kind as ActivityDTO["kind"],
      message: a.message,
      sku: a.sku ?? undefined,
      channel: (a.channel as ChannelId) ?? undefined,
      durationMs: a.durationMs ?? undefined,
    }));
    res.json(out);
  });

  /** Live updates for the dashboard (Server-Sent Events). */
  r.get("/stream", (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write(": connected\n\n");
    const onActivity = (a: ActivityDTO) => res.write(`event: activity\ndata: ${JSON.stringify(a)}\n\n`);
    const onProducts = (p: unknown) => res.write(`event: products\ndata: ${JSON.stringify(p)}\n\n`);
    bus.on("activity", onActivity);
    bus.on("products", onProducts);
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      bus.off("activity", onActivity);
      bus.off("products", onProducts);
    });
  });

  r.post("/import", requireAdmin, async (_req, res) => {
    await queue.add("import", {}, { jobId: "import" });
    res.status(202).json({ queued: true });
  });

  r.post("/reconcile", requireAdmin, async (_req, res) => {
    await queue.add("reconcile", {}, { jobId: "reconcile" });
    res.status(202).json({ queued: true });
  });

  /** Demo: a customer buys on a simulated marketplace, which then "sends" its webhook. */
  r.post("/simulate/sale", requireAdmin, async (req, res) => {
    const body = z.object({ channel: channelId, sku: z.string(), qty: z.number().int().min(1).max(10).default(1) }).safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues[0]?.message });
    const adapter = channels[body.data.channel];
    if (!(adapter instanceof SimulatorChannel)) return void res.status(400).json({ error: `${adapter.name} is a live store: sell on the real store instead` });
    const newQty = await adapter.simulateSale(body.data.sku, body.data.qty);
    if (newQty === null) return void res.status(409).json({ error: "Out of stock on that channel" });
    await queue.add("channel-change", { channel: body.data.channel, sku: body.data.sku, qty: newQty, source: "sale" });
    res.status(202).json({ qty: newQty });
  });

  /** Sets the canonical stock (e.g. after a stock count) and pushes it everywhere. */
  r.post("/products/:sku/stock", requireAdmin, async (req, res) => {
    const body = z.object({ stock: z.number().int().min(0).max(1_000_000) }).safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues[0]?.message });
    const sku = String(req.params.sku);
    const before = await Product.findOneAndUpdate({ sku }, { $set: { stock: body.data.stock, "listings.$[].status": "pending" } }).lean<ProductDoc>();
    if (!before) return void res.status(404).json({ error: "Unknown SKU" });
    await logActivity({ level: "info", kind: "system", message: `Stock set manually · ${before.title} · ${before.stock} → ${body.data.stock}`, sku });
    for (const l of before.listings) await queue.add("push", { channel: l.channel as ChannelId, sku }, { jobId: `push-${l.channel}-${sku}` });
    notifyProductsChanged(sku);
    res.status(202).json({ ok: true });
  });

  r.post("/chaos", requireAdmin, async (req, res) => {
    const body = z.object({ value: z.number().min(0).max(0.5) }).safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: "value must be between 0 and 0.5" });
    const value = await setChaos(body.data.value);
    await logActivity({ level: "info", kind: "system", message: value ? `Chaos mode: ${Math.round(value * 100)}% of simulated API calls will fail` : "Chaos mode off" });
    res.json({ value });
  });

  return r;
}

/** Shopify inventory webhooks: verified, de-duplicated, then queued (Shopify wants a reply within 5s). */
export function shopifyWebhook(channels: Channels, queue: JobQueue): Router {
  const r = express.Router();
  r.post("/", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
    const shopify = channels.shopify;
    if (!(shopify instanceof ShopifyChannel)) return void res.status(404).end();
    if (!shopify.verifyWebhook(req.body as Buffer, req.header("x-shopify-hmac-sha256"))) return void res.status(401).end();

    const deliveryId = req.header("x-shopify-webhook-id");
    if (deliveryId) {
      try {
        await ProcessedWebhook.create({ _id: deliveryId });
      } catch {
        return void res.status(200).end(); // duplicate delivery: already handled
      }
    }

    if (req.header("x-shopify-topic") === "inventory_levels/update") {
      const payload = JSON.parse((req.body as Buffer).toString("utf8")) as { inventory_item_id: number; location_id: number; available: number | null };
      const product = await Product.findOne({
        listings: {
          $elemMatch: {
            channel: "shopify",
            "ref.inventoryItemId": `gid://shopify/InventoryItem/${payload.inventory_item_id}`,
            "ref.locationId": `gid://shopify/Location/${payload.location_id}`,
          },
        },
      }).lean<ProductDoc>();
      if (product && payload.available !== null) {
        await queue.add("channel-change", { channel: "shopify", sku: product.sku, qty: payload.available, source: "webhook" });
      }
    }
    res.status(200).end();
  });
  return r;
}
