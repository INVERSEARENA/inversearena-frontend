/**
 * Soroban invoke operations and unsigned transaction assembly (#245).
 * Named “composer” here to avoid clashing with the SDK’s `TransactionBuilder` class.
 */
import {
  Account,
  Contract,
  Operation,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
} from "@stellar/stellar-sdk";
import {
  encodeAddress,
  encodeAmount,
  encodeBytes32,
  encodeChoice,
  encodeRound,
} from "@/shared/lib/stellar/scval-helpers";
import type { CreatePoolParamsValidated } from "@/shared/lib/stellar/stellar-transaction-schemas";
import { stellarConfig } from "@/shared/config/stellarConfig";
import type { ArenaCommandPlan } from "@/shared/lib/stellar/arena-command-plan";
import { StellarPublicKeySchema } from "@/shared/lib/security-validation";
import {
  PathQuoteSchema,
  sdkAssetFromDescriptor,
  type PathQuote,
} from "@/shared/lib/stellar/path-payment-quote";

type SorobanOperation = ReturnType<Contract["call"]>;
/** Anything `TransactionBuilder.addOperation` accepts (classic or Soroban). */
export type ComposableOperation = Parameters<TransactionBuilder["addOperation"]>[0];

// TODO(#1529): Bind prepared transactions to config revision and ledger bounds.
// TODO(#1529): Reject stale preparations before wallet submission.

/**
 * Assembles an unsigned {@link Transaction} with a single operation (Soroban / classic).
 * This is the transaction *assembly* layer — distinct from {@link TransactionBuilder} naming in the issue ticket.
 */
export function composeUnsignedTransaction(
  account: Account,
  options: {
    fee: string;
    networkPassphrase: string;
    timeout: number;
    operation: ComposableOperation;
  },
): Transaction {
  return composeUnsignedTransactionWithOperations(account, {
    ...options,
    operations: [options.operation],
  });
}

/**
 * Multi-operation assembly (#1716). The signing policy decides which
 * operation *sequences* are allowed; this helper only guarantees the caller's
 * order is preserved on the wire.
 */
export function composeUnsignedTransactionWithOperations(
  account: Account,
  options: {
    fee: string;
    networkPassphrase: string;
    timeout: number;
    operations: readonly ComposableOperation[];
  },
): Transaction {
  if (options.operations.length === 0) {
    throw new Error("Cannot compose a transaction without operations");
  }
  let builder = new TransactionBuilder(account, {
    fee: options.fee,
    networkPassphrase: options.networkPassphrase,
  }).setTimeout(options.timeout);
  for (const operation of options.operations) {
    builder = builder.addOperation(operation);
  }
  return builder.build();
}

/**
 * Strict-receive path payment that delivers exactly `quote.destinationAmount`
 * to the player's own account in the same transaction as `join_arena` (#1716).
 * Crediting the signer first lets the contract's token transfer draw on the
 * freshly received stake tokens without a second signature.
 */
export function buildPathPaymentStrictReceiveOperation(
  destination: string,
  quote: PathQuote,
): ComposableOperation {
  const parsed = PathQuoteSchema.parse(quote);
  const validatedDestination = StellarPublicKeySchema.parse(destination);
  return Operation.pathPaymentStrictReceive({
    sendAsset: sdkAssetFromDescriptor(parsed.sourceAsset),
    sendMax: parsed.sendMax,
    destination: validatedDestination,
    destAsset: sdkAssetFromDescriptor(parsed.destinationAsset),
    destAmount: parsed.destinationAmount,
    path: parsed.path.map(sdkAssetFromDescriptor),
  });
}

export function roundSpeedToSeconds(
  roundSpeed: CreatePoolParamsValidated["roundSpeed"],
): number {
  if (roundSpeed === "30S") return 30;
  if (roundSpeed === "1M") return 60;
  return 300;
}

