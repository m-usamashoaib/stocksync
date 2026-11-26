/** Types shared by the API server and the React dashboard. */

export type ChannelId = "shopify" | "etsy";
export type ListingStatus = "synced" | "pending" | "error";

export type ListingDTO = {
  channel: ChannelId;
  quantity: number;
  status: ListingStatus;
  lastError: string | null;
  lastSyncedAt: string | null;
};

export type ProductDTO = {
  sku: string;
  title: string;
  image: string | null;
  stock: number;
  listings: ListingDTO[];
  updatedAt: string;
};

export type ActivityLevel = "info" | "success" | "warning" | "error";

export type ActivityDTO = {
  id: string;
  at: string;
  level: ActivityLevel;
  kind: "sale" | "push" | "retry" | "conflict" | "import" | "reconcile" | "webhook" | "system";
  message: string;
  sku?: string;
  channel?: ChannelId;
  durationMs?: number;
};

export type ChannelInfoDTO = {
  id: ChannelId;
  name: string;
  mode: "live" | "simulator";
  connected: boolean;
  detail: string;
};

export type OverviewDTO = {
  channels: ChannelInfoDTO[];
  queue: { driver: "bullmq" | "memory"; waiting: number; active: number; delayed: number; failed: number };
  stats24h: { pushes: number; failures: number; retries: number; conflicts: number; avgPushMs: number | null };
  products: number;
  inSync: number;
  chaos: number;
  writeProtected: boolean;
};
