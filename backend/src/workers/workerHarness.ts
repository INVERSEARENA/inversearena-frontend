import { SpanStatusCode, trace } from "@opentelemetry/api";
import { logger } from "../utils/logger";
import {
  workerLastSuccessTimestamp,
  workerRunDurationSeconds,
  workerRunsTotal,
} from "../metrics/domains/queue.metrics";

export type WorkerHealthStatus = "healthy" | "degraded" | "unhealthy" | "disabled";

export interface WorkerHealthReport {
  worker: string;
  status: WorkerHealthStatus;
  running: boolean;
  inFlight: boolean;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
}

export interface WorkerHarness {
  readonly name: string;
  start(): Promise<void> | void;
  stop(deadlineMs: number): Promise<void>;
  health(): WorkerHealthReport;
  runOnce(): Promise<void>;
}

export interface IntervalWorkerOptions {
  name: string;
  intervalMs: number;
  enabled?: boolean;
  unhealthyAfterFailures?: number;
  task: () => Promise<void>;
}

const tracer = trace.getTracer("inversearena.workers");

/**
 * Common lifecycle harness for background workers (#1937).
 * Provides standardized start/stop with shutdown deadline, OpenTelemetry spans,
 * Prometheus metrics, structured error logging, and readiness health reporting.
 */
export class BaseWorkerHarness implements WorkerHarness {
  readonly name: string;
  private readonly intervalMs: number;
  private readonly enabled: boolean;
  private readonly unhealthyAfterFailures: number;
  private readonly task: () => Promise<void>;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlightPromise: Promise<void> | null = null;
  private lastSuccessAt: Date | null = null;
  private lastErrorAt: Date | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;

  constructor(options: IntervalWorkerOptions) {
    this.name = options.name;
    this.intervalMs = options.intervalMs;
    this.enabled = options.enabled ?? true;
    this.unhealthyAfterFailures = Math.max(1, options.unhealthyAfterFailures ?? 1);
    this.task = options.task;
  }

  start(): void {
    if (!this.enabled || this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop(deadlineMs: number): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.inFlightPromise) return;

    const timeoutMs = Math.max(0, deadlineMs);
    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        this.inFlightPromise,
        new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(() => {
            logger.warn(
              { worker: this.name, deadlineMs: timeoutMs },
              "Worker did not finish before shutdown deadline",
            );
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  health(): WorkerHealthReport {
    if (!this.enabled) {
      return {
        worker: this.name,
        status: "disabled",
        running: false,
        inFlight: false,
        lastSuccessAt: null,
        lastErrorAt: null,
        lastError: null,
        consecutiveFailures: 0,
      };
    }

    let status: WorkerHealthStatus = "healthy";
    if (this.consecutiveFailures >= this.unhealthyAfterFailures) {
      status = "unhealthy";
    } else if (this.consecutiveFailures > 0) {
      status = "degraded";
    }

    return {
      worker: this.name,
      status,
      running: this.running,
      inFlight: this.inFlightPromise !== null,
      lastSuccessAt: this.lastSuccessAt?.toISOString() ?? null,
      lastErrorAt: this.lastErrorAt?.toISOString() ?? null,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  async runOnce(): Promise<void> {
    if (!this.enabled || this.inFlightPromise) return;

    const run = this.executeInstrumented();
    this.inFlightPromise = run;
    try {
      await run;
    } finally {
      if (this.inFlightPromise === run) {
        this.inFlightPromise = null;
      }
    }
  }

  private async executeInstrumented(): Promise<void> {
    const startNs = process.hrtime.bigint();
    return tracer.startActiveSpan(`worker.${this.name}`, async (span) => {
      try {
        await this.task();
        this.consecutiveFailures = 0;
        this.lastSuccessAt = new Date();
        this.lastError = null;
        workerRunsTotal.inc({ worker: this.name, result: "success" });
        workerLastSuccessTimestamp.set(
          { worker: this.name },
          Math.floor(this.lastSuccessAt.getTime() / 1000),
        );
        span.setStatus({ code: SpanStatusCode.OK });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.consecutiveFailures += 1;
        this.lastErrorAt = new Date();
        this.lastError = message;
        workerRunsTotal.inc({ worker: this.name, result: "error" });
        logger.error({ worker: this.name, err }, `Worker ${this.name} run failed`);
        span.recordException(err instanceof Error ? err : new Error(message));
        span.setStatus({ code: SpanStatusCode.ERROR, message });
      } finally {
        const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
        workerRunDurationSeconds.observe({ worker: this.name }, durationSec);
        span.end();
      }
    });
  }
}

/** Registry managing startup, readiness reporting, and graceful shutdown for all workers. */
export class WorkerRegistry {
  private readonly workers = new Map<string, WorkerHarness>();

  register(worker: WorkerHarness): void {
    this.workers.set(worker.name, worker);
  }

  async startAll(): Promise<void> {
    for (const worker of this.workers.values()) {
      await worker.start();
    }
  }

  async stopAll(deadlineMs: number): Promise<void> {
    const deadlineAt = Date.now() + Math.max(0, deadlineMs);
    await Promise.all(
      [...this.workers.values()].map((worker) =>
        worker.stop(Math.max(0, deadlineAt - Date.now())),
      ),
    );
  }

  healthSummary(): Record<string, WorkerHealthReport> {
    const summary: Record<string, WorkerHealthReport> = {};
    for (const [name, worker] of this.workers.entries()) {
      summary[name] = worker.health();
    }
    return summary;
  }
}
