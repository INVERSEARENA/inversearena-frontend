import "dotenv/config";
// Validate the whole environment before any module below opens a connection (#1650).
import "./config/bootEnv";
// Initialize OpenTelemetry before Express, Prisma, ioredis, Mongoose, or BullMQ (#1844).
import "./tracing";
// import { db } from "./db/client";
import { redis } from "./cache/redisClient";
import { prisma } from "./db/prisma";
import { connectDB } from "./db/connection";
import { MongoTransactionRepository } from "./repositories/mongoTransactionRepository";
import { MongoTransactionIntentRepository } from "./repositories/mongoTransactionIntentRepository";
import { validateConfig } from "./config/validate";
import { getPaymentConfig } from "./config/paymentConfig";

import { PaymentService } from "./services/paymentService";
import { PaymentWorker } from "./workers/paymentWorker";
import { ArenaBackfillWorker } from "./workers/arenaBackfillWorker";
import { RetentionWorker } from "./workers/retentionWorker";
import { JackpotAwardWorker } from "./workers/jackpotAwardWorker";
import { VaultShortfallWorker } from "./workers/vaultShortfallWorker";
import { WindDownKeeper } from "./services/windDownKeeper";
import {
  createReserveStateReaderFromEnv,
  createVaultSolvencySnapshotProviderFromEnv,
} from "./services/vaultSolvencyReader";
import { createJackpotFundingAdapterFromEnv } from "./services/jackpotFundingAdapter";
import { createJackpotPayoutSubmitter } from "./services/jackpotPayoutSubmitter";
import { getContainer } from "./container";
const { jackpotService } = getContainer();
import { AdminService } from "./services/adminService";
import { AuthService } from "./services/authService";
import { RoundService } from "./services/roundService";
import { RoundProofBundleService } from "./services/roundProofBundleService";
import { TransactionIntentService } from "./services/transactionIntentService";
import { createTxQueue } from "./queues/txQueue";
import { startTxReconcilerWorker } from "./workers/txReconciler";
import { createApp } from "./app";
import { shutdownApplication } from "./appLifecycle";
import { initLedgerContinuity } from "./services/ledgerContinuity";
import { OutboxStore } from "./services/outbox/outboxStore";
import {
  OutboxDispatcher,
  outboxPayloadObject,
} from "./workers/outboxDispatcher";
import { WebhookService } from "./services/webhooks/webhookService";
import { getEmailRuntime } from "./services/email/emailRuntime";
import { startEmailWorker } from "./workers/emailWorker";
import { cache, invalidateArena, tags } from "./cache/cacheService";
import { publishArenaProjectionUpdate } from "./cache/arenaPoller";

import { initSentry } from "./utils/sentry";
import { logger } from "./utils/logger";
import { env } from "./config/env";
import { startEventLoopMonitoring, stopEventLoopMonitoring } from "./metrics/domains/ops.metrics";
import { closeSharedXdrDecodePool } from "./services/xdrDecodePool";
import { closeChainReaders } from "./services/chain";

const PORT = Number(env.PORT ?? 3001);
const CONTRACT_ID_REGEX = /^C[A-Z2-7]{55}$/;

