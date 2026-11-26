import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

// Minimal .env loader (no extra dependency). Real environment variables win.
for (const file of [".env.local", ".env"]) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2]!.replace(/^["']|["']$/g, "");
  }
}

const optional = z.string().trim().min(1).optional().catch(undefined);

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(4000),
  PUBLIC_URL: optional, // e.g. https://stocksync.onrender.com, used to register Shopify webhooks

  MONGODB_URI: optional, // empty in development: in-memory MongoDB
  REDIS_URL: optional, // empty: in-process queue instead of BullMQ

  ADMIN_TOKEN: optional, // when set, write endpoints require "Authorization: Bearer <token>"
  RECONCILE_EVERY_SECONDS: z.coerce.number().min(10).default(120),

  // your-store.myshopify.com (a pasted "https://…/" URL is accepted too)
  SHOPIFY_STORE_DOMAIN: optional.transform((v) => v?.replace(/^https?:\/\//, "").replace(/\/.*$/, "")),
  SHOPIFY_CLIENT_ID: optional,
  SHOPIFY_CLIENT_SECRET: optional,

  ETSY_API_KEY: optional, // keystring
  ETSY_SHARED_SECRET: optional,
  ETSY_REFRESH_TOKEN: optional,
  ETSY_SHOP_ID: optional,
});

export const config = schema.parse(process.env);

export const shopifyLive = Boolean(config.SHOPIFY_STORE_DOMAIN && config.SHOPIFY_CLIENT_ID && config.SHOPIFY_CLIENT_SECRET);
export const etsyLive = Boolean(config.ETSY_API_KEY && config.ETSY_SHARED_SECRET && config.ETSY_REFRESH_TOKEN && config.ETSY_SHOP_ID);
