/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
export default {
  packageManager: "pnpm",
  testRunner: "jest",
  checkers: ["typescript"],
  tsconfigFile: "tsconfig.json",
  mutate: [
    "src/middleware/auth.ts",
    "src/services/payoutBatchPlanner.ts",
    "src/services/participantEligibilityService.ts",
    "src/services/feeSponsorshipService.ts",
    "src/services/transactionStateMachine.ts",
  ],
  incremental: true,
  incrementalFile: "reports/mutation/stryker-incremental.json",
  reporters: ["clear-text", "json", "html"],
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  htmlReporter: { fileName: "reports/mutation/index.html" },
  thresholds: { high: 85, low: 75, break: 75 },
  timeoutMS: 15000,
  concurrency: 2,
};
