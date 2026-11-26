import { EventEmitter } from "node:events";
import type { ActivityDTO, ActivityLevel, ChannelId } from "../shared/types";
import { Activity } from "./models";

/** In-process event bus feeding the dashboard's live (SSE) stream. */
export const bus = new EventEmitter();
bus.setMaxListeners(1000);

export type ActivityInput = {
  level: ActivityLevel;
  kind: ActivityDTO["kind"];
  message: string;
  sku?: string;
  channel?: ChannelId;
  durationMs?: number;
};

export async function logActivity(input: ActivityInput) {
  const doc = await Activity.create(input);
  const dto: ActivityDTO = { id: doc._id.toString(), at: doc.at.toISOString(), ...input };
  bus.emit("activity", dto);
  if (input.level === "error") console.error(`[${input.kind}] ${input.message}`);
}

/** Tells dashboards that product data changed, so they refetch. */
export function notifyProductsChanged(sku?: string) {
  bus.emit("products", { sku });
}
