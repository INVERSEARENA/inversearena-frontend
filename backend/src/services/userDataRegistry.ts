/**
 * Where personal data lives, and what export and erasure do with it (#1927).
 *
 * Every Prisma and Mongo model must appear here. A new Prisma model fails the
 * type check until it is classified, and `userDataRegistry.unit.test.ts` fails
 * for a model with a user foreign key that is marked exempt or that leaves one
 * of those keys out.
 */

import type { Prisma } from "@prisma/client";

/** Ids a user is known by: Mongo id, Postgres id and wallet address. */
export type UserIds = readonly string[];

export interface UserDataSource {
  /** Columns that name the user. A row belongs to the user if any of them match. */
  linkedBy: readonly string[];
  /**
   * - `delete`: rows are removed.
   * - `pseudonymize`: rows are kept, with the user's ids replaced and `scrub` applied.
   * - `retain`: rows are kept as they are; `note` must say why.
   */
  erase: "delete" | "pseudonymize" | "retain";
  /** Values written over personal data that is not an id. */
  scrub?: Readonly<Record<string, unknown>>;
  /** Columns left out of the export: credentials and other people's data. */
  omit?: readonly string[];
  note: string;
}

export interface ExemptSource {
  exempt: string;
}

export type Classification = UserDataSource | ExemptSource;

export const isUserData = (entry: Classification): entry is UserDataSource => "linkedBy" in entry;

export const POSTGRES_USER_DATA: Readonly<Record<Prisma.ModelName, Classification>> = {
  User: {
    linkedBy: ["id", "walletAddress"],
    erase: "pseudonymize",
    note: "The wallet address becomes an irreversible token. Retained rows point at this row, so they, and archived partitions, stop identifying anyone.",
  },
  NotificationPreference: {
    linkedBy: ["userId"],
    erase: "delete",
    omit: ["emailVerificationHash", "pushToken"],
    note: "Includes the email address.",
  },
  NotificationDelivery: { linkedBy: ["userId"], erase: "delete", note: "Delivery history." },
  PushSubscription: {
    linkedBy: ["userId"],
    erase: "delete",
    omit: ["p256dh", "auth"],
    note: "Device push endpoints.",
  },
  ArenaMessage: { linkedBy: ["userId"], erase: "delete", note: "Lobby chat and reactions." },
  Follow: {
    linkedBy: ["followerId", "followingId"],
    erase: "delete",
    note: "Both directions.",
  },
  ClanMember: {
    linkedBy: ["userId"],
    erase: "delete",
    note: "An owned clan passes to its longest-standing member, or is deleted if it has none.",
  },
  PlayerLimits: { linkedBy: ["userId"], erase: "delete", note: "Responsible-play settings." },
  PlayerSpendEntry: { linkedBy: ["userId"], erase: "delete", note: "Responsible-play spend ledger." },
  PlayerRating: { linkedBy: ["userId"], erase: "delete", note: "Skill rating." },
  CreatorTemplate: { linkedBy: ["ownerAddress"], erase: "delete", note: "Arena templates." },
  Transaction: {
    linkedBy: ["userId"],
    erase: "pseudonymize",
    note: "Financial reconciliation.",
  },
  EliminationLog: { linkedBy: ["userId"], erase: "pseudonymize", note: "Game integrity." },
  MessageReport: {
    linkedBy: ["reporterId"],
    erase: "pseudonymize",
    note: "Moderation record of other users' messages.",
  },
  ReferralCode: {
    linkedBy: ["referrerId"],
    erase: "pseudonymize",
    note: "Referenced by the reward ledger. The code stops accepting sign-ups.",
  },
  ReferralReward: {
    linkedBy: ["refereeId"],
    erase: "pseudonymize",
    note: "Reward ledger. Rewards not yet qualified are revoked; unpaid ones block erasure of the referrer.",
  },
  JackpotAward: {
    linkedBy: ["winnerId", "destinationAccount"],
    erase: "pseudonymize",
    // The default key embeds the winner id.
    scrub: { idempotencyKey: null },
    note: "Payout ledger. Unpaid awards block erasure.",
  },
  HostEarning: { linkedBy: ["hostWallet"], erase: "pseudonymize", note: "Earnings ledger." },
  HostWhitelistApplication: {
    linkedBy: ["wallet"],
    erase: "pseudonymize",
    scrub: { contact: "", intent: "", unsignedXdr: null },
    note: "Review decision. Contact details and free text are cleared.",
  },
  FeeSponsorshipAudit: {
    linkedBy: ["winnerId"],
    erase: "pseudonymize",
    // The id of a pending row is a bearer token.
    omit: ["tokenId"],
    note: "Fee-sponsorship audit trail.",
  },
  SybilFlag: {
    linkedBy: ["walletAddress"],
    erase: "pseudonymize",
    omit: ["signals"],
    note: "Fraud review. The detection signals are not exported.",
  },
  Arena: {
    linkedBy: ["createdBy"],
    erase: "pseudonymize",
    note: "Other players took part in it.",
  },
  ArenaSeries: {
    linkedBy: ["creatorAddress"],
    erase: "pseudonymize",
    scrub: { status: "cancelled", nextScheduledAt: null },
    note: "Cancelled, so nothing more is scheduled for the creator.",
  },
  Clan: { linkedBy: ["ownerAddress"], erase: "pseudonymize", note: "See ClanMember." },
  Round: {
    linkedBy: ["allActivePlayerIds"],
    erase: "retain",
    omit: ["metadata", "allActivePlayerIds", "resolution"],
    note: "The resolution proof hashes the player list, so it cannot change without invalidating the proof. Only the user's own choices are exported.",
  },

  ArenaStats: { exempt: "Totals per arena." },
  RoundYieldPoint: { exempt: "Yield totals per arena round." },
  Pool: { exempt: "Arena configuration." },
  BackfillCursor: { exempt: "Job state." },
  EmailSuppression: {
    exempt: "Only a keyed hash of an undeliverable address, kept so it is not mailed again.",
  },
  ArenaProjectionCheckpoint: { exempt: "Copy of public on-chain arena state." },
  TreasuryFeeRecord: { exempt: "Protocol fees; only the treasury's own account." },
  TreasuryReconciliationCheckpoint: { exempt: "Job state." },
  IdempotentCommand: { exempt: "Round command state, keyed by round." },
  OutboxEvent: { exempt: "Event queue, keyed by arena or round." },
  StatusIncident: { exempt: "Service incidents." },
  Jackpot: { exempt: "Jackpot balances; awards are covered by JackpotAward." },
  ArenaSeriesInstance: { exempt: "Schedule of a series; the creator is on ArenaSeries." },
  WebhookSubscription: { exempt: "Integrator configuration, created by admins." },
  WebhookDeliveryLog: { exempt: "Integrator delivery attempts." },
};

