import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { RateLimitedError } from "../queue";
import { RateLimiter, StaleQuantityError, type ChannelAdapter, type ChannelItem, type ListingRef } from "./types";

const API_VERSION = "2026-10";

type GqlResponse<T> = {
  data?: T;
  errors?: { message: string; extensions?: { code?: string } }[];
  extensions?: { cost?: { requestedQueryCost: number; throttleStatus: { currentlyAvailable: number; restoreRate: number } } };
};

type Level = { location: { id: string }; quantities: { name: string; quantity: number }[] };

/**
 * Shopify Admin GraphQL adapter for a Dev Dashboard app.
 * Auth uses the client credentials grant: tokens last 24 hours and are renewed automatically.
 */
export class ShopifyChannel implements ChannelAdapter {
  readonly id = "shopify" as const;
  readonly name = "Shopify";
  readonly mode = "live" as const;
  private token: { value: string; expiresAt: number } | null = null;
  private limiter = new RateLimiter(4, 8);

  constructor(private readonly shop: string, private readonly clientId: string, private readonly clientSecret: string) {}

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    const res = await fetch(`https://${this.shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.clientId, client_secret: this.clientSecret }),
    });
    if (!res.ok) throw new Error(`Shopify token request failed: ${res.status} ${await res.text()}`);
    const json = (await res.json()) as { access_token: string; expires_in: number };
    // Renew 5 minutes before the token expires.
    this.token = { value: json.access_token, expiresAt: Date.now() + (json.expires_in - 300) * 1000 };
    return this.token.value;
  }

  private async gql<T>(query: string, variables: Record<string, unknown> = {}, retried = false): Promise<T> {
    await this.limiter.take();
    const res = await fetch(`https://${this.shop}/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await this.accessToken() },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401 && !retried) {
      this.token = null; // token revoked or expired early: get a new one once
      return this.gql(query, variables, true);
    }
    if (res.status === 429) {
      throw new RateLimitedError(Number(res.headers.get("Retry-After") ?? 2) * 1000, "Shopify: 429 Too Many Requests");
    }
    if (!res.ok) throw new Error(`Shopify API ${res.status}: ${await res.text()}`);

