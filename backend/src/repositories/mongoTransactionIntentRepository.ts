import { TransactionIntentModel } from "../db/models/transactionIntent.model";
import type { IntentKind, IntentStatus, TransactionIntentRecord } from "../types/transactionIntent";
import type { TransactionIntentRepository } from "./transactionIntentRepository";
import { getConfiguredNetwork } from "../config/network";

function docToRecord(doc: { toObject(): Record<string, unknown> } & { _id: string }): TransactionIntentRecord {
  const obj = doc.toObject() as Record<string, unknown>;
  return {
    id: obj._id as string,
    idempotencyKey: obj.idempotencyKey as string,
    kind: obj.kind as IntentKind,
    ownerWallet: obj.ownerWallet as string,
    status: obj.status as IntentStatus,
    unsignedXdr: obj.unsignedXdr as string,
    signedXdr: (obj.signedXdr as string | null) ?? null,
    txHash: (obj.txHash as string | null) ?? null,
    errorMessage: (obj.errorMessage as string | null) ?? null,
    attempts: obj.attempts as number,
    signAttempts: obj.signAttempts as number,
    createdAt: obj.createdAt as Date,
    updatedAt: obj.updatedAt as Date,
    expiresAt: obj.expiresAt as Date,
    confirmedAt: (obj.confirmedAt as Date | null) ?? null,
  };
}

export class MongoTransactionIntentRepository implements TransactionIntentRepository {
  async findByIdempotencyKey(idempotencyKey: string): Promise<TransactionIntentRecord | null> {
    const doc = await TransactionIntentModel.findOne({ idempotencyKey, network: getConfiguredNetwork() });
    return doc ? docToRecord(doc) : null;
  }

  async findById(id: string): Promise<TransactionIntentRecord | null> {
    const doc = await TransactionIntentModel.findOne({ _id: id, network: getConfiguredNetwork() });
    return doc ? docToRecord(doc) : null;
  }

  async insert(record: TransactionIntentRecord): Promise<void> {
    await TransactionIntentModel.create({
      _id: record.id,
      network: getConfiguredNetwork(),
      idempotencyKey: record.idempotencyKey,
      kind: record.kind,
      ownerWallet: record.ownerWallet,
      status: record.status,
      unsignedXdr: record.unsignedXdr,
      signedXdr: record.signedXdr ?? null,
      txHash: record.txHash ?? null,
      errorMessage: record.errorMessage ?? null,
      attempts: record.attempts,
      signAttempts: record.signAttempts,
      expiresAt: record.expiresAt,
      confirmedAt: record.confirmedAt ?? null,
    });
  }

  async update(
    id: string,
    patch: Partial<Omit<TransactionIntentRecord, "id" | "createdAt">>
  ): Promise<TransactionIntentRecord> {
    const doc = await TransactionIntentModel.findOneAndUpdate(
      { _id: id, network: getConfiguredNetwork() },
      { $set: patch },
      { new: true, runValidators: true }
    );
    if (!doc) {
      throw new Error(`TransactionIntent ${id} not found`);
    }
    return docToRecord(doc);
  }

  async expireOlderThan(
    now: Date,
    statuses: IntentStatus[],
    limit: number,
    errorMessage: string,
  ): Promise<TransactionIntentRecord[]> {
    if (statuses.length === 0 || limit <= 0) return [];
    const network = getConfiguredNetwork();
    const due = { status: { $in: statuses }, expiresAt: { $lte: now }, network };
    const candidates = await TransactionIntentModel.find(due)
      .sort({ expiresAt: 1 })
      .limit(limit)
      .select({ _id: 1 })
      .lean();
    const ids = candidates.map((doc) => doc._id as string);
    if (ids.length === 0) return [];

    // One conditional bulk write. The predicate is repeated in the filter so a
    // concurrent sign or status change between the read and the write wins.
    await TransactionIntentModel.updateMany(
      { ...due, _id: { $in: ids } },
      { $set: { status: "expired", errorMessage, updatedAt: now } }
    );
    const docs = await TransactionIntentModel.find({
      _id: { $in: ids },
      network,
      status: "expired",
      updatedAt: now,
    });
    return docs.map(docToRecord);
  }

  async listByStatus(statuses: IntentStatus[], limit: number): Promise<TransactionIntentRecord[]> {
    if (statuses.length === 0 || limit <= 0) return [];
    const docs = await TransactionIntentModel.find({ status: { $in: statuses }, network: getConfiguredNetwork() })
      .sort({ createdAt: 1 })
      .limit(limit);
    return docs.map(docToRecord);
  }
}
