import {
  planPayoutBatches,
  type PayoutBatchPlan,
  type PlanOptions,
  type PayoutRecipient,
} from "../services/payoutBatchPlanner";

/**
 * The payout pipeline, in order (#1943). Each stage has a typed input and
 * output. `plan` is pure given its injected simulator; the other stages do
 * I/O through adapters, which is why they stay in their own modules.
 */
export const PAYOUT_STAGES = ["plan", "build", "sign", "submit", "reconcile"] as const;
export type PayoutStage = (typeof PAYOUT_STAGES)[number];

/** Stage 1: split recipients into batches that fit the resource limits. */
export function planStage(
  recipients: readonly PayoutRecipient[],
  options: PlanOptions,
): Promise<PayoutBatchPlan> {
  return planPayoutBatches(recipients, options);
}