export function buildCreatePoolCallOperation(
  factory: Contract,
  params: CreatePoolParamsValidated,
  tokenContractIds: { xlmContractId: string; usdcContractId: string },
  creatorPublicKey: string,
): SorobanOperation {
  const amountBigInt = BigInt(Math.floor(params.stakeAmount * 10_000_000));
  const currencyContractId =
    params.currency === "USDC"
      ? tokenContractIds.usdcContractId
      : tokenContractIds.xlmContractId;
  const roundSpeedSeconds = roundSpeedToSeconds(params.roundSpeed);

  const yieldVaultContractId = stellarConfig.rwaVaultContractId;
  const oracleContractId = stellarConfig.oracleContractId;

  if (!yieldVaultContractId) {
    throw new Error("NEXT_PUBLIC_RWA_VAULT_CONTRACT_ID is not configured");
  }
  if (!oracleContractId) {
    throw new Error("NEXT_PUBLIC_ORACLE_CONTRACT_ID is not configured");
  }

  // Encode PoolConfig struct as required by factory contract (#1105)
  // PoolConfig { stake_token, yield_vault, entry_fee, oracle_contract,
  //              min_players, max_players, round_duration, start_deadline, option_count, extra_life_enabled }
  const nowSeconds = Math.floor(Date.now() / 1_000);
  const startDeadlineSeconds = params.startDeadlineSeconds ?? 86_400;
  const startDeadline = BigInt(nowSeconds + startDeadlineSeconds);
  const poolConfig = nativeToScVal({
    stake_token: currencyContractId,
    yield_vault: yieldVaultContractId,
    entry_fee: amountBigInt,
    oracle_contract: oracleContractId,
    min_players: 2,
    max_players: params.arenaCapacity,
    round_duration: BigInt(roundSpeedSeconds),
    start_deadline: startDeadline,
    option_count: params.optionCount,
    extra_life_enabled: params.extraLifeEnabled,
  }, { type: "PoolConfig" });

  // Factory.create_pool(host: Address, config: PoolConfig, metadata_hash: BytesN<32>)
  // host is the pool creator's wallet address
  const hostAddress = encodeAddress(creatorPublicKey);
  const metadataHash = params.metadataHash ?? new Uint8Array(32);

  return factory.call(
    "create_pool",
    hostAddress,
    poolConfig,
    encodeBytes32(metadataHash),
  );
}

export function buildStakeCallOperation(
  stakingContract: Contract,
  amountStroops: bigint,
  stakerPublicKey: string,
): SorobanOperation {
  return stakingContract.call(
    "stake",
    encodeAddress(stakerPublicKey),
    encodeAmount(amountStroops),
  );
}

export function buildUnstakeCallOperation(
  stakingContract: Contract,
  sharesStroops: bigint,
  stakerPublicKey: string,
): SorobanOperation {
  return stakingContract.call(
    "unstake",
    encodeAddress(stakerPublicKey),
    encodeAmount(sharesStroops),
  );
}

export function buildJoinCallOperation(
  poolContract: Contract,
  playerPublicKey: string,
): SorobanOperation {
  return poolContract.call("join_arena", encodeAddress(playerPublicKey));
}

/**
 * Sponsored entry (#1715): matches `join_arena_for(payer, player)` in
 * `contract/arena/src/lib.rs`. Both addresses are passed explicitly so the
 * wallet signing the envelope can be the payer while the seat belongs to the
 * recipient.
 */
export function buildJoinForCallOperation(
  poolContract: Contract,
  payerPublicKey: string,
  playerPublicKey: string,
): SorobanOperation {
  return poolContract.call(
    "join_arena_for",
    encodeAddress(payerPublicKey),
    encodeAddress(playerPublicKey),
  );
}

/**
 * Leave an arena lobby before the first round with a full refund (#1580).
 * Matches `contract/arena/src/lib.rs`'s `leave_arena(player)`.
 */
export function buildLeaveArenaCallOperation(
  poolContract: Contract,
  playerPublicKey: string,
): SorobanOperation {
  return poolContract.call("leave_arena", encodeAddress(playerPublicKey));
}

