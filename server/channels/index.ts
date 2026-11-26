import type { ChannelId } from "../../shared/types";
import { config, etsyLive, shopifyLive } from "../config";
import { EtsyChannel } from "./etsy";
import { ShopifyChannel } from "./shopify";
import { SimulatorChannel } from "./simulator";
import type { ChannelAdapter } from "./types";

export type Channels = Record<ChannelId, ChannelAdapter>;

/** The channel whose catalog we import (products are created from it). */
export const PRIMARY: ChannelId = "shopify";

/** Real APIs when credentials are configured, simulators otherwise. */
export function createChannels(): Channels {
  return {
    shopify: shopifyLive
      ? new ShopifyChannel(config.SHOPIFY_STORE_DOMAIN!, config.SHOPIFY_CLIENT_ID!, config.SHOPIFY_CLIENT_SECRET!)
      : new SimulatorChannel("shopify", "Shopify", { seed: true }),
    etsy: etsyLive
      ? new EtsyChannel(config.ETSY_API_KEY!, config.ETSY_SHARED_SECRET!, config.ETSY_REFRESH_TOKEN!, config.ETSY_SHOP_ID!)
      : new SimulatorChannel("etsy", "Etsy", { latencyMs: [120, 400] }),
  };
}
