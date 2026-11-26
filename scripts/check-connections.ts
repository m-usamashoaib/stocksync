/**
 * Checks each external connection on its own: npx tsx scripts/check-connections.ts
 * Read-only: it never changes anything in your store.
 */
import { Redis } from "ioredis";
import { ShopifyChannel } from "../server/channels/shopify";
import { config, shopifyLive } from "../server/config";

if (shopifyLive) {
  const shopify = new ShopifyChannel(config.SHOPIFY_STORE_DOMAIN!, config.SHOPIFY_CLIENT_ID!, config.SHOPIFY_CLIENT_SECRET!);
  console.log("Shopify domain:", config.SHOPIFY_STORE_DOMAIN);
  const status = await shopify.status();
  console.log("Shopify status:", status);
  if (status.connected) {
    const items = await shopify.listItems();
    console.log(`Shopify syncable variants (tracked + SKU): ${items.length}`);
    for (const i of items.slice(0, 10)) console.log(`  ${i.sku.padEnd(16)} qty ${String(i.qty).padStart(4)}  ${i.title}`);
    if (!items.length) {
      console.log("  Hint: in Shopify admin > Products, give each variant a SKU and tick 'Track quantity'.");
    }
  }
} else {
  console.log("Shopify: not configured");
}

if (config.REDIS_URL) {
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 2, connectTimeout: 10_000 });
  try {
    console.log("Redis ping:", await redis.ping());
  } catch (err) {
    console.log("Redis error:", (err as Error).message);
  } finally {
    redis.disconnect();
  }
}
