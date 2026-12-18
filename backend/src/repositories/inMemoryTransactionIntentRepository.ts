import type { IntentStatus, TransactionIntentRecord } from "../types/transactionIntent";
import type { TransactionIntentRepository } from "./transactionIntentRepository";

export class InMemoryTransactionIntentRepository implements TransactionIntentRepository {
  private readonly records = new Map<string, TransactionIntentRecord>();
  private readonly idempotencyMap = new Map<string, string>();

  async findByIdempotencyKey(idempotencyKey: string): Promise<TransactionIntentRecord | null> {
    const id = this.idempotencyMap.get(idempotencyKey);
    if (!id) return null;
    return this.records.get(id) ?? null;
  }

  async findById(id: string): Promise<TransactionIntentRecord | null> {
    return this.records.get(id) ?? null;
  }

  async insert(record: TransactionIntentRecord): Promise<void> {
    this.records.set(record.id, record);
    this.idempotencyMap.set(record.idempotencyKey, record.id);
  }

  async update(
    id: string,
    patch: Partial<Omit<TransactionIntentRecord, "id" | "createdAt">>
  ): Promise<TransactionIntentRecord> {
    const current = this.records.get(id);
    if (!current) {
      throw new Error(`TransactionIntent ${id} not found`);
    }
    const updated: TransactionIntentRecord = {
      ...current,
      ...patch,
      updatedAt: patch.updatedAt ?? new Date(),
    };
    this.records.set(id, updated);
    return updated;
  }

  async expireOlderThan(
    now: Date,
    statuses: IntentStatus[],
    limit: number,
    errorMessage: string,
  ): Promise<TransactionIntentRecord[]> {
    if (statuses.length === 0 || limit <= 0) return [];
    const statusSet = new Set(statuses);
    const due = [...this.records.values()]
      .filter((r) => statusSet.has(r.status) && r.expiresAt.getTime() <= now.getTime())
      .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime())
      .slice(0, limit);
    return due.map((record) => {
      const updated: TransactionIntentRecord = {
        ...record,
        status: "expired",
        errorMessage,
        updatedAt: now,
      };
      this.records.set(record.id, updated);
      return updated;
    });
  }

  async listByStatus(statuses: IntentStatus[], limit: number): Promise<TransactionIntentRecord[]> {
    const statusSet = new Set(statuses);
    const rows = Array.from(this.records.values())
      .filter((record) => statusSet.has(record.status))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return rows.slice(0, limit);
  }
}
