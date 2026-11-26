import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Channels } from "./channels";
import { ShopifyChannel } from "./channels/shopify";
import { SimulatorChannel, setChaos } from "./channels/simulator";
import { connectDB, disconnectDB } from "./db";
import { Activity, Product, SimListing, type ProductDoc } from "./models";
import { MemoryQueue } from "./queue";
import { SyncEngine } from "./sync";

let shopify: SimulatorChannel;
let etsy: SimulatorChannel;
let queue: MemoryQueue;
let engine: SyncEngine;

const SKU = "MUG-CER-01"; // seeded with 24 units

async function state(sku = SKU) {
  const p = (await Product.findOne({ sku }).lean<ProductDoc>())!;
  const sim = async (channel: string) => (await SimListing.findOne({ channel, sku }).lean())!.qty;
  return { stock: p.stock, shopify: await sim("shopify"), etsy: await sim("etsy"), listings: p.listings };
}

/** A customer buys on a simulated channel and its "webhook" is queued, like the API route does. */
async function sell(channel: SimulatorChannel, n = 1, sku = SKU) {
  const qty = await channel.simulateSale(sku, n);
  if (qty !== null) await queue.add("channel-change", { channel: channel.id, sku, qty, source: "sale" });
}

beforeAll(async () => {
  await connectDB();
});
afterAll(async () => {
  await queue?.close();
  await disconnectDB();
});

beforeEach(async () => {
  await Promise.all([Product.deleteMany({}), SimListing.deleteMany({}), Activity.deleteMany({})]);
  await setChaos(0);
  shopify = new SimulatorChannel("shopify", "Shopify", { seed: true, latencyMs: [5, 20] });
  etsy = new SimulatorChannel("etsy", "Etsy", { latencyMs: [5, 20] });
  await shopify.ensureSeeded();
  await queue?.close();
  queue = new MemoryQueue();
  engine = new SyncEngine({ shopify, etsy } as Channels, queue);
  queue.start(engine.handlers, (name, data, err) => engine.onFinalFailure(name, data, err));
  await queue.add("import", {});
  await queue.drain();
});

describe("SyncEngine", () => {
  it("imports the catalog and lists every SKU on Etsy with the same stock", async () => {
    expect(await Product.countDocuments()).toBe(8);
    const s = await state();
    expect(s).toMatchObject({ stock: 24, shopify: 24, etsy: 24 });
    expect(s.listings.every((l) => l.status === "synced")).toBe(true);
  });

  it("propagates a sale on Etsy to Shopify", async () => {
    await sell(etsy, 2);
    await queue.drain();
    expect(await state()).toMatchObject({ stock: 22, shopify: 22, etsy: 22 });
  });

  it("ignores the echo of its own write (no double counting)", async () => {
    await sell(etsy);
    await queue.drain();
    // Shopify's webhook for our own write reports 23: same as what we wrote.
    await queue.add("channel-change", { channel: "shopify", sku: SKU, qty: 23, source: "webhook" });
    await queue.drain();
    expect(await state()).toMatchObject({ stock: 23, shopify: 23, etsy: 23 });
  });

  it("counts simultaneous sales on both channels exactly once each", async () => {
    await Promise.all([sell(etsy), sell(shopify), sell(etsy), sell(shopify, 2)]);
    await queue.drain();
    expect(await state()).toMatchObject({ stock: 19, shopify: 19, etsy: 19 });
  });

  it("handles a sale that lands between read and write (compare-and-swap conflict)", async () => {
    await sell(etsy); // stock 23: a push to Shopify is queued
    // Before that push runs, someone buys on Shopify; its webhook hasn't arrived yet.
    await shopify.simulateSale(SKU, 1);
    await queue.drain();
    // The push hit a stale quantity, applied the Shopify sale, then retried.
    expect(await state()).toMatchObject({ stock: 22, shopify: 22, etsy: 22 });
    expect(await Activity.exists({ kind: "conflict" })).toBeTruthy();
  });

  it("converges despite random 429s and 503s", async () => {
    await setChaos(0.25);
    for (let i = 0; i < 4; i++) await sell(etsy);
    await sell(shopify, 3);
    await queue.drain();
    await setChaos(0);
    expect(await state()).toMatchObject({ stock: 17, shopify: 17, etsy: 17 });
  });

  it("reconcile repairs a missed webhook", async () => {
    // A sale happened on Etsy but its webhook was lost.
    await SimListing.updateOne({ channel: "etsy", sku: SKU }, { $inc: { qty: -3 } });
    await queue.add("reconcile", {});
    await queue.drain();
    expect(await state()).toMatchObject({ stock: 21, shopify: 21, etsy: 21 });
  });

  it("recovers through reconcile after a push runs out of retries", async () => {
    // Shopify's API is down for longer than all retry attempts.
    const realSet = shopify.setQuantity.bind(shopify);
    let down = true;
    shopify.setQuantity = async (...args) => {
      if (down) throw new Error("Shopify API: 503 Service Unavailable");
      return realSet(...args);
    };
    await sell(etsy);
    await queue.drain();
    let s = await state();
    expect(s).toMatchObject({ stock: 23, shopify: 24, etsy: 23 });
    expect(s.listings.find((l) => l.channel === "shopify")?.status).toBe("error");

    // The API recovers; the next reconcile notices Shopify is out of date and re-pushes.
    down = false;
    await queue.add("reconcile", {});
    await queue.drain();
    s = await state();
    expect(s).toMatchObject({ stock: 23, shopify: 23, etsy: 23 });
    expect(s.listings.every((l) => l.status === "synced")).toBe(true);
    expect(await Activity.exists({ kind: "reconcile", message: /re-pushing 1/ })).toBeTruthy();
  });

  it("never lists negative stock when both channels sell the last unit", async () => {
    const sku = "PLNT-MACR-01"; // 5 units
    await Promise.all([sell(etsy, 5, sku), sell(shopify, 2, sku)]);
    await queue.drain();
    const s = await state(sku);
    expect(s.stock).toBe(-2); // the oversell is recorded truthfully...
    expect(s.shopify).toBe(0); // ...but channels show 0, never negative
    expect(s.etsy).toBe(0);
    expect(await Activity.exists({ message: /Oversold/ })).toBeTruthy();
  });
});

describe("Shopify webhook signatures", () => {
  const channel = new ShopifyChannel("demo.myshopify.com", "id", "test-secret");
  const body = Buffer.from(JSON.stringify({ inventory_item_id: 1, available: 5 }));
  const sign = (secret: string) => createHmac("sha256", secret).update(body).digest("base64");

  it("accepts a correctly signed body", () => {
    expect(channel.verifyWebhook(body, sign("test-secret"))).toBe(true);
  });
  it("rejects a wrong signature, a tampered body and a missing header", () => {
    expect(channel.verifyWebhook(body, sign("other-secret"))).toBe(false);
    expect(channel.verifyWebhook(Buffer.from("{}"), sign("test-secret"))).toBe(false);
    expect(channel.verifyWebhook(body, undefined)).toBe(false);
  });
});