async function main() {
  validateConfig();
  initSentry();
  startEventLoopMonitoring(); // #1834: monitor event loop delay
  await connectDB();
  await redis.connect();
  // #1841: refuse startup if persisted chain data belongs to a different Stellar network.
  const configuredNetwork = env.STELLAR_NETWORK_PASSPHRASE?.trim() || "Test SDF Network ; September 2015";
  const mismatchedArena = await prisma.arena.findFirst({ where: { network: { not: configuredNetwork } }, select: { id: true, network: true } });
  if (mismatchedArena) {
    throw new Error(`network_mismatch:db_configured_for_different_network:${mismatchedArena.network}`);
  }
  const projectionStreamSubscriber = redis.duplicate();
  projectionStreamSubscriber.on("error", (err) => {
    logger.error({ err }, "Projection stream subscriber connection error");
  });
  projectionStreamSubscriber.on("pmessage", (_pattern, channel, rawMessage) => {
    try {
      const parsed: unknown = JSON.parse(rawMessage);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Error("Projection stream message must be an object");
      }
      const update = parsed as Record<string, unknown>;
      if (
        typeof update.id !== "string" ||
        typeof update.dedupeKey !== "string" ||
        typeof update.arenaId !== "string" ||
        typeof update.network !== "string" ||
        typeof update.lastLedgerSequence !== "number" ||
        !Number.isInteger(update.lastLedgerSequence) ||
        typeof update.status !== "string" ||
        channel !== `arena:projection:${update.arenaId}`
      ) {
        throw new Error(
          "Projection stream message has an invalid shape or channel",
        );
      }
      publishArenaProjectionUpdate({
        id: update.id,
        dedupeKey: update.dedupeKey,
        arenaId: update.arenaId,
        network: update.network,
        lastLedgerSequence: update.lastLedgerSequence,
        status: update.status,
      });
    } catch (error) {
      logger.error(
        { channel, err: error },
        "Discarded invalid projection stream message",
      );
    }
  });
  await projectionStreamSubscriber.connect();
  await projectionStreamSubscriber.psubscribe("arena:projection:*");
  // Restores any in-progress rollback recovery before workers/pollers publish (#1490).
  await initLedgerContinuity();

  const transactions = new MongoTransactionRepository();

  const txQueue = createTxQueue();
  const paymentService = new PaymentService(transactions);
  const paymentConfig = getPaymentConfig();
  const paymentWorker = new PaymentWorker(
    transactions,
    paymentService,
    txQueue,
    {
      failedRetryMax: paymentConfig.failedRetryMax,
      failedRetryBaseMs: paymentConfig.failedRetryBaseMs,
    },
  );
  const reconciler = startTxReconcilerWorker(paymentService, transactions);
  const adminService = new AdminService();
  const authService = new AuthService();
  const roundService = new RoundService(prisma);
  const roundProofBundleService = new RoundProofBundleService(prisma);
  const transactionIntentService = new TransactionIntentService(
    new MongoTransactionIntentRepository(),
  );
  const webhookService = new WebhookService(prisma);
  const outboxDispatcher = new OutboxDispatcher(
    new OutboxStore(prisma),
    async (message) => {
      const payload = outboxPayloadObject(message.payload);
      if (message.eventType === "arena.created") {
        const arenaId = payload.arenaId;
        if (typeof arenaId !== "string") {
          throw new Error(`Outbox event ${message.id} has no arenaId`);
        }
        await invalidateArena(arenaId);
        await cache.invalidate(tags.arenas());
        return;
      }
      if (message.eventType === "arena.projection.updated") {
        const arenaId = payload.arenaId;
        if (typeof arenaId !== "string") {
          throw new Error(`Outbox event ${message.id} has no arenaId`);
        }
        await redis.publish(
          `arena:projection:${arenaId}`,
          JSON.stringify({
            id: message.id,
            type: message.eventType,
            dedupeKey: message.dedupeKey,
            ...payload,
          }),
        );
        return;
      }
      throw new Error(`Unsupported outbox event type: ${message.eventType}`);
    },
    webhookService,
  );
  // #1391: reconciles the Arena table against the factory contract's
  // authoritative get_arenas state. Same env var confirmArenaDeployment
  // already requires — fail fast at boot rather than on first triggered run.
  const arenaFactoryContractId = env.ARENA_FACTORY_CONTRACT_ID ?? "";
  if (!CONTRACT_ID_REGEX.test(arenaFactoryContractId)) {
    throw new Error(
      "ARENA_FACTORY_CONTRACT_ID is not configured with a valid Soroban contract ID",
    );
  }
  const arenaBackfillWorker = new ArenaBackfillWorker(
    prisma,
    arenaFactoryContractId,
  );
  // #1622: monthly partition maintenance + retention for high-volume tables;
  // triggered via POST /api/worker/retention/run (admin-gated).
  const retentionWorker = new RetentionWorker(prisma);

  // #1903: reconcile the jackpot ledger with the funded on-chain balance and
  // pay pending awards through the existing payout pipeline.
  jackpotService.setFundingAdapter(createJackpotFundingAdapterFromEnv());
  const jackpotAwardWorker = new JackpotAwardWorker(
    createJackpotPayoutSubmitter(paymentService),
  );
  const jackpotAwardTimer = setInterval(
    () => void jackpotAwardWorker.processBatch().catch(() => undefined),
    Number(env.JACKPOT_AWARD_WORKER_INTERVAL_MS ?? 60_000),
  );
  jackpotAwardTimer.unref?.();

  // #1901: the shortfall worker now proposes capped reserve-cover amounts for
  // insolvent arenas (audit-logged and metric-exposed); ops executes them with
  // the ops CLI's `vault cover --dry-run`. Only wired when the on-chain vault
  // and reserve contracts are configured — without them there is no verified
  // balance to compare liabilities against.
  const vaultSolvencySnapshots = createVaultSolvencySnapshotProviderFromEnv(transactions);
  const reserveStateReader = createReserveStateReaderFromEnv();
  const vaultShortfallWorker =
    vaultSolvencySnapshots ? new VaultShortfallWorker(vaultSolvencySnapshots, reserveStateReader ?? undefined) : null;
  vaultShortfallWorker?.start();

  // #1973: wind down live arenas whose vault, oracle or token was disabled.
  // Needs the keeper key; without it the console still lists affected arenas.
  const windDownKeeper = env.ARENA_ADMIN_SECRET ? new WindDownKeeper(prisma) : null;
  const windDownTimer = windDownKeeper
    ? setInterval(
        () => void windDownKeeper.runOnce().catch((err) => logger.error({ err }, "wind-down scan failed")),
        Number(env.WIND_DOWN_KEEPER_INTERVAL_MS ?? 60_000),
      )
    : null;
  windDownTimer?.unref?.();

  // #1896: throws at boot if EMAIL_PROVIDER is set but incomplete.
  const emailRuntime = getEmailRuntime(prisma);
  const emailWorker = emailRuntime ? await startEmailWorker(prisma, emailRuntime) : null;

  const app = createApp({
    paymentService,
    paymentWorker,
    arenaBackfillWorker,
    retentionWorker,
    transactions,
    adminService,
    authService,
    roundService,
    roundProofBundleService,
    transactionIntentService,
  });

  const httpServer = app.listen(PORT, () => {
    logger.info({ port: PORT }, "InverseArena backend listening");
  });
  outboxDispatcher.start();
  const shutdown = () =>
    void shutdownApplication({
      httpServer,
      txQueue,
      stopWorkers: async () => {
        // First, so workers draining below are not held up by a slow RPC.
        closeChainReaders();
        await Promise.all([
          reconciler.close(),
          outboxDispatcher.stop(),
          emailWorker?.close(),
          projectionStreamSubscriber.quit(),
          closeSharedXdrDecodePool(), // #1834: drain XDR decode worker pool
        ]);
        clearInterval(jackpotAwardTimer);
        if (windDownTimer) clearInterval(windDownTimer);
        vaultShortfallWorker?.stop();
        stopEventLoopMonitoring(); // #1834: stop event loop monitoring
      },
    }).catch((err) => {
      logger.error({ err }, "Failed to shut down backend cleanly");
      process.exitCode = 1;
    });
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

main().catch((err) => {
  logger.error({ err }, "Failed to start server");
  process.exit(1);
});