/** Keyed by Mongoose model name. Erased in this order; the identity goes last. */
export const MONGO_USER_DATA: Readonly<Record<string, Classification>> = {
  Nonce: { linkedBy: ["walletAddress"], erase: "delete", omit: ["nonce"], note: "Login challenges." },
  TransactionIntent: { linkedBy: ["ownerWallet"], erase: "delete", note: "Unsigned and submitted intents." },
  ProfileNameClaim: { linkedBy: ["userId"], erase: "delete", note: "Reserved profile names." },
  ApiKey: {
    linkedBy: ["owner"],
    erase: "delete",
    omit: ["keyHash"],
    note: "Deleting a key revokes it.",
  },
  DataExportJob: { linkedBy: ["userId"], erase: "delete", note: "Export history." },
  Transaction: {
    linkedBy: ["destinationAccount", "ownerId"],
    erase: "pseudonymize",
    scrub: { unsignedXdr: "", signedXdr: null },
    omit: ["unsignedXdr", "signedXdr"],
    note: "Payout ledger. Unfinished payouts block erasure.",
  },
  AuditLog: {
    linkedBy: ["adminId", "actor.id", "resourceId", "resource.id"],
    erase: "pseudonymize",
    scrub: { ipAddress: null, userAgent: null, metadata: null },
    omit: ["adminId", "actor", "ipAddress", "userAgent", "metadata"],
    note: "Compliance record. Other people's ids are left out of the export.",
  },
  ErasureRequest: {
    linkedBy: ["userId"],
    erase: "retain",
    note: "Proof that the request was received and carried out.",
  },
  RefreshToken: {
    linkedBy: ["userId"],
    erase: "delete",
    omit: ["tokenHash", "familyId", "accessJti", "refreshJti"],
    note: "Signed-in devices. Deleting them ends the sessions.",
  },
  User: { linkedBy: ["_id", "walletAddress"], erase: "delete", note: "Identity and profile." },

  ConfirmationToken: { exempt: "Short-lived admin confirmations." },
  MaintenanceWindow: { exempt: "Service maintenance." },
  PayoutNonceCounter: { exempt: "Protocol payout accounts." },
};

/** The part of `DATA_RETENTION_POLICY.md` that covers export and erasure. */
export function renderUserDataMarkdown(): string {
  const table = (store: string, registry: Readonly<Record<string, Classification>>) =>
    Object.entries(registry).map(([model, entry]) =>
      isUserData(entry)
        ? `| ${store} | \`${model}\` | Yes | ${entry.erase} | ${entry.note} |`
        : `| ${store} | \`${model}\` | No | exempt | ${entry.exempt} |`,
    );
  return [
    "## Data export and erasure",
    "",
    "Generated from `backend/src/services/userDataRegistry.ts`. Every model must be classified there.",
    "",
    "`GET /api/users/me/data-export` streams NDJSON: a `header` line, `record` lines grouped by section, and a closing `complete` line with the row count of every section. Rows are read in pages, with no row limit. If any source fails, the stream ends with an `error` line and a broken connection instead of `complete`, and the failure is recorded; `GET /api/users/me/data-export/status` lists recent exports. A file without a `complete` line is not a full export.",
    "",
    "Erasure changes Postgres in one transaction, then MongoDB, then ends sessions. A failure is reported and recorded, and the request can be repeated. Unfinished payouts, unpaid jackpot awards and unpaid referral rewards block it. On-chain data cannot be erased.",
    "",
    "| Store | Model | Exported | Erasure | Notes |",
    "|---|---|---|---|---|",
    ...table("Postgres", POSTGRES_USER_DATA),
    ...table("MongoDB", MONGO_USER_DATA),
    "",
  ].join("\n");
}
