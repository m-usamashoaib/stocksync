import { useEffect, useState, type ReactNode } from "react";
import type { ActivityDTO, ChannelId, ListingDTO, OverviewDTO, ProductDTO } from "../shared/types";
import { ApiError, api, getToken, setToken, useLiveData } from "./api";

const CHANNELS: { id: ChannelId; label: string; color: string }[] = [
  { id: "shopify", label: "Shopify", color: "#95bf47" },
  { id: "etsy", label: "Etsy", color: "#f1641e" },
];

export function App() {
  const { overview, products, activity, connected } = useLiveData();
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(t);
  }, [toast]);

  async function run(fn: () => Promise<unknown>, ok?: string) {
    try {
      await fn();
      if (ok) setToast({ text: ok });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        const token = window.prompt("This demo is write-protected. Enter the admin token:");
        if (token) {
          setToken(token);
          return run(fn, ok);
        }
      }
      setToast({ text: (err as Error).message, error: true });
    }
  }

  const mode = (id: ChannelId) => overview?.channels.find((c) => c.id === id)?.mode;

  return (
    <div className="mx-auto max-w-7xl px-4 pb-16 sm:px-6">
      <Header overview={overview} connected={connected} />
      <Stats overview={overview} />

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button onClick={() => run(() => api("/import", {}), "Import queued")}>⬇ Import catalog</Button>
        <Button onClick={() => run(() => api("/reconcile", {}), "Reconcile queued")}>⟳ Reconcile now</Button>
        <ChaosControl value={overview?.chaos ?? 0} onChange={(v) => run(() => api("/chaos", { value: v }))} />
        {overview?.writeProtected && !getToken() && <span className="text-xs text-muted">🔒 Read-only demo</span>}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <ProductsTable
          products={products}
          mode={mode}
          onSell={(sku, channel) => run(() => api("/simulate/sale", { sku, channel, qty: 1 }))}
          onSetStock={(sku, stock) => run(() => api(`/products/${encodeURIComponent(sku)}/stock`, { stock }), "Stock updated, syncing…")}
        />
        <ActivityFeed items={activity} />
      </div>

      <HowItWorks />

      {toast && (
        <div role="status" className={`fixed right-4 bottom-4 rounded-lg border px-4 py-3 text-sm shadow-xl ${toast.error ? "border-red-500/40 bg-red-950 text-red-200" : "border-brand-500/40 bg-panel text-fg"}`}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

function Header({ overview, connected }: { overview: OverviewDTO | null; connected: boolean }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-4 border-b border-line py-5">
      <div className="flex items-center gap-3">
        <span className="grid size-10 place-items-center rounded-xl bg-gradient-to-br from-brand-500 to-sky-500 text-xl">🔄</span>
        <div>
          <h1 className="text-lg font-bold tracking-tight">StockSync</h1>
          <p className="text-xs text-muted">Real-time inventory sync · Shopify ↔ Etsy</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {overview?.channels.map((c) => (
          <Pill key={c.id} title={c.detail}>
            <Dot ok={c.connected} /> {c.name} <span className="text-muted">· {c.mode === "live" ? c.detail : "Simulator"}</span>
          </Pill>
        ))}
        {overview && (
          <Pill title="Background job queue">
            ⚙ {overview.queue.driver === "bullmq" ? "BullMQ" : "In-memory queue"}
            <span className="text-muted">
              · {overview.queue.waiting + overview.queue.active} running · {overview.queue.delayed} delayed
            </span>
          </Pill>
        )}
        <Pill title={connected ? "Live updates connected" : "Reconnecting…"}>
          <Dot ok={connected} pulse={connected} /> Live
        </Pill>
      </div>
    </header>
  );
}

function Stats({ overview }: { overview: OverviewDTO | null }) {
  const s = overview?.stats24h;
  const cards = [
    { label: "Products in sync", value: overview ? `${overview.inSync} / ${overview.products}` : "–" },
    { label: "Channel updates (24h)", value: s ? s.pushes.toLocaleString() : "–" },
    { label: "Avg update time", value: s?.avgPushMs ? `${Math.round(s.avgPushMs)} ms` : "–" },
    { label: "Retries · conflicts (24h)", value: s ? `${s.retries} · ${s.conflicts}` : "–", hint: s?.failures ? `${s.failures} failed` : undefined },
  ];
  return (
    <div className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
      {cards.map((c) => (
        <div key={c.label} className="rounded-xl border border-line bg-panel p-4">
          <p className="text-xs text-muted">{c.label}</p>
          <p className="mt-1 text-2xl font-bold tabular-nums">{c.value}</p>
          {c.hint && <p className="text-xs text-red-300">{c.hint}</p>}
        </div>
      ))}
    </div>
  );
}

function ChaosControl({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [local, setLocal] = useState(value);
  useEffect(() => setLocal(value), [value]);
  return (
    <label className="flex items-center gap-3 rounded-lg border border-line bg-panel px-3 py-2 text-sm" title="Make the simulated APIs fail randomly (429s and 503s) to watch retries and backoff">
      <span>🌩 Chaos</span>
      <input
        type="range"
        min={0}
        max={0.5}
        step={0.05}
        value={local}
        onChange={(e) => setLocal(Number(e.target.value))}
        onPointerUp={() => onChange(local)}
        onKeyUp={() => onChange(local)}
        className="w-28 accent-amber-400"
        aria-label="Chaos: share of simulated API calls that fail"
      />
      <span className="w-10 tabular-nums text-muted">{Math.round(local * 100)}%</span>
    </label>
  );
}

function ProductsTable({
  products,
  mode,
  onSell,
  onSetStock,
}: {
  products: ProductDTO[];
  mode: (id: ChannelId) => "live" | "simulator" | undefined;
  onSell: (sku: string, channel: ChannelId) => void;
  onSetStock: (sku: string, stock: number) => void;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-line bg-panel">
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <h2 className="font-semibold">Products</h2>
        <p className="hidden text-xs text-muted sm:block">Click “Sell 1” on a simulated channel and watch the other side update</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="text-left text-xs text-muted">
            <tr className="border-b border-line">
              <th className="px-4 py-2 font-medium">Product</th>
              <th className="px-4 py-2 font-medium">Stock</th>
              {CHANNELS.map((c) => (
                <th key={c.id} className="px-4 py-2 font-medium">
                  <span style={{ color: c.color }}>●</span> {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {products.length === 0 && (
              <tr><td colSpan={4} className="px-4 py-10 text-center text-muted">Importing catalog…</td></tr>
            )}
            {products.map((p) => (
              <tr key={p.sku} className="border-b border-line/60 last:border-0">
                <td className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <Thumb image={p.image} />
                    <div className="min-w-0">
                      <p className="truncate font-medium">{p.title}</p>
                      <p className="font-mono text-xs text-muted">{p.sku}</p>
                    </div>
                  </div>
                </td>
                <td className="px-4 py-3"><StockCell product={p} onSetStock={onSetStock} /></td>
                {CHANNELS.map((c) => {
                  const l = p.listings.find((x) => x.channel === c.id);
                  return (
                    <td key={c.id} className="px-4 py-3">
                      {l ? <ListingCell listing={l} canSell={mode(c.id) === "simulator"} onSell={() => onSell(p.sku, c.id)} /> : <span className="text-muted">–</span>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function StockCell({ product, onSetStock }: { product: ProductDTO; onSetStock: (sku: string, n: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(product.stock));
  if (editing) {
    return (
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          setEditing(false);
          const n = Number(value);
          if (Number.isInteger(n) && n >= 0 && n !== product.stock) onSetStock(product.sku, n);
        }}
      >
        <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} onBlur={() => setEditing(false)} inputMode="numeric" aria-label={`Stock for ${product.title}`} className="w-16 rounded border border-line bg-bg px-2 py-1 tabular-nums" />
      </form>
    );
  }
  return (
    <button key={product.stock} onClick={() => { setValue(String(product.stock)); setEditing(true); }} title="Click to set stock" className="flash rounded px-2 py-1 text-base font-bold tabular-nums hover:bg-line/60">
      {product.stock}
      {product.stock <= 5 && <span className="ml-1.5 align-middle text-[10px] font-semibold text-amber-300">LOW</span>}
    </button>
  );
}

function ListingCell({ listing, canSell, onSell }: { listing: ListingDTO; canSell: boolean; onSell: () => void }) {
  const status = {
    synced: { dot: "bg-brand-400", text: "In sync" },
    pending: { dot: "bg-amber-400 animate-pulse", text: "Syncing…" },
    error: { dot: "bg-red-500", text: listing.lastError ?? "Error" },
  }[listing.status];
  return (
    <div className="flex items-center gap-3">
      <span key={listing.quantity} className="flash min-w-8 rounded px-1 font-semibold tabular-nums" title={status.text}>
        <span className={`mr-1.5 inline-block size-2 rounded-full ${status.dot}`} />
        {listing.quantity}
      </span>
      {canSell && (
        <button onClick={onSell} disabled={listing.quantity < 1} className="rounded-md border border-line px-2 py-1 text-xs text-muted transition hover:border-brand-500 hover:text-fg disabled:opacity-40">
          Sell 1
        </button>
      )}
    </div>
  );
}

function ActivityFeed({ items }: { items: ActivityDTO[] }) {
  const tone = { info: "border-sky-500/40", success: "border-brand-500/50", warning: "border-amber-500/60", error: "border-red-500/70" } as const;
  const icon = { sale: "🛒", push: "↗", retry: "↻", conflict: "⚡", import: "⬇", reconcile: "⟳", webhook: "🔔", system: "⚙" } as const;
  return (
    <section className="flex max-h-[640px] flex-col overflow-hidden rounded-xl border border-line bg-panel">
      <h2 className="border-b border-line px-4 py-3 font-semibold">Live activity</h2>
      <ol className="flex-1 space-y-2 overflow-y-auto p-3" aria-live="polite">
        {items.length === 0 && <li className="p-6 text-center text-sm text-muted">Nothing yet</li>}
        {items.map((a) => (
          <li key={a.id} className={`rounded-md border-l-2 bg-bg/60 px-3 py-2 text-xs ${tone[a.level]}`}>
            <div className="flex items-start gap-2">
              <span aria-hidden>{icon[a.kind]}</span>
              <p className="flex-1 leading-relaxed">{a.message}</p>
            </div>
            <p className="mt-1 pl-6 text-[11px] text-muted">
              {new Date(a.at).toLocaleTimeString()}
              {a.durationMs !== undefined && ` · ${a.durationMs} ms`}
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}

function HowItWorks() {
  const steps = [
    ["🔔", "Change detected", "A sale on any channel arrives by webhook (or is found by the periodic reconcile)."],
    ["🧮", "One source of truth", "The difference is applied to the product’s stock atomically. Our own writes echo back as zero change and are ignored."],
    ["📬", "Queued", "A push job per channel goes on a BullMQ queue, de-duplicated per SKU."],
    ["↗", "Pushed safely", "Writes use compare-and-swap. If a sale slipped in, it’s applied first. 429s wait, errors retry with backoff."],
  ];
  return (
    <section className="mt-8 rounded-xl border border-line bg-panel p-5">
      <h2 className="font-semibold">How it works</h2>
      <ol className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map(([icon, title, text], i) => (
          <li key={title}>
            <p className="text-sm font-semibold"><span aria-hidden>{icon}</span> {i + 1}. {title}</p>
            <p className="mt-1 text-xs leading-relaxed text-muted">{text}</p>
          </li>
        ))}
      </ol>
      <p className="mt-5 text-xs text-muted">
        Built by <a className="text-brand-300 hover:underline" href="https://m-usamashoaib.github.io">Muhammad Usama Shoaib</a> ·{" "}
        <a className="text-brand-300 hover:underline" href="https://github.com/m-usamashoaib/stocksync">Source on GitHub</a>
      </p>
    </section>
  );
}

function Thumb({ image }: { image: string | null }) {
  if (image?.startsWith("http")) return <img src={image} alt="" className="size-10 shrink-0 rounded-lg border border-line object-cover" />;
  return <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-line bg-bg text-xl">{image ?? "📦"}</span>;
}

function Pill({ children, title }: { children: ReactNode; title?: string }) {
  return <span title={title} className="flex items-center gap-1.5 rounded-full border border-line bg-panel px-3 py-1.5">{children}</span>;
}

function Dot({ ok, pulse }: { ok: boolean; pulse?: boolean }) {
  return <span className={`inline-block size-2 rounded-full ${ok ? "bg-brand-400" : "bg-red-500"} ${pulse ? "animate-pulse" : ""}`} />;
}

function Button({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button onClick={onClick} className="rounded-lg border border-line bg-panel px-3 py-2 text-sm font-medium transition hover:border-brand-500">
      {children}
    </button>
  );
}
