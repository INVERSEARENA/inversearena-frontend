import type { TransactionRecord } from "../types/payment";

export interface SimulatedAuditWindow {
  from: Date;
  to: Date;
}

export interface FlaggedSimulatedTransaction {
  id: string;
  payoutId: string;
  status: TransactionRecord["status"];
  txHash: string | null;
  updatedAt: string;
  reason: "missing_onchain_provenance_confirmed" | "missing_onchain_provenance_failed";
  recommendedAction: "verify_on_chain_and_backfill_ledger" | "verify_on_chain_before_resubmission";
}

export interface SimulatedAuditReport {
  window: { from: string; to: string };
  scannedCount: number;
  flaggedCount: number;
  flagged: FlaggedSimulatedTransaction[];
}

/**
 * Identify historical transactions whose terminal CONFIRMED/FAILED state was
 * likely written by the legacy `Math.random() > 0.5` confirmation simulator
 * (#1968): updated within `[from, to]`, in a terminal confirmed/failed state,
 * and missing on-chain confirmation provenance (`confirmedLedger` and
 * `resultMetaXdr`, and for failed rows also missing a decoded error message).
 */
export function auditSimulatedConfirmations(
  records: readonly TransactionRecord[],
  window: SimulatedAuditWindow,
): SimulatedAuditReport {
  const fromMs = window.from.getTime();
  const toMs = window.to.getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
    throw new Error("Invalid audit timestamp window: `from` must be <= `to`");
  }

  const flagged: FlaggedSimulatedTransaction[] = [];

  for (const record of records) {
    const updatedMs = record.updatedAt.getTime();
    if (updatedMs < fromMs || updatedMs > toMs) {
      continue;
    }

    const hasOnChainProvenance =
      typeof record.confirmedLedger === "number" ||
      (typeof record.resultMetaXdr === "string" && record.resultMetaXdr.length > 0);

    if (hasOnChainProvenance) {
      continue;
    }

    if (record.status === "confirmed") {
      flagged.push({
        id: record.id,
        payoutId: record.payoutId,
        status: record.status,
        txHash: record.txHash ?? null,
        updatedAt: record.updatedAt.toISOString(),
        reason: "missing_onchain_provenance_confirmed",
        recommendedAction: "verify_on_chain_and_backfill_ledger",
      });
    } else if (record.status === "failed" && (!record.errorMessage || record.errorMessage.trim() === "")) {
      flagged.push({
        id: record.id,
        payoutId: record.payoutId,
        status: record.status,
        txHash: record.txHash ?? null,
        updatedAt: record.updatedAt.toISOString(),
        reason: "missing_onchain_provenance_failed",
        recommendedAction: "verify_on_chain_before_resubmission",
      });
    }
  }

  return {
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    scannedCount: records.length,
    flaggedCount: flagged.length,
    flagged,
  };
}

function parseCliArgs(argv: string[]): { from: Date; to: Date; limit: number } {
  let fromArg: string | undefined;
  let toArg: string | undefined;
  let limit = 5000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--from" && argv[i + 1]) {
      fromArg = argv[++i];
    } else if (arg === "--to" && argv[i + 1]) {
      toArg = argv[++i];
    } else if (arg === "--limit" && argv[i + 1]) {
      limit = Number(argv[++i]);
    }
  }

  if (!fromArg || !toArg) {
    throw new Error(
      "Usage: pnpm run audit:simulated-confirmations -- --from <ISO_DATE> --to <ISO_DATE> [--limit 5000]",
    );
  }

  return {
    from: new Date(fromArg),
    to: new Date(toArg),
    limit,
  };
}

async function main(): Promise<void> {
  const { from, to, limit } = parseCliArgs(process.argv.slice(2));
  const { MongoTransactionRepository } = await import("../repositories/mongoTransactionRepository");
  const repo = new MongoTransactionRepository();
  const records = await repo.listByStatus(["confirmed", "failed"], limit);
  const report = auditSimulatedConfirmations(records, { from, to });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`auditSimulatedConfirmations failed: ${message}\n`);
    process.exit(1);
  });
}
