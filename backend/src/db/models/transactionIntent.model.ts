import { Schema, model, type Document } from "mongoose";
import { env } from "../../config/env";
import type { IntentKind, IntentStatus, TransactionIntentRecord } from "../../types/transactionIntent";
import { env } from "../../config/env";

export interface TransactionIntentDocument extends Omit<TransactionIntentRecord, "id"> {
  _id: string;
}

const TransactionIntentSchema = new Schema<TransactionIntentDocument>(
  {
    _id: { type: String, required: true },
    network: { type: String, required: true, default: env.STELLAR_NETWORK_PASSPHRASE || "Test SDF Network ; September 2015", index: true },
    idempotencyKey: { type: String, required: true },
    kind: {
      type: String,
      enum: [
        "create_pool",
        "stake",
        "unstake",
        "join_arena",
        "commit_choice",
        "reveal_choice",
        "claim",
      ] satisfies IntentKind[],
      required: true,
    },
    ownerWallet: { type: String, required: true },
    status: {
      type: String,
      enum: [
        "built",
        "awaiting_signature",
        "submitted",
        "confirmed",
        "failed",
        "expired",
      ] satisfies IntentStatus[],
      required: true,
    },
    unsignedXdr: { type: String, required: true },
    signedXdr: { type: String, default: null },
    txHash: { type: String, default: null },
    errorMessage: { type: String, default: null },
    attempts: { type: Number, required: true, default: 0 },
    signAttempts: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date, required: true },
    confirmedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    _id: false,
  }
);

TransactionIntentSchema.index({ network: 1, idempotencyKey: 1 }, { unique: true });
TransactionIntentSchema.index({ network: 1, ownerWallet: 1, status: 1 });
TransactionIntentSchema.index({ network: 1, expiresAt: 1 });
// Backs the stale-intent sweep's status + expiry predicate (#1953).
TransactionIntentSchema.index({ network: 1, status: 1, expiresAt: 1 });

export const TransactionIntentModel = model<TransactionIntentDocument>(
  "TransactionIntent",
  TransactionIntentSchema
);
