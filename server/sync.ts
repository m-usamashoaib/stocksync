import type { ChannelId } from "../shared/types";
import { logActivity, notifyProductsChanged } from "./activity";
import { PRIMARY, type Channels } from "./channels";
import { StaleQuantityError } from "./channels/types";
import { Product, type ProductDoc } from "./models";
import { MAX_ATTEMPTS, RateLimitedError, type Handlers, type JobMap, type JobQueue } from "./queue";

type Change = Omit<JobMap["channel-change"], "source"> & { source: JobMap["channel-change"]["source"] | "conflict" };

/**
 * The sync engine. Every product has one canonical `stock`; channels report changes as
 * deltas against the quantity we last knew they had, and pushes bring each channel back
 * to the canonical stock.
 */
export class SyncEngine {
  constructor(private readonly channels: Channels, private readonly queue: JobQueue) {}

  private name = (id: ChannelId) => this.channels[id].name;
  private others = (id: ChannelId) => (Object.keys(this.channels) as ChannelId[]).filter((c) => c !== id);

  readonly handlers: Handlers = {
    "channel-change": (data) => this.applyChange(data),
    push: (data, info) => this.push(data, info.attempt),
    reconcile: () => this.reconcile(),
    import: () => this.importCatalog(),
  };

  /**
   * A channel now has `qty` for this SKU. The difference from what we last knew is a sale
   * (or a restock), applied atomically to the canonical stock, then pushed everywhere else.
   */
  async applyChange({ channel, sku, qty, source }: Change): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const product = await Product.findOne({ sku }).lean<ProductDoc>();
      const listing = product?.listings.find((l) => l.channel === channel);
      if (!product || !listing) return; // not a product we sync

      const delta = qty - listing.knownQty;
      // Zero delta: nothing changed, or it's the echo of our own write. Either way, ignore it.
      if (delta === 0) return;

      // Compare-and-swap on knownQty, so concurrent events for the same listing can't double-count.
      const updated = await Product.findOneAndUpdate(
        { _id: product._id, listings: { $elemMatch: { channel, knownQty: listing.knownQty } } },
        { $inc: { stock: delta }, $set: { "listings.$.knownQty": qty, "listings.$.lastSyncedAt": new Date() } },
        { returnDocument: "after", projection: { stock: 1 } },
      ).lean<ProductDoc>();
      if (!updated) continue; // lost a race: re-read and try again

      // Use the stock returned by the atomic update: a sale on another channel may have
      // committed after our read, so `product.stock` can be stale.
      const after = updated.stock;
      const before = after - delta;
      // Only simulated sales are known to be sales; a webhook or poll could also be a manual edit.
      const verb = source === "sale" ? `Sold ${-delta}` : delta < 0 ? `Stock −${-delta}` : `Stock +${delta}`;
      const how = source === "sale" ? "" : source === "poll" ? " (found by reconcile)" : source === "conflict" ? " (concurrent change)" : " (webhook)";
      await logActivity({
        level: "info",
        kind: source === "sale" ? "sale" : "webhook",
        message: `${verb} on ${this.name(channel)}${how} · ${product.title} · stock ${before} → ${after}`,
        sku,
        channel,
      });
      if (after < 0) {
        await logActivity({ level: "warning", kind: "conflict", message: `Oversold ${product.title} by ${-after}: both channels sold the last units`, sku });
      }

