import type { IntentStatus, TransactionIntentRecord } from "../types/transactionIntent";

export interface TransactionIntentRepository {
  findByIdempotencyKey(idempotencyKey: string): Promise<TransactionIntentRecord | null>;
  findById(id: string): Promise<TransactionIntentRecord | null>;
  insert(record: TransactionIntentRecord): Promise<void>;
  update(
    id: string,
    patch: Partial<Omit<TransactionIntentRecord, "id" | "createdAt">>
  ): Promise<TransactionIntentRecord>;
  listByStatus(statuses: IntentStatus[], limit: number): Promise<TransactionIntentRecord[]>;
  /**
   * Atomically moves up to `limit` intents in `statuses` whose `expiresAt` is at
   * or before `now` to `expired`, and returns the records it changed. The
   * predicate is re-checked at write time, so an intent that moved on after it
   * was read is left alone.
   */
  expireOlderThan(
    now: Date,
    statuses: IntentStatus[],
    limit: number,
    errorMessage: string,
  ): Promise<TransactionIntentRecord[]>;
}
