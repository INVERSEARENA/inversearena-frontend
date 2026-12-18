# Data retention policy (generated from `backend/src/workers/retentionPolicies.ts`)

The retention worker applies these policies in batches. Partitioned financial and audit tables are detached into the `archive` schema; the worker does not drop archived history. Mongo authentication artifacts keep their TTL-backed cleanup policy in the worker.

| Model/table | Age column | Retention | Strategy | Batch size | Notes |
|---|---|---:|---|---:|---|
| `elimination_logs` | `createdAt` | Configured by worker settings | partition | Partition | Partitioned audit history moved to the cold archive schema. |
| `transactions` | `createdAt` | Configured by worker settings | partition | Partition | Partitioned financial history moved to the cold archive schema. |
| `notificationDelivery` | `createdAt` | 365 days | delete | 500 | Terminal notification delivery ledger entries; pending deliveries are retained. |
| `notificationPreference` | `updatedAt` | 30 days | pseudonymize | 500 | Email addresses that were never verified are cleared; the other preferences are kept. |
| `webhookDeliveryLog` | `createdAt` | 90 days | delete | 500 | Completed webhook delivery attempts; pending retries and active subscription state are retained. |
| `messageReport` | `createdAt` | 365 days | delete | 200 | Closed moderation reports after the review retention window; pending reports are treated as legal holds. |
| `arenaMessage` | `createdAt` | 365 days | delete | 500 | Moderated chat history after one year; active messages remain available. |

Policies may declare an explicit legal-hold column and always preserve open work: pending notifications, pending webhook retries, pending moderation reports, and active chat are excluded by their policy filters.

## Data export and erasure

Generated from `backend/src/services/userDataRegistry.ts`. Every model must be classified there.

`GET /api/users/me/data-export` streams NDJSON: a `header` line, `record` lines grouped by section, and a closing `complete` line with the row count of every section. Rows are read in pages, with no row limit. If any source fails, the stream ends with an `error` line and a broken connection instead of `complete`, and the failure is recorded; `GET /api/users/me/data-export/status` lists recent exports. A file without a `complete` line is not a full export.

Erasure changes Postgres in one transaction, then MongoDB, then ends sessions. A failure is reported and recorded, and the request can be repeated. Unfinished payouts, unpaid jackpot awards and unpaid referral rewards block it. On-chain data cannot be erased.

| Store | Model | Exported | Erasure | Notes |
|---|---|---|---|---|
| Postgres | `User` | Yes | pseudonymize | The wallet address becomes an irreversible token. Retained rows point at this row, so they, and archived partitions, stop identifying anyone. |
| Postgres | `NotificationPreference` | Yes | delete | Includes the email address. |
| Postgres | `NotificationDelivery` | Yes | delete | Delivery history. |
| Postgres | `PushSubscription` | Yes | delete | Device push endpoints. |
| Postgres | `ArenaMessage` | Yes | delete | Lobby chat and reactions. |
| Postgres | `Follow` | Yes | delete | Both directions. |
| Postgres | `ClanMember` | Yes | delete | An owned clan passes to its longest-standing member, or is deleted if it has none. |
| Postgres | `PlayerLimits` | Yes | delete | Responsible-play settings. |
| Postgres | `PlayerSpendEntry` | Yes | delete | Responsible-play spend ledger. |
| Postgres | `PlayerRating` | Yes | delete | Skill rating. |
| Postgres | `CreatorTemplate` | Yes | delete | Arena templates. |
| Postgres | `Transaction` | Yes | pseudonymize | Financial reconciliation. |
| Postgres | `EliminationLog` | Yes | pseudonymize | Game integrity. |
| Postgres | `MessageReport` | Yes | pseudonymize | Moderation record of other users' messages. |
| Postgres | `ReferralCode` | Yes | pseudonymize | Referenced by the reward ledger. The code stops accepting sign-ups. |
| Postgres | `ReferralReward` | Yes | pseudonymize | Reward ledger. Rewards not yet qualified are revoked; unpaid ones block erasure of the referrer. |
| Postgres | `JackpotAward` | Yes | pseudonymize | Payout ledger. Unpaid awards block erasure. |
| Postgres | `HostEarning` | Yes | pseudonymize | Earnings ledger. |
| Postgres | `HostWhitelistApplication` | Yes | pseudonymize | Review decision. Contact details and free text are cleared. |
| Postgres | `FeeSponsorshipAudit` | Yes | pseudonymize | Fee-sponsorship audit trail. |
| Postgres | `SybilFlag` | Yes | pseudonymize | Fraud review. The detection signals are not exported. |
| Postgres | `Arena` | Yes | pseudonymize | Other players took part in it. |
| Postgres | `ArenaSeries` | Yes | pseudonymize | Cancelled, so nothing more is scheduled for the creator. |
| Postgres | `Clan` | Yes | pseudonymize | See ClanMember. |
| Postgres | `Round` | Yes | retain | The resolution proof hashes the player list, so it cannot change without invalidating the proof. Only the user's own choices are exported. |
| Postgres | `ArenaStats` | No | exempt | Totals per arena. |
| Postgres | `Pool` | No | exempt | Arena configuration. |
| Postgres | `BackfillCursor` | No | exempt | Job state. |
| Postgres | `EmailSuppression` | No | exempt | Only a keyed hash of an undeliverable address, kept so it is not mailed again. |
| Postgres | `ArenaProjectionCheckpoint` | No | exempt | Copy of public on-chain arena state. |
| Postgres | `TreasuryFeeRecord` | No | exempt | Protocol fees; only the treasury's own account. |
| Postgres | `TreasuryReconciliationCheckpoint` | No | exempt | Job state. |
| Postgres | `IdempotentCommand` | No | exempt | Round command state, keyed by round. |
| Postgres | `OutboxEvent` | No | exempt | Event queue, keyed by arena or round. |
| Postgres | `StatusIncident` | No | exempt | Service incidents. |
| Postgres | `Jackpot` | No | exempt | Jackpot balances; awards are covered by JackpotAward. |
| Postgres | `ArenaSeriesInstance` | No | exempt | Schedule of a series; the creator is on ArenaSeries. |
| Postgres | `WebhookSubscription` | No | exempt | Integrator configuration, created by admins. |
| Postgres | `WebhookDeliveryLog` | No | exempt | Integrator delivery attempts. |
| MongoDB | `Nonce` | Yes | delete | Login challenges. |
| MongoDB | `TransactionIntent` | Yes | delete | Unsigned and submitted intents. |
| MongoDB | `ProfileNameClaim` | Yes | delete | Reserved profile names. |
| MongoDB | `ApiKey` | Yes | delete | Deleting a key revokes it. |
| MongoDB | `DataExportJob` | Yes | delete | Export history. |
| MongoDB | `Transaction` | Yes | pseudonymize | Payout ledger. Unfinished payouts block erasure. |
| MongoDB | `AuditLog` | Yes | pseudonymize | Compliance record. Other people's ids are left out of the export. |
| MongoDB | `ErasureRequest` | Yes | retain | Proof that the request was received and carried out. |
| MongoDB | `RefreshToken` | Yes | delete | Signed-in devices. Deleting them ends the sessions. |
| MongoDB | `User` | Yes | delete | Identity and profile. |
| MongoDB | `ConfirmationToken` | No | exempt | Short-lived admin confirmations. |
| MongoDB | `MaintenanceWindow` | No | exempt | Service maintenance. |
| MongoDB | `PayoutNonceCounter` | No | exempt | Protocol payout accounts. |
