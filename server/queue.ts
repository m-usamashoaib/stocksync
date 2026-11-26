import { DelayedError, Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import type { ChannelId } from "../shared/types";

/** All background work goes through these jobs. */
export type JobMap = {
  /** A channel reported a new quantity for a SKU (webhook, poll, simulated sale). */
  "channel-change": { channel: ChannelId; sku: string; qty: number; source: "webhook" | "poll" | "sale" };
  /** Make a channel's quantity match the product's stock. */
  push: { channel: ChannelId; sku: string };
  /** Poll every channel and fix any drift (catches missed webhooks). */
  reconcile: Record<string, never>;
  /** Pull the catalog from the primary channel and link listings by SKU. */
  import: Record<string, never>;
};
export type JobName = keyof JobMap;
export type Handlers = { [K in JobName]: (data: JobMap[K], info: { attempt: number }) => Promise<void> };

export type QueueStats = { driver: "bullmq" | "memory"; waiting: number; active: number; delayed: number; failed: number };
export type FailureHook = (name: JobName, data: unknown, error: Error) => Promise<void>;

export interface JobQueue {
  add<K extends JobName>(name: K, data: JobMap[K], opts?: { jobId?: string; delayMs?: number }): Promise<void>;
  start(handlers: Handlers, onFinalFailure: FailureHook): void;
  stats(): Promise<QueueStats>;
  close(): Promise<void>;
}

/** Thrown by adapters on HTTP 429: the job is rescheduled without using up a retry attempt. */
export class RateLimitedError extends Error {
  constructor(public readonly retryAfterMs: number, message = "Rate limited") {
    super(message);
  }
}

export const MAX_ATTEMPTS = 5;
const backoffMs = (attempt: number) => Math.min(30_000, 1000 * 2 ** (attempt - 1)); // 1s, 2s, 4s, 8s...

// ---------------------------------------------------------------------------
// BullMQ (production): durable jobs in Redis, survives restarts, scales out.
// ---------------------------------------------------------------------------
class BullQueue implements JobQueue {
  private connection: Redis;
  private queue: Queue;
  private worker?: Worker;

  constructor(url: string) {
    this.connection = new Redis(url, { maxRetriesPerRequest: null });
    this.queue = new Queue("stocksync", { connection: this.connection });
  }

  async add<K extends JobName>(name: K, data: JobMap[K], opts: { jobId?: string; delayMs?: number } = {}) {
    if (opts.jobId) {
      // BullMQ ignores add() while ANY job with this id exists, including a failed one kept
      // for inspection. Dedupe should only apply to waiting/active jobs, so clear finished ones.
      const existing = await this.queue.getJob(opts.jobId);
      if (existing && ((await existing.isFailed()) || (await existing.isCompleted()))) await existing.remove();
    }
    await this.queue.add(name, data, {
      jobId: opts.jobId,
      delay: opts.delayMs,
      attempts: MAX_ATTEMPTS,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: true,
      removeOnFail: 500,
    });
  }

  start(handlers: Handlers, onFinalFailure: FailureHook) {
    this.worker = new Worker(
      "stocksync",
      async (job: Job, token?: string) => {
        const name = job.name as JobName;
        try {
          await (handlers[name] as Handlers[JobName])(job.data, { attempt: job.attemptsMade + 1 });
        } catch (err) {
          if (err instanceof RateLimitedError) {
            await job.moveToDelayed(Date.now() + err.retryAfterMs, token);
            throw new DelayedError(); // reschedule without counting an attempt
          }
          throw err;
        }
      },
      {
        connection: this.connection.duplicate({ maxRetriesPerRequest: null }),
        concurrency: 5,
        // Fewer idle Redis commands (matters on metered hosts like Upstash). New jobs
        // still start immediately: the long poll returns as soon as one arrives.
        drainDelay: 30,
        stalledInterval: 60_000,
      },
    );
    this.worker.on("failed", (job, err) => {
      if (job && job.attemptsMade >= MAX_ATTEMPTS) void onFinalFailure(job.name as JobName, job.data, err);
    });
  }

  async stats(): Promise<QueueStats> {
    const c = await this.queue.getJobCounts("waiting", "active", "delayed", "failed");
    return { driver: "bullmq", waiting: c.waiting ?? 0, active: c.active ?? 0, delayed: c.delayed ?? 0, failed: c.failed ?? 0 };
  }

  async close() {
    await this.worker?.close();
    await this.queue.close();
    await this.connection.quit();
  }
}

// ---------------------------------------------------------------------------
// In-memory (development and tests): same semantics, no Redis needed.
// ---------------------------------------------------------------------------
type MemJob = { id: string; name: JobName; data: unknown; attempt: number; runAt: number };

class MemoryQueue implements JobQueue {
  private jobs: MemJob[] = [];
  private activeIds = new Set<string>();
  private failed = 0;
  private timer?: NodeJS.Timeout;
  private running = 0;
  private seq = 0;
  private handlers?: Handlers;
  private onFinalFailure?: FailureHook;
  private idle: (() => void)[] = [];

  async add<K extends JobName>(name: K, data: JobMap[K], opts: { jobId?: string; delayMs?: number } = {}) {
    const id = opts.jobId ?? `${name}:${++this.seq}`;
    // Like BullMQ: adding a job whose id is already queued or running is a no-op.
    if (this.activeIds.has(id) || this.jobs.some((j) => j.id === id)) return;
    this.jobs.push({ id, name, data, attempt: 1, runAt: Date.now() + (opts.delayMs ?? 0) });
    this.tick();
  }

  start(handlers: Handlers, onFinalFailure: FailureHook) {
    this.handlers = handlers;
    this.onFinalFailure = onFinalFailure;
    this.timer = setInterval(() => this.tick(), 100);
    this.timer.unref();
  }

  private tick() {
    if (!this.handlers) return;
    const now = Date.now();
    while (this.running < 5) {
      const i = this.jobs.findIndex((j) => j.runAt <= now);
      if (i === -1) break;
      const job = this.jobs.splice(i, 1)[0]!;
      void this.run(job);
    }
    if (this.running === 0 && this.jobs.length === 0) this.idle.splice(0).forEach((resolve) => resolve());
  }

  private async run(job: MemJob) {
    this.running++;
    this.activeIds.add(job.id);
    try {
      await (this.handlers![job.name] as Handlers[JobName])(job.data as never, { attempt: job.attempt });
    } catch (err) {
      if (err instanceof RateLimitedError) {
        this.jobs.push({ ...job, runAt: Date.now() + err.retryAfterMs });
      } else if (job.attempt < MAX_ATTEMPTS) {
        this.jobs.push({ ...job, attempt: job.attempt + 1, runAt: Date.now() + backoffMs(job.attempt) });
      } else {
        this.failed++;
        await this.onFinalFailure?.(job.name, job.data, err as Error);
      }
    } finally {
      this.activeIds.delete(job.id);
      this.running--;
      this.tick();
    }
  }

  /** Resolves when no jobs are queued or running (used by tests). */
  drain(): Promise<void> {
    if (this.running === 0 && this.jobs.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }

  async stats(): Promise<QueueStats> {
    const now = Date.now();
    return {
      driver: "memory",
      waiting: this.jobs.filter((j) => j.runAt <= now).length,
      active: this.running,
      delayed: this.jobs.filter((j) => j.runAt > now).length,
      failed: this.failed,
    };
  }

  async close() {
    clearInterval(this.timer);
  }
}

export function createQueue(redisUrl?: string): JobQueue {
  return redisUrl ? new BullQueue(redisUrl) : new MemoryQueue();
}
export { MemoryQueue };