      // Every other channel now needs the new quantity.
      for (const other of this.others(channel)) {
        await Product.updateOne({ _id: product._id, "listings.channel": other }, { $set: { "listings.$.status": "pending" } });
        await this.queue.add("push", { channel: other, sku }, { jobId: `push-${other}-${sku}` });
      }
      notifyProductsChanged(sku);
      return;
    }
    throw new Error(`Too much contention updating ${sku}`); // the queue retries it
  }

  /** Makes one channel's quantity equal the canonical stock. Loops until it converges. */
  async push({ channel, sku }: JobMap["push"], attempt = 1): Promise<void> {
    const adapter = this.channels[channel];
    for (let round = 0; round < 5; round++) {
      const product = await Product.findOne({ sku }).lean<ProductDoc>();
      const listing = product?.listings.find((l) => l.channel === channel);
      if (!product || !listing) return;

      const target = Math.max(0, product.stock); // never list negative stock
      if (listing.knownQty === target) {
        if (listing.status !== "synced") await this.setStatus(product, channel, "synced", null);
        return;
      }

      const started = Date.now();
      try {
        await adapter.setQuantity(sku, listing.ref, target, listing.knownQty);
      } catch (err) {
        if (err instanceof StaleQuantityError) {
          // Someone bought it on this channel since we last looked: count that sale first.
          await logActivity({
            level: "warning",
            kind: "conflict",
            message: `${adapter.name} changed underneath us for ${product.title} (expected ${listing.knownQty}, found ${err.actualQty}). Applying it, then retrying`,
            sku,
            channel,
          });
          await this.applyChange({ channel, sku, qty: err.actualQty, source: "conflict" });
          continue;
        }
        const msg = (err as Error).message;
        await this.setStatus(product, channel, attempt >= MAX_ATTEMPTS ? "error" : "pending", msg);
        await logActivity({
          level: "warning",
          kind: "retry",
          message:
            err instanceof RateLimitedError
              ? `${msg}. Pushing ${product.title} again in ${(err.retryAfterMs / 1000).toFixed(1)}s`
              : `Push to ${adapter.name} failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${msg}`,
          sku,
          channel,
        });
        throw err; // the queue reschedules (rate limit) or retries with backoff
      }

      const res = await Product.updateOne(
        { _id: product._id, listings: { $elemMatch: { channel, knownQty: listing.knownQty } } },
        { $set: { "listings.$.knownQty": target, "listings.$.status": "synced", "listings.$.lastError": null, "listings.$.lastSyncedAt": new Date() } },
      );
      await logActivity({
        level: "success",
        kind: "push",
        message: `Updated ${adapter.name}: ${product.title} → ${target}`,
        sku,
        channel,
        durationMs: Date.now() - started,
      });
      notifyProductsChanged(sku);
      if (res.modifiedCount === 0) continue; // a change for this listing arrived meanwhile: re-check

      // Did the stock move while we were writing? Then go around again.
      const fresh = await Product.findOne({ sku }, { stock: 1 }).lean<ProductDoc>();
      if (fresh && Math.max(0, fresh.stock) === target) return;
    }
  }

  /** Polls every channel and repairs drift. Catches webhooks that never arrived. */
  async reconcile() {
    const products = await Product.find().lean<ProductDoc[]>();
    let checked = 0;
    let drift = 0;
    let repushed = 0;
    for (const id of Object.keys(this.channels) as ChannelId[]) {
      const listings = products.flatMap((p) => p.listings.filter((l) => l.channel === id).map((l) => ({ sku: p.sku, ref: l.ref })));
      if (!listings.length) continue;
      const actual = await this.channels[id].getQuantities(listings);
      for (const p of products) {
        const listing = p.listings.find((l) => l.channel === id);
        const qty = actual.get(p.sku);
        if (!listing || qty === undefined) continue;
        checked++;
        if (qty !== listing.knownQty) {
          drift++;
          await this.applyChange({ channel: id, sku: p.sku, qty, source: "poll" });
        } else if (qty !== Math.max(0, p.stock)) {
          // The channel never got the latest stock (e.g. a push that ran out of retries).
          repushed++;
          await this.queue.add("push", { channel: id, sku: p.sku }, { jobId: `push-${id}-${p.sku}` });
        }
      }
    }
    const fixes = [drift && `fixed ${drift} drifted`, repushed && `re-pushing ${repushed} out of date`].filter(Boolean).join(" · ");
    await logActivity({
      level: drift || repushed ? "warning" : "info",
      kind: "reconcile",
      message: `Reconciled ${checked} listings · ${fixes || "all in sync"}`,
    });
  }

  /** Imports the primary channel's catalog and links each SKU on the other channels. */
  async importCatalog() {
    const primary = this.channels[PRIMARY];
    const items = await primary.listItems();
    let created = 0;
    for (const item of items) {
      const exists = await Product.exists({ sku: item.sku });
      if (!exists) {
        await Product.create({
          sku: item.sku,
          title: item.title,
          image: item.image,
          stock: item.qty,
          listings: [{ channel: PRIMARY, ref: item.ref, knownQty: item.qty, status: "synced", lastSyncedAt: new Date() }],
        });
        created++;
      } else {
        await Product.updateOne({ sku: item.sku }, { $set: { title: item.title, image: item.image } });
      }
    }

    let linked = 0;
    let listed = 0;
    for (const id of this.others(PRIMARY)) {
      const adapter = this.channels[id];
      const bySku = new Map((await adapter.listItems()).map((i) => [i.sku, i]));
      for (const p of await Product.find({ "listings.channel": { $ne: id } }).lean<ProductDoc[]>()) {
        let match = bySku.get(p.sku);
        if (!match && adapter.createListing) {
          match = await adapter.createListing({ sku: p.sku, title: p.title, image: p.image ?? null, qty: Math.max(0, p.stock) });
          listed++;
        }
        if (!match) continue;
        await Product.updateOne({ _id: p._id }, { $push: { listings: { channel: id, ref: match.ref, knownQty: match.qty, status: "pending" } } });
        await this.queue.add("push", { channel: id, sku: p.sku }, { jobId: `push-${id}-${p.sku}` });
        linked++;
      }
    }
    await logActivity({
      level: "success",
      kind: "import",
      message: `Imported ${items.length} products from ${primary.name} (${created} new) · linked ${linked} listings on other channels${listed ? ` (${listed} created)` : ""}`,
    });
    notifyProductsChanged();
  }

  /** Called when a job has used all its retries. */
  async onFinalFailure(name: string, data: unknown, error: Error) {
    if (name !== "push") {
      await logActivity({ level: "error", kind: "system", message: `${name} job failed: ${error.message}` });
      return;
    }
    const { channel, sku } = data as JobMap["push"];
    const product = await Product.findOne({ sku }).lean<ProductDoc>();
    if (product) await this.setStatus(product, channel, "error", error.message);
    await logActivity({
      level: "error",
      kind: "push",
      message: `Gave up updating ${this.name(channel)} for ${product?.title ?? sku} after ${MAX_ATTEMPTS} attempts: ${error.message}. Reconcile will try again`,
      sku,
      channel,
    });
  }

  private async setStatus(product: ProductDoc, channel: ChannelId, status: "synced" | "pending" | "error", lastError: string | null) {
    await Product.updateOne({ _id: product._id, "listings.channel": channel }, { $set: { "listings.$.status": status, "listings.$.lastError": lastError } });
    notifyProductsChanged(product.sku);
  }
}
