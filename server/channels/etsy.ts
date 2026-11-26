import { Setting } from "../models";
import { RateLimitedError } from "../queue";
import { RateLimiter, StaleQuantityError, type ChannelAdapter, type ChannelItem, type ListingRef } from "./types";

const API = "https://api.etsy.com/v3/application";

type Offering = { offering_id: number; quantity: number; is_enabled: boolean; price: { amount: number; divisor: number } };
type InventoryProduct = { product_id: number; sku: string; offerings: Offering[]; property_values: unknown[] };
type Inventory = {
  products: InventoryProduct[];
  price_on_property: number[];
  quantity_on_property: number[];
  sku_on_property: number[];
};

/**
 * Etsy Open API v3 adapter (OAuth 2.0 with a long-lived refresh token).
 * Not yet exercised against a live shop: enable it by setting the ETSY_* variables.
 */
export class EtsyChannel implements ChannelAdapter {
  readonly id = "etsy" as const;
  readonly name = "Etsy";
  readonly mode = "live" as const;
  private token: { value: string; expiresAt: number } | null = null;
  private limiter = new RateLimiter(8); // Etsy allows 10 requests/second

  constructor(
    private readonly keystring: string,
    private readonly sharedSecret: string,
    private readonly initialRefreshToken: string,
    private readonly shopId: string,
  ) {}

  private async accessToken() {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    // Etsy rotates the refresh token on every use, so keep the newest one in the database.
    const stored = (await Setting.findById("etsy_refresh_token").lean())?.value as string | undefined;
    const res = await fetch("https://api.etsy.com/v3/public/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: this.keystring, refresh_token: stored ?? this.initialRefreshToken }),
    });
    if (!res.ok) throw new Error(`Etsy token refresh failed: ${res.status} ${await res.text()}`);
    const json = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
    await Setting.updateOne({ _id: "etsy_refresh_token" }, { value: json.refresh_token }, { upsert: true });
    this.token = { value: json.access_token, expiresAt: Date.now() + (json.expires_in - 120) * 1000 };
    return this.token.value;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    await this.limiter.take();
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        "x-api-key": `${this.keystring}:${this.sharedSecret}`,
        Authorization: `Bearer ${await this.accessToken()}`,
        "Content-Type": "application/json",
        ...init.headers,
      },
    });
    if (res.status === 429) throw new RateLimitedError(Number(res.headers.get("retry-after") ?? 2) * 1000, "Etsy: 429 Too Many Requests");
    if (!res.ok) throw new Error(`Etsy API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as T;
  }

  async status() {
    try {
      const shop = await this.request<{ shop_name: string }>(`/shops/${this.shopId}`);
      return { connected: true, detail: shop.shop_name };
    } catch (err) {
      return { connected: false, detail: (err as Error).message.slice(0, 120) };
    }
  }

  private inventory(listingId: string | number) {
    return this.request<Inventory>(`/listings/${listingId}/inventory`);
  }

  async listItems(): Promise<ChannelItem[]> {
    const items: ChannelItem[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = await this.request<{ count: number; results: { listing_id: number; title: string }[] }>(
        `/shops/${this.shopId}/listings/active?limit=100&offset=${offset}`,
      );
      for (const listing of page.results) {
        const inv = await this.inventory(listing.listing_id);
        for (const p of inv.products) {
          if (!p.sku) continue;
          items.push({ sku: p.sku, title: listing.title, image: null, qty: p.offerings[0]?.quantity ?? 0, ref: { listingId: listing.listing_id } });
        }
      }
      if (offset + 100 >= page.count) break;
    }
    return items;
  }

  async getQuantities(listings: { sku: string; ref: ListingRef }[]) {
    const result = new Map<string, number>();
    const byListing = Map.groupBy(listings, (l) => String(l.ref.listingId));
    for (const [listingId, group] of byListing) {
      const inv = await this.inventory(listingId);
      for (const l of group) {
        const qty = inv.products.find((p) => p.sku === l.sku)?.offerings[0]?.quantity;
        if (qty !== undefined) result.set(l.sku, qty);
      }
    }
    return result;
  }

  async setQuantity(sku: string, ref: ListingRef, qty: number, expectedQty: number) {
    // Etsy has no compare-and-swap, so read, check, then write the whole inventory back.
    const inv = await this.inventory(ref.listingId!);
    const product = inv.products.find((p) => p.sku === sku);
    if (!product) throw new Error(`Etsy: SKU ${sku} not found on listing ${ref.listingId}`);
    const current = product.offerings[0]?.quantity ?? 0;
    if (current !== expectedQty) throw new StaleQuantityError(current);

    const products = inv.products.map((p) => ({
      sku: p.sku,
      property_values: p.property_values,
      offerings: p.offerings.map((o) => ({
        price: o.price.amount / o.price.divisor,
        quantity: p.sku === sku ? qty : o.quantity,
        is_enabled: o.is_enabled,
      })),
    }));
    await this.request(`/listings/${ref.listingId}/inventory`, {
      method: "PUT",
      body: JSON.stringify({
        products,
        price_on_property: inv.price_on_property,
        quantity_on_property: inv.quantity_on_property,
        sku_on_property: inv.sku_on_property,
      }),
    });
  }
}