    const json = (await res.json()) as GqlResponse<T>;
    if (json.errors?.some((e) => e.extensions?.code === "THROTTLED")) {
      // Wait until enough query cost has been restored for this request.
      const t = json.extensions?.cost;
      const waitMs = t ? Math.ceil(((t.requestedQueryCost - t.throttleStatus.currentlyAvailable) / t.throttleStatus.restoreRate) * 1000) : 2000;
      throw new RateLimitedError(Math.max(waitMs, 500), "Shopify: query cost throttled");
    }
    if (json.errors?.length) throw new Error(`Shopify GraphQL: ${json.errors.map((e) => e.message).join("; ")}`);
    return json.data as T;
  }

  async status() {
    try {
      const data = await this.gql<{ shop: { name: string } }>("{ shop { name } }");
      return { connected: true, detail: data.shop.name };
    } catch (err) {
      return { connected: false, detail: (err as Error).message.slice(0, 120) };
    }
  }

  async listItems(): Promise<ChannelItem[]> {
    const items: ChannelItem[] = [];
    let after: string | null = null;
    do {
      const data: {
        productVariants: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: {
            sku: string | null;
            displayName: string;
            image: { url: string } | null;
            product: { featuredMedia: { preview: { image: { url: string } | null } | null } | null };
            inventoryItem: { id: string; tracked: boolean; inventoryLevels: { nodes: Level[] } };
          }[];
        };
      } = await this.gql(
        `query Variants($after: String) {
          productVariants(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              sku displayName image { url }
              product { featuredMedia { preview { image { url } } } }
              inventoryItem { id tracked inventoryLevels(first: 1) { nodes { location { id } quantities(names: ["available"]) { name quantity } } } }
            }
          }
        }`,
        { after },
      );
      for (const v of data.productVariants.nodes) {
        const level = v.inventoryItem.inventoryLevels.nodes[0];
        if (!v.sku || !v.inventoryItem.tracked || !level) continue; // only tracked, SKU-bearing variants
        items.push({
          sku: v.sku,
          title: v.displayName.replace(/ - Default Title$/, ""),
          image: v.image?.url ?? v.product.featuredMedia?.preview?.image?.url ?? null,
          qty: level.quantities.find((q) => q.name === "available")?.quantity ?? 0,
          ref: { inventoryItemId: v.inventoryItem.id, locationId: level.location.id },
        });
      }
      after = data.productVariants.pageInfo.hasNextPage ? data.productVariants.pageInfo.endCursor : null;
    } while (after);
    return items;
  }

  async getQuantities(listings: { sku: string; ref: ListingRef }[]) {
    const result = new Map<string, number>();
    for (let i = 0; i < listings.length; i += 100) {
      const batch = listings.slice(i, i + 100);
      const data = await this.gql<{ nodes: ({ id: string; inventoryLevels: { nodes: Level[] } } | null)[] }>(
        `query Levels($ids: [ID!]!) {
          nodes(ids: $ids) { ... on InventoryItem { id inventoryLevels(first: 10) { nodes { location { id } quantities(names: ["available"]) { name quantity } } } } }
        }`,
        { ids: batch.map((l) => l.ref.inventoryItemId) },
      );
      for (const l of batch) {
        const node = data.nodes.find((n) => n?.id === l.ref.inventoryItemId);
        const level = node?.inventoryLevels.nodes.find((lv) => lv.location.id === l.ref.locationId);
        const qty = level?.quantities.find((q) => q.name === "available")?.quantity;
        if (qty !== undefined) result.set(l.sku, qty);
      }
    }
    return result;
  }

  async setQuantity(sku: string, ref: ListingRef, qty: number, expectedQty: number) {
    const data = await this.gql<{
      inventorySetQuantities: { userErrors: { code: string | null; message: string }[] };
    }>(
      `mutation Set($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
        inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
          userErrors { code field message }
        }
      }`,
      {
        idempotencyKey: randomUUID(),
        input: {
          name: "available",
          reason: "correction",
          referenceDocumentUri: `gid://stocksync/Sync/${encodeURIComponent(sku)}`,
          // changeFromQuantity = compare-and-swap: fails if a sale happened since we last looked.
          quantities: [{ inventoryItemId: ref.inventoryItemId, locationId: ref.locationId, quantity: qty, changeFromQuantity: expectedQty }],
        },
      },
    );
    const errors = data.inventorySetQuantities.userErrors;
    if (errors.some((e) => e.code === "CHANGE_FROM_QUANTITY_STALE")) {
      const actual = (await this.getQuantities([{ sku, ref }])).get(sku);
      if (actual === undefined) throw new Error(`Shopify: could not read current quantity for ${sku}`);
      throw new StaleQuantityError(actual);
    }
    if (errors.length) throw new Error(`Shopify: ${errors.map((e) => e.message).join("; ")}`);
  }

  /** Subscribes to inventory changes, so sales on Shopify reach us within seconds. */
  async registerWebhook(callbackUrl: string) {
    const existing = await this.gql<{ webhookSubscriptions: { nodes: { id: string; uri: string }[] } }>(
      `{ webhookSubscriptions(first: 50, topics: [INVENTORY_LEVELS_UPDATE]) { nodes { id uri } } }`,
    );
    if (existing.webhookSubscriptions.nodes.some((w) => w.uri === callbackUrl)) return "already registered";
    const data = await this.gql<{ webhookSubscriptionCreate: { userErrors: { message: string }[] } }>(
      `mutation Create($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
        webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) { userErrors { field message } }
      }`,
      { topic: "INVENTORY_LEVELS_UPDATE", webhookSubscription: { uri: callbackUrl } },
    );
    const errors = data.webhookSubscriptionCreate.userErrors;
    if (errors.length) throw new Error(errors.map((e) => e.message).join("; "));
    return "registered";
  }

  /** Shopify signs each webhook: base64 HMAC-SHA256 of the raw body, keyed with the app's client secret. */
  verifyWebhook(rawBody: Buffer, hmacHeader: string | undefined): boolean {
    if (!hmacHeader) return false;
    const expected = createHmac("sha256", this.clientSecret).update(rawBody).digest();
    const given = Buffer.from(hmacHeader, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
}
