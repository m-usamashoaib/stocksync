import type { ChannelId } from "../../shared/types";
import { Setting, SimListing } from "../models";
import { RateLimitedError } from "../queue";
import { RateLimiter, StaleQuantityError, type ChannelAdapter, type ChannelItem, type ListingRef } from "./types";

/** Share of simulated API calls that fail (0 to 0.5), to demonstrate retries and backoff. */
let chaos = 0;
export async function loadChaos() {
  chaos = Number((await Setting.findById("chaos").lean())?.value ?? 0);
  return chaos;
}
export async function setChaos(value: number) {
  chaos = Math.max(0, Math.min(0.5, value));
  await Setting.updateOne({ _id: "chaos" }, { value: chaos }, { upsert: true });
  return chaos;
}
export const getChaos = () => chaos;

const SEED = [
  { sku: "MUG-CER-01", title: "Hand-thrown Ceramic Mug", image: "☕", qty: 24 },
  { sku: "CNDL-SOY-LAV", title: "Lavender Soy Candle", image: "🕯️", qty: 40 },
  { sku: "TOTE-CNV-NAT", title: "Natural Canvas Tote Bag", image: "👜", qty: 15 },
  { sku: "PRNT-A3-MTN", title: "Mountain Art Print (A3)", image: "🏔️", qty: 8 },
  { sku: "SOAP-OAT-HNY", title: "Oat & Honey Soap Bar", image: "🧼", qty: 60 },
  { sku: "BRAC-LTH-BRN", title: "Braided Leather Bracelet", image: "📿", qty: 12 },
  { sku: "PLNT-MACR-01", title: "Macramé Plant Hanger", image: "🪴", qty: 5 },
  { sku: "NOTE-A5-LIN", title: "Linen A5 Notebook", image: "📓", qty: 30 },
];

/**
 * A marketplace simulator with the same contract as a real API: latency, compare-and-swap
 * writes, a request rate limit, and optional chaos (429s and 503s).
 */
export class SimulatorChannel implements ChannelAdapter {
  readonly mode = "simulator" as const;
  private limiter = new RateLimiter(20);

  constructor(
    readonly id: ChannelId,
    readonly name: string,
    private readonly opts: { seed?: boolean; latencyMs?: [number, number] } = {},
  ) {}

  /** Fills the primary simulator with a sample catalog on first run. */
  async ensureSeeded() {
    if (!this.opts.seed || (await SimListing.exists({ channel: this.id }))) return;
    await SimListing.insertMany(SEED.map((s) => ({ ...s, channel: this.id })));
  }

  private async call() {
    await this.limiter.take();
    const [min, max] = this.opts.latencyMs ?? [60, 220];
    await new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));
    if (Math.random() < chaos) {
      if (Math.random() < 0.5) throw new RateLimitedError(1500, `${this.name} API: 429 Too Many Requests`);
      throw new Error(`${this.name} API: 503 Service Unavailable`);
    }
  }

  async status() {
    return { connected: true, detail: `Simulator${chaos ? ` · ${Math.round(chaos * 100)}% chaos` : ""}` };
  }

  async listItems(): Promise<ChannelItem[]> {
    const rows = await SimListing.find({ channel: this.id }).lean();
    return rows.map((r) => ({ sku: r.sku, title: r.title ?? r.sku, image: r.image ?? null, qty: r.qty, ref: { sku: r.sku } }));
  }

  async getQuantities(listings: { sku: string }[]) {
    const rows = await SimListing.find({ channel: this.id, sku: { $in: listings.map((l) => l.sku) } }).lean();
    return new Map(rows.map((r) => [r.sku, r.qty]));
  }

  async setQuantity(sku: string, _ref: ListingRef, qty: number, expectedQty: number) {
    await this.call();
    const updated = await SimListing.findOneAndUpdate({ channel: this.id, sku, qty: expectedQty }, { qty });
    if (!updated) {
      const current = await SimListing.findOne({ channel: this.id, sku }).lean();
      if (!current) throw new Error(`${this.name}: listing ${sku} not found`);
      throw new StaleQuantityError(current.qty);
    }
  }

  async createListing(item: { sku: string; title: string; image: string | null; qty: number }): Promise<ChannelItem> {
    await SimListing.updateOne(
      { channel: this.id, sku: item.sku },
      { $setOnInsert: { title: item.title, image: item.image, qty: item.qty } },
      { upsert: true },
    );
    const row = (await SimListing.findOne({ channel: this.id, sku: item.sku }).lean())!;
    return { sku: row.sku, title: row.title ?? row.sku, image: row.image ?? null, qty: row.qty, ref: { sku: row.sku } };
  }

  /** A customer buys `n` units on this marketplace. Returns the new quantity, or null if out of stock. */
  async simulateSale(sku: string, n = 1): Promise<number | null> {
    const row = await SimListing.findOneAndUpdate(
      { channel: this.id, sku, qty: { $gte: n } },
      { $inc: { qty: -n } },
      { returnDocument: "after" },
    ).lean();
    return row ? row.qty : null;
  }
}
