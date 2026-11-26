import { useCallback, useEffect, useRef, useState } from "react";
import type { ActivityDTO, OverviewDTO, ProductDTO } from "../shared/types";

const TOKEN_KEY = "stocksync-admin-token";
export const getToken = () => localStorage.getItem(TOKEN_KEY) ?? "";
export const setToken = (t: string) => localStorage.setItem(TOKEN_KEY, t);

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (json as { error?: string }).error ?? `Request failed (${res.status})`);
  return json as T;
}

/** Loads dashboard data and keeps it live through Server-Sent Events. */
export function useLiveData() {
  const [overview, setOverview] = useState<OverviewDTO | null>(null);
  const [products, setProducts] = useState<ProductDTO[]>([]);
  const [activity, setActivity] = useState<ActivityDTO[]>([]);
  const [connected, setConnected] = useState(false);
  const timers = useRef<Record<string, number>>({});

  const refresh = useCallback((what: "overview" | "products", delay = 150) => {
    window.clearTimeout(timers.current[what]);
    timers.current[what] = window.setTimeout(() => {
      if (what === "overview") void api<OverviewDTO>("/overview").then(setOverview).catch(() => {});
      else void api<ProductDTO[]>("/products").then(setProducts).catch(() => {});
    }, delay);
  }, []);

  useEffect(() => {
    refresh("overview", 0);
    refresh("products", 0);
    void api<ActivityDTO[]>("/activity").then(setActivity).catch(() => {});

    const es = new EventSource("/api/stream");
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener("activity", (e) => {
      const item = JSON.parse((e as MessageEvent).data) as ActivityDTO;
      setActivity((prev) => [item, ...prev.filter((a) => a.id !== item.id)].slice(0, 80));
      refresh("overview", 400);
    });
    es.addEventListener("products", () => refresh("products"));
    const poll = window.setInterval(() => refresh("overview", 0), 5000); // queue counters
    return () => {
      es.close();
      window.clearInterval(poll);
    };
  }, [refresh]);

  return { overview, products, activity, connected, refresh };
}
