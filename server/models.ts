import mongoose, { Schema, type InferSchemaType } from "mongoose";

const listingSchema = new Schema(
  {
    channel: { type: String, enum: ["shopify", "etsy"], required: true },
    ref: { type: Schema.Types.Mixed, required: true }, // adapter-specific ids (inventory item, listing, ...)
    knownQty: { type: Number, required: true }, // last quantity we saw on, or wrote to, the channel
    status: { type: String, enum: ["synced", "pending", "error"], default: "pending" },
    lastError: { type: String, default: null },
    lastSyncedAt: { type: Date, default: null },
  },
  { _id: false },
);

const productSchema = new Schema(
  {
    sku: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    image: { type: String, default: null },
    stock: { type: Number, required: true }, // the source of truth, across all channels
    listings: { type: [listingSchema], default: [] },
  },
  { timestamps: true },
);

export type Listing = InferSchemaType<typeof listingSchema>;
export type ProductDoc = InferSchemaType<typeof productSchema> & { _id: mongoose.Types.ObjectId };
export const Product = mongoose.model("Product", productSchema);

const activitySchema = new Schema({
  at: { type: Date, default: () => new Date(), index: true, expires: 60 * 60 * 24 * 7 },
  level: { type: String, required: true },
  kind: { type: String, required: true },
  message: { type: String, required: true },
  sku: String,
  channel: String,
  durationMs: Number,
});
export const Activity = mongoose.model("Activity", activitySchema);

/** Webhook delivery ids we've already processed (Shopify can deliver the same webhook twice). */
const processedWebhookSchema = new Schema({
  _id: { type: String, required: true },
  at: { type: Date, default: () => new Date(), expires: 60 * 60 * 24 * 3 },
});
export const ProcessedWebhook = mongoose.model("ProcessedWebhook", processedWebhookSchema);

/** Listings for the built-in simulated marketplaces. */
const simListingSchema = new Schema({
  channel: { type: String, required: true },
  sku: { type: String, required: true },
  title: String,
  image: String,
  qty: { type: Number, required: true },
});
simListingSchema.index({ channel: 1, sku: 1 }, { unique: true });
export const SimListing = mongoose.model("SimListing", simListingSchema);

/** Small key-value store for runtime settings (e.g. chaos level). */
const settingSchema = new Schema({ _id: String, value: Schema.Types.Mixed });
export const Setting = mongoose.model("Setting", settingSchema);