/**
 * Commit phase (#1137): submit a blinded commitment
 * (`SHA256([choice_byte] ++ salt_32_bytes)`) without revealing the choice.
 * Matches `contract/arena/src/lib.rs`'s `submit_commitment(player, commitment)`.
 */
export function buildSubmitCommitmentOperation(
  poolContract: Contract,
  playerPublicKey: string,
  commitment: Uint8Array,
): SorobanOperation {
  return poolContract.call(
    "submit_commitment",
    encodeAddress(playerPublicKey),
    encodeBytes32(commitment),
  );
}

/**
 * Reveal phase (#1137): reveal the choice + salt committed earlier so the
 * contract can verify it against the stored commitment hash. Matches
 * `contract/arena/src/lib.rs`'s `reveal_choice(player, choice, salt)`.
 */
export function buildRevealChoiceOperation(
  poolContract: Contract,
  playerPublicKey: string,
  choice: "Heads" | "Tails" | "Option3",
  salt: Uint8Array,
): SorobanOperation {
  return poolContract.call(
    "reveal_choice",
    encodeAddress(playerPublicKey),
    encodeChoice(choice),
    encodeBytes32(salt),
  );
}

export function buildClaimCallOperation(
  poolContract: Contract,
  winnerPublicKey: string,
): SorobanOperation {
  return poolContract.call("claim", encodeAddress(winnerPublicKey));
}

function decodePlanHex(value: string, field: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) {
    throw new Error(`Command plan ${field} must be an even-length hexadecimal string`);
  }
  return Uint8Array.from(value.match(/.{2}/g)!, (byte) => Number.parseInt(byte, 16));
}

function decodePlanAmount(value: string): bigint {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error("Command plan atomic amount must be a positive integer string");
  }
  return BigInt(value);
}

/** SDK adapter: translates a domain plan into one Soroban operation. */
export function buildArenaOperationFromPlan(
  poolContract: Contract,
  plan: ArenaCommandPlan,
): SorobanOperation {
  if (!Number.isFinite(Date.parse(plan.expiresAt)) || Date.parse(plan.expiresAt) <= Date.now()) {
    throw new Error("Arena command plan has expired");
  }
  switch (plan.call.name) {
    case "join_arena":
      return buildJoinCallOperation(poolContract, plan.actor);
    case "join_arena_for":
      return buildJoinForCallOperation(poolContract, plan.call.payer, plan.call.player);
    case "submit_commitment":
      return buildSubmitCommitmentOperation(
        poolContract,
        plan.actor,
        decodePlanHex(plan.call.commitmentHex, "commitmentHex"),
      );
    case "reveal_choice":
      return buildRevealChoiceOperation(
        poolContract,
        plan.actor,
        plan.call.choice,
        decodePlanHex(plan.call.saltHex, "saltHex"),
      );
    case "claim":
      return buildClaimCallOperation(poolContract, plan.actor);
    case "stake":
      return buildStakeCallOperation(poolContract, decodePlanAmount(plan.call.amountAtomic), plan.actor);
    case "unstake":
      return buildUnstakeCallOperation(poolContract, decodePlanAmount(plan.call.amountAtomic), plan.actor);
  }
}

export function buildGetArenaStateCallOperation(
  arenaContract: Contract,
): SorobanOperation {
  return arenaContract.call("get_arena_state");
}


/** RWA adapter `config()` read: the vault's stake token and oracle (#1634). */
export function buildGetVaultConfigCallOperation(vaultContract: Contract): SorobanOperation {
  return vaultContract.call("config");
}

export function buildGetPlayerStatusCallOperation(
  arenaContract: Contract,
  playerPublicKey: string,
): SorobanOperation {
  return arenaContract.call("get_player_status", encodeAddress(playerPublicKey));
}

export function buildGetFullStateCallOperation(
  arenaContract: Contract,
  userPublicKey: string,
): SorobanOperation {
  return arenaContract.call(
    "get_full_state",
    encodeAddress(userPublicKey),
  );
}
