import type { ChannelId } from "../../shared/types";

/** Adapter-specific identifiers for one SKU on one channel (e.g. Shopify inventory item + location). */
export type ListingRef = Record<string, string | number>;

export type ChannelItem = { sku: string; title: string; image: string | null; qty: number; ref: ListingRef };

/**
 * The channel's quantity changed since we last saw it (someone sold one in between).
 * Carries the actual quantity so the engine can apply that sale first, then retry.
 */
export class StaleQuantityError extends Error {
  constructor(public readonly actualQty: number) {
    super(`Quantity changed on the channel (now ${actualQty})`);
  }
}

export interface ChannelAdapter {
  readonly id: ChannelId;
  readonly name: string;
  readonly mode: "live" | "simulator";
  status(): Promise<{ connected: boolean; detail: string }>;
  /** Every SKU-bearing item on the channel, with its current quantity. */
  listItems(): Promise<ChannelItem[]>;
  /** Current quantities for known listings, keyed by SKU. */
  getQuantities(listings: { sku: string; ref: ListingRef }[]): Promise<Map<string, number>>;
  /**
   * Sets the quantity, but only if the channel still has `expectedQty` (compare-and-swap).
   * Throws StaleQuantityError if it changed, RateLimitedError on 429.
   */
  setQuantity(sku: string, ref: ListingRef, qty: number, expectedQty: number): Promise<void>;
  /** Creates a listing for a product the channel doesn't have yet (simulators only). */
  createListing?(item: { sku: string; title: string; image: string | null; qty: number }): Promise<ChannelItem>;
}

/** Simple token bucket so we stay under each API's request rate. */
export class RateLimiter {
  private tokens: number;
  private last = Date.now();
  constructor(private readonly perSecond: number, private readonly burst = perSecond) {
    this.tokens = burst;
  }
  async take() {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.perSecond);
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await new Promise((r) => setTimeout(r, ((1 - this.tokens) / this.perSecond) * 1000));
    }
  }
}
