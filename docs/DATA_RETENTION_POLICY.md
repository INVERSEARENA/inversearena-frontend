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
