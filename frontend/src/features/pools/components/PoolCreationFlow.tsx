"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Modal } from "@/components/ui/Modal";
import { apiClient } from "@/shared/lib/api/client";
import { useWallet } from "@/features/wallet/hooks/useWallet";
import { TransactionModal } from "@/components/modals/TransactionModal";
import {
  evaluateSigningRequest,
  type DecodedEnvelope,
  type SigningPolicyError,
} from "@/shared/lib/security/policy";
import { buildCreatePoolTransaction, submitSignedTransaction, NETWORK_PASSPHRASE } from "@/shared/lib/stellar/stellar-transactions";
import { useTransactionIntent } from "@/shared/lib/hooks/useTransactionIntent";
import {
  formatCurrencyInput,
  sanitizeNumericInput,
  type Currency,
} from "@/shared/lib/form-validation";
import {
  estimateCreatePoolFee,
  formatFeeDisplay,
  formatTotalCostDisplay,
} from "@/shared/lib/stellar/stellar-fees";
import {
  poolSchema,
  MIN_CAPACITY,
  MAX_CAPACITY,
  MIN_STAKE,
  type RoundSpeed,
} from "@/features/pools/model/pool-schema";
import {
  loadPoolDraft,
  savePoolDraft,
  clearPoolDraft,
} from "@/features/pools/model/pool-draft";
import { usePoolCompatibility } from "@/features/pools/model/usePoolCompatibility";
import { TemplatePanel } from "@/features/pools/components/TemplatePanel";
import type { TemplateFormValues } from "@/features/pools/model/arena-templates";
import { useRegistryLifecycle } from "@/features/pools/model/useRegistryLifecycle";
import { creatorLifecycleWarning } from "@/shared/lib/stellar/registry-lifecycle";
import { POOL_TOKEN_IDS } from "@/shared/lib/stellar/stellar-transactions";
import { stellarConfig } from "@/shared/config/stellarConfig";
import {
  recordRematchArena,
  toRematchFormPrefill,
  type RematchConfig,
} from "@/features/pools/model/rematch-config";
import { usePoolCreationFlow } from "@/features/pools/model/usePoolCreationFlow";
import { PoolCreationReviewStep } from "@/features/pools/components/PoolCreationReviewStep";

const ALL_CURRENCIES: Currency[] = ["USDC", "XLM"];

interface PoolCreationModalProps {
  isOpen: boolean;
  onClose: () => void;
  onInitialize?: (data: PoolCreationData) => void;
  challengedSurvivor?: {
    agentId: string;
    rank: number;
  };
  /** Canonical prefill for a rematch, fetched from the source arena (#1572). */
  rematch?: RematchConfig | null;
}

interface PoolCreationData {
  stakeAmount: number;
  currency: Currency;
  roundSpeed: RoundSpeed;
  arenaCapacity: number;
  optionCount: 2 | 3;
  extraLifeEnabled: boolean;
}

export function PoolCreationModal({
  isOpen,
  onClose,
  onInitialize,
  challengedSurvivor,
  rematch,
}: PoolCreationModalProps) {
  const flow = usePoolCreationFlow(isOpen);
  const [stakeAmountInput, setStakeAmountInput] = useState("100");
  const [currency, setCurrency] = useState<Currency>("USDC");
  const [roundSpeed, setRoundSpeed] = useState<RoundSpeed>("1M");
  const [arenaCapacity, setArenaCapacity] = useState(50);
  const [optionCount, setOptionCount] = useState<2 | 3>(2);
  const [extraLifeEnabled, setExtraLifeEnabled] = useState(false);

  const [stakeError, setStakeError] = useState<string>("");
  const [capacityError, setCapacityError] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [whitelistState, setWhitelistState] = useState<"unknown" | "checking" | "allowed" | "required">("unknown");
  const [isFormValid, setIsFormValid] = useState(false);
  const [isDeploying, setIsDeploying] = useState(false);
  const [draftRestored, setDraftRestored] = useState(false);
  // #1689: the template list is a panel over the form. Applying a template
  // only prefills the fields — the validation, the transaction preview and
  // the balance/trustline checks all still run afterwards.
  const [showTemplates, setShowTemplates] = useState(false);
  const rematchPrefill = rematch ? toRematchFormPrefill(rematch) : null;
  // Suppresses exactly the next run of the draft-save effect below, so a
  // programmatic field reset (restoring a saved draft, or discarding one)
  // doesn't get immediately echoed straight back out to localStorage as if
  // the user had just edited the form.
  const suppressNextDraftSaveRef = useRef(false);

  const stakeInputRef = useRef<HTMLInputElement>(null);
  const stakeErrorRef = useRef<HTMLDivElement>(null);
  const capacityErrorRef = useRef<HTMLDivElement>(null);

  const [estimatedFee] = useState(estimateCreatePoolFee());

  const { isConnected, address, connect, signTransaction, balance, isLoadingBalance } = useWallet();

  // #1634: offer only currencies the configured yield vault holds. While the
  // vault read is pending or unavailable every currency stays selectable;
  // buildCreatePoolTransaction re-checks before anything is signed.
  const compatibility = usePoolCompatibility(isOpen);
  const offeredCurrencies = compatibility.currencies ?? ALL_CURRENCIES;
  const noCompatibleCurrency = compatibility.status === "ready" && offeredCurrencies.length === 0;

  // #1688: the factory refuses new arenas on a deprecated or withdrawn
  // integration. The lifecycle is read while the form is open and the
  // creator is told before they sign, not after the transaction is rejected.
  const registryLifecycle = useRegistryLifecycle({
    enabled: isOpen,
    token: POOL_TOKEN_IDS[currency],
    vault: stellarConfig.rwaVaultContractId,
    oracle: stellarConfig.oracleContractId,
  });
  const lifecycleWarning = creatorLifecycleWarning(
    registryLifecycle,
    {
      token: POOL_TOKEN_IDS[currency],
      vault: stellarConfig.rwaVaultContractId,
      oracle: stellarConfig.oracleContractId,
    },
    { token: currency },
  );
  const { runTrackedTransaction } = useTransactionIntent();
  const [showTxModal, setShowTxModal] = useState(false);
  const [txDetails, setTxDetails] = useState<{ label: string; value: string | number }[]>([]);

  const stakeAmount = parseFloat(stakeAmountInput) || 0;
  const totalPotentialPool = stakeAmount * arenaCapacity;
  const dynamicYield = 8.42;
  const minorityWinCap = 14.5;

  useEffect(() => {
    if (!isOpen || !isConnected || !address) return;
    let cancelled = false;
    setWhitelistState("checking");
    apiClient
      .get<{ isWhitelisted?: boolean }>("/api/whitelist/status")
      .then((data) => {
        if (!cancelled) setWhitelistState(data.isWhitelisted ? "allowed" : "required");
      })
      .catch(() => { if (!cancelled) setWhitelistState("unknown"); });
    return () => { cancelled = true; };
  }, [isOpen, isConnected, address]);

  const getMaxStake = useCallback(() => {
    if (!isConnected) return Infinity;
    const rawBalance = currency === "XLM" ? balance.xlm : balance.usdc;
    // For XLM, subtract the estimated network fee to ensure sufficient balance (#1332)
    if (currency === "XLM") {
      return Math.max(0, rawBalance - estimatedFee);
    }
    return rawBalance;
  }, [isConnected, currency, balance, estimatedFee]);

  const validateForm = useCallback(() => {
    const numericStake = parseFloat(stakeAmountInput);
    const maxStake = getMaxStake();

    const result = poolSchema.safeParse({
      stakeAmount: stakeAmountInput,
      currency,
      roundSpeed,
      arenaCapacity,
    });

    let capacityErr = "";
    let stakeErr = "";

    if (!result.success) {
      for (const issue of result.error.issues) {
        if (issue.path[0] === "arenaCapacity") {
          capacityErr = issue.message;
        }
        if (issue.path[0] === "stakeAmount") {
          stakeErr = issue.message;
        }
      }
    }

    if (!stakeErr && numericStake < MIN_STAKE) {
      stakeErr = `Minimum stake is ${MIN_STAKE} ${currency}`;
    }

    if (!stakeErr && numericStake > maxStake) {
      stakeErr = `Insufficient balance. Maximum: ${maxStake.toFixed(currency === "USDC" ? 2 : 7)} ${currency}`;
    }

    setStakeError(stakeErr);
    setCapacityError(capacityErr);

    if (stakeErr && stakeErrorRef.current) {
      stakeErrorRef.current.focus();
    }
    if (capacityErr && capacityErrorRef.current) {
      capacityErrorRef.current.focus();
    }

    return result.success && !stakeErr && numericStake > 0;
  }, [stakeAmountInput, currency, roundSpeed, arenaCapacity, getMaxStake]);

  useEffect(() => {
    const valid = validateForm();
    setIsFormValid(valid);
  }, [stakeAmountInput, currency, roundSpeed, arenaCapacity, validateForm]);

  // Reset form when modal closes
  useEffect(() => {
    if (!isOpen) {
      setStakeAmountInput("100");
      setStakeError("");
      setCapacityError("");
      setIsFormValid(false);
      setRoundSpeed("1M");
      setArenaCapacity(50);
      setOptionCount(2);
      setExtraLifeEnabled(false);
      setIsDeploying(false);
      setDraftRestored(false);
    }
  }, [isOpen]);

  // Restore a persisted draft when the modal opens (#1405). Runs after the
  // reset-on-close effect above has already put fields back at their
  // defaults, so a valid draft simply overwrites those defaults; an
  // incompatible/absent draft (loadPoolDraft returns null, e.g. wrong
  // POOL_DRAFT_VERSION) leaves the defaults untouched.
  useEffect(() => {
    if (!isOpen) return;
    suppressNextDraftSaveRef.current = true;
    if (rematchPrefill) {
      // A rematch prefill is authoritative: it comes from the source arena's
      // on-chain config, so it must not be shadowed by a stale local draft.
      clearPoolDraft();
      setStakeAmountInput(rematchPrefill.stakeAmountInput);
      if (rematchPrefill.currency) setCurrency(rematchPrefill.currency);
      setRoundSpeed(rematchPrefill.roundSpeed);
      setArenaCapacity(rematchPrefill.arenaCapacity);
      setOptionCount(2);
      setExtraLifeEnabled(false);
      setDraftRestored(false);
      return;
    }
    const draft = loadPoolDraft();
    if (draft) {
      setStakeAmountInput(draft.stakeAmountInput);
      setCurrency(draft.currency);
      setRoundSpeed(draft.roundSpeed);
      setArenaCapacity(draft.arenaCapacity);
      setOptionCount(draft.optionCount);
      setExtraLifeEnabled(draft.extraLifeEnabled ?? false);
      setDraftRestored(true);
    }
    // rematchPrefill is derived from `rematch`; re-running on its identity is
    // enough and avoids depending on the whole object in the effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, rematch?.arenaId]);

  // Persist the in-progress draft on every field change while the modal is
  // open, skipping the run that immediately follows a restore or discard
  // (see suppressNextDraftSaveRef) so those don't instantly re-save.
  useEffect(() => {
    if (!isOpen) return;
    if (suppressNextDraftSaveRef.current) {
      suppressNextDraftSaveRef.current = false;
      return;
    }
    savePoolDraft({ stakeAmountInput, currency, roundSpeed, arenaCapacity, optionCount, extraLifeEnabled });
  }, [isOpen, stakeAmountInput, currency, roundSpeed, arenaCapacity, optionCount, extraLifeEnabled]);

  const handleDiscardDraft = () => {
    // Resetting fields below triggers the save effect on the next render;
    // suppress that one save so clearing isn't immediately undone by a
    // fresh "100/USDC/1M/50" draft (mirrors the restore-effect guard above).
    suppressNextDraftSaveRef.current = true;
    clearPoolDraft();
    setStakeAmountInput("100");
    setCurrency("USDC");
    setRoundSpeed("1M");
    setArenaCapacity(50);
    setOptionCount(2);
    setExtraLifeEnabled(false);
    setDraftRestored(false);
  };

  // Handle stake amount input change
  const handleStakeAmountChange = (value: string) => {
    const sanitized = sanitizeNumericInput(value);
    const formatted = formatCurrencyInput(sanitized, currency);
    setStakeAmountInput(formatted);
  };

  // Handle currency change
  const handleCurrencyChange = (newCurrency: Currency) => {
    setCurrency(newCurrency);
    // Reformat the input for the new currency's precision
    if (stakeAmountInput) {
      const formatted = formatCurrencyInput(stakeAmountInput, newCurrency);
      setStakeAmountInput(formatted);
    }
  };

  // A restored draft or the default may name a currency the vault cannot
  // back; move the selection to one it can (#1634).
  useEffect(() => {
    if (compatibility.status !== "ready") return;
    const [firstCompatible] = compatibility.currencies;
    if (firstCompatible && !compatibility.currencies.includes(currency)) {
      handleCurrencyChange(firstCompatible);
    }
    // handleCurrencyChange is recreated every render; the selection only
    // needs re-checking when the compatible set or the currency changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compatibility, currency]);

  const handleDecreaseCapacity = () => {
    setArenaCapacity((prev) => Math.max(MIN_CAPACITY, prev - 10));
  };

  const handleIncreaseCapacity = () => {
    setArenaCapacity((prev) => Math.min(MAX_CAPACITY, prev + 10));
  };

  // Check if capacity buttons should be disabled
  const isDecreaseDisabled = arenaCapacity <= MIN_CAPACITY;
  const isIncreaseDisabled = arenaCapacity >= MAX_CAPACITY;

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        size="lg"
        position="center"
        ariaLabel="Pool Creation"
        className="max-w-250! bg-background-dark! rounded-none! border-3 border-black"
      >
        <div className="p-6 lg:p-8 font-display relative">
          <button
            type="button"
            onClick={onClose}
            className="absolute top-6 right-6 lg:top-8 lg:right-8 size-10 flex items-center justify-center text-white hover:text-primary border-2 border-white/20 hover:border-primary transition-colors z-10"
            aria-label="Close modal"
          >
            <span className="material-symbols-outlined text-2xl">close</span>
          </button>

          <div className="mb-8">
            <h2 className="text-4xl lg:text-5xl font-black tracking-tighter uppercase leading-none mb-2 italic text-white">
              {challengedSurvivor ? "Challenge Initiated" : "Pool Creation"}
            </h2>
            <div className="bg-primary h-2 w-40 mb-4 border-b-2 border-black" />
            <p className="text-base font-medium text-slate-400 uppercase tracking-widest">
              {challengedSurvivor
                ? `Challenging Agent ${challengedSurvivor.agentId.charAt(0)}...${challengedSurvivor.agentId.slice(-4)} (Rank #${challengedSurvivor.rank})`
                : "Deploy new arena instance to Soroban network"}
            </p>
          </div>

          {rematch && (
            <div
              role="status"
              className="mb-6 border-2 border-primary bg-primary/10 p-3 text-sm font-bold text-primary"
            >
              <p className="uppercase tracking-wide">
                Rematch of {rematch.arenaId.slice(0, 6)}…{rematch.arenaId.slice(-4)}
              </p>
              <p className="mt-1 text-xs font-medium normal-case text-slate-300">
                {rematch.isPriorParticipant
                  ? "You played the previous arena. Its stake, round speed and capacity are prefilled from chain."
                  : "Prefilled from the previous arena's on-chain configuration."}
              </p>
            </div>
          )}

          {draftRestored && (
            <div
              role="status"
              className="mb-6 flex items-center justify-between gap-4 bg-primary/10 border-2 border-primary/40 p-3 text-sm font-bold text-primary"
            >
              <span>Restored your unsaved draft from a previous session.</span>
              <button
                type="button"
                onClick={handleDiscardDraft}
                className="uppercase underline decoration-2 underline-offset-2 hover:text-white transition-colors shrink-0"
              >
                Discard draft
              </button>
            </div>
          )}

          {isConnected && whitelistState === "required" && (
            <div className="mb-6 border-2 border-primary bg-primary/10 p-4 text-sm font-bold text-primary" role="status">
              <p className="uppercase">Host access approval required before pool creation.</p>
              <a className="mt-2 inline-block underline" href="/dashboard/host-whitelist">Submit a whitelist application</a>
            </div>
          )}

          <div className="grid grid-cols-12 gap-6">
            <div className="col-span-12 lg:col-span-5 flex flex-col gap-5">
              <section className="bg-[#1e293b] border-3 border-black p-5 shadow-[4px_4px_0px_0px_#000]">
                <div className="flex items-center gap-2 mb-5">
                  <span className="material-symbols-outlined text-primary">payments</span>
                  <h3 className="text-lg font-black uppercase tracking-tight text-white">
                    Stake Amount
                  </h3>
                </div>
                <div className="flex gap-0 border-3 border-black bg-background-dark">
                  <input
                    ref={stakeInputRef}
                    type="text"
                    value={stakeAmountInput}
                    onChange={(e) => handleStakeAmountChange(e.target.value)}
                    className="w-full bg-transparent border-none text-3xl font-black p-4 focus:ring-0 focus:outline-none text-primary placeholder:text-slate-700"
                    placeholder="0.00"
                    aria-label="Stake amount"
                    aria-invalid={!!stakeError}
                    aria-describedby={stakeError ? "stake-error" : undefined}
                  />
                  <select
                    value={currency}
                    onChange={(e) => handleCurrencyChange(e.target.value as Currency)}
                    className="bg-primary text-black border-l-3 border-black font-black text-lg px-4 appearance-none cursor-pointer focus:ring-0 focus:outline-none"
                    aria-label="Currency selection"
                  >
                    {offeredCurrencies.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Balance display */}
                {isConnected && (
                  <div className="mt-3 text-sm font-bold text-slate-400">
                    {isLoadingBalance ? (
                      <span className="flex items-center gap-2">
                        <span className="material-symbols-outlined text-sm animate-spin">cached</span>
                        Loading balance...
                      </span>
                    ) : (
                      <span>
                        Balance: {currency === "XLM" ? balance.xlm.toFixed(7) : balance.usdc.toFixed(2)} {currency}
                      </span>
                    )}
                  </div>
                )}

                {noCompatibleCurrency && (
                  <div
                    className="mt-3 text-sm font-bold text-red-500 flex items-start gap-2"
                    role="alert"
                  >
                    <span className="material-symbols-outlined text-base">error</span>
                    <span>
                      The yield vault does not support any available currency with the configured
                      oracle. Pool creation is unavailable until the deployment is fixed.
                    </span>
                  </div>
                )}

                {/* Error message */}
                {stakeError && (
                  <div
                    ref={stakeErrorRef}
                    id="stake-error"
                    tabIndex={-1} // Make focusable for screen readers
                    className="mt-3 text-sm font-bold text-red-500 flex items-start gap-2 outline-none"
                    role="alert"
                    aria-live="polite"
                  >
                    <span className="material-symbols-outlined text-base">error</span>
                    <span>{stakeError}</span>
                  </div>
                )}
              </section>
              <section className="bg-[#1e293b] border-3 border-black p-5 shadow-[4px_4px_0px_0px_#000]">
                <h3 className="text-lg font-black uppercase tracking-tight text-white mb-3">Arena choices</h3>
                <div className="grid grid-cols-2 gap-3">
                  {([2, 3] as const).map((count) => (
                    <button key={count} type="button" aria-pressed={optionCount === count}
                      onClick={() => setOptionCount(count)}
                      className={`border-3 border-black py-3 font-black transition-all ${optionCount === count ? "bg-primary text-black" : "bg-background-dark text-white hover:bg-primary hover:text-black"}`}>
                      {count === 2 ? "2 options" : "3 options"}
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-xs text-slate-400">The least-selected revealed choice survives. Tied least-used choices all survive; unused choices are ignored.</p>
                <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl border border-white/10 bg-background-dark p-3 text-sm text-white">
                  <input type="checkbox" checked={extraLifeEnabled} onChange={(event) => setExtraLifeEnabled(event.target.checked)} className="mt-1 accent-primary" />
                  <span><strong className="block">One-time extra life</strong><span className="text-xs text-slate-400">Each player can survive their first elimination once. The arena records its use on-chain.</span></span>
                </label>
              </section>

              <section className="bg-[#1e293b] border-3 border-black p-5 shadow-[4px_4px_0px_0px_#000]">
                <div className="flex items-center gap-2 mb-5">
                  <span className="material-symbols-outlined text-primary">timer</span>
                  <h3 className="text-lg font-black uppercase tracking-tight text-white">
                    Round Speed
                  </h3>
                </div>
                <div className="grid grid-cols-3 gap-3">
                  {(["30S", "1M", "5M"] as RoundSpeed[]).map((speed) => (
                    <button
                      key={speed}
                      type="button"
                      onClick={() => setRoundSpeed(speed)}
                      className={`border-3 border-black py-3 font-black text-lg transition-all ${
                        roundSpeed === speed
                          ? "bg-primary text-black"
                          : "bg-background-dark text-white hover:bg-primary hover:text-black"
                      }`}
                    >
                      {speed}
                    </button>
                  ))}
                </div>
              </section>

              <section className="bg-[#1e293b] border-3 border-black p-5 shadow-[4px_4px_0px_0px_#000]">
                <div className="flex items-center gap-2 mb-5">
                  <span className="material-symbols-outlined text-primary">groups</span>
                  <h3 className="text-lg font-black uppercase tracking-tight text-white">
                    Arena Capacity
                  </h3>
                </div>
                <div className="flex items-center justify-between border-3 border-black bg-background-dark p-2">
                  <button
                    type="button"
                    onClick={handleDecreaseCapacity}
                    disabled={isDecreaseDisabled}
                    className="size-10 bg-slate-800 border-2 border-black flex items-center justify-center font-black text-xl text-white hover:bg-primary hover:text-black transition-all disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-slate-800 disabled:hover:text-white"
                    aria-label="Decrease arena capacity"
                  >
                    -
                  </button>
                  <div className="text-3xl font-black text-white" aria-label="Arena capacity">{arenaCapacity}</div>
                  <button
                    type="button"
                    onClick={handleIncreaseCapacity}
                    disabled={isIncreaseDisabled}
                    className="size-10 bg-slate-800 border-2 border-black flex items-center justify-center font-black text-xl text-white hover:bg-primary hover:text-black transition-all disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-slate-800 disabled:hover:text-white"
                    aria-label="Increase arena capacity"
                  >
                    +
                  </button>
                </div>
                <div className="mt-3 flex justify-between text-xs font-bold uppercase text-slate-500">
                  <span className={isDecreaseDisabled ? "text-primary" : ""}>Min: {MIN_CAPACITY}</span>
                  <span className={isIncreaseDisabled ? "text-primary" : ""}>Max: {MAX_CAPACITY}</span>
                </div>

                {capacityError && (
                  <div
                    ref={capacityErrorRef}
                    id="capacity-error"
                    tabIndex={-1}
                    className="mt-3 text-sm font-bold text-red-500 flex items-start gap-2 outline-none"
                    role="alert"
                    aria-live="polite"
                  >
                    <span className="material-symbols-outlined text-base">error</span>
                    <span>{capacityError}</span>
                  </div>
                )}
              </section>
            </div>

            <div className="col-span-12 lg:col-span-7">
              <div className="h-full bg-primary border-3 border-black p-6 text-black shadow-[4px_4px_0px_0px_#000] relative overflow-hidden">
                <div className="absolute top-0 right-0 p-4">
                  <span className="material-symbols-outlined text-7xl opacity-10 font-bold select-none">
                    security
                  </span>
                </div>

                <div className="relative z-10 h-full flex flex-col">
                  <div className="flex justify-between items-start mb-8">
                    <div>
                      <h3 className="text-3xl font-black uppercase italic leading-none">
                        Pool Specs
                      </h3>
                      <p className="font-bold text-xs tracking-widest mt-1 opacity-70">
                        LIVE PROJECTED DATA
                      </p>
                    </div>
                    <div className="bg-black text-primary px-3 py-1 font-black text-xs border-2 border-black">
                      ACTIVE_TERMINAL
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-6 grow">
                    <div>
                      <p className="text-xs font-black uppercase tracking-widest mb-2">
                        Dynamic RWA Yield (APY)
                      </p>
                      <div className="text-6xl font-black leading-none tracking-tighter">
                        {dynamicYield}
                        <span className="text-3xl italic">%</span>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-4">
                      <div className="border-t-3 border-black pt-3">
                        <p className="text-xs font-black uppercase tracking-widest mb-1 opacity-70">
                          Total Potential Pool
                        </p>
                        <p className="text-2xl font-black">
                          ${totalPotentialPool.toLocaleString("en-US", { minimumFractionDigits: 2 })}
                        </p>
                      </div>
                      <div className="border-t-3 border-black pt-3">
                        <p className="text-xs font-black uppercase tracking-widest mb-1 opacity-70">
                          Minority-Win Cap
                        </p>
                        <p className="text-2xl font-black">X {minorityWinCap}</p>
                      </div>
                    </div>

                    <div className="mt-auto pt-4">
                      <div className="bg-black/10 border-2 border-black/20 p-3 italic text-sm font-medium">
                        <span className="font-black">TACTICAL NOTE:</span> RWA yields are
                        generated via automated Soroban-anchored Treasury vaults. Rewards are
                        distributed to the final survivors of the arena.
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {lifecycleWarning && (
              <div className="col-span-12 mt-4 rounded-2xl border border-amber-400/40 bg-amber-950/40 p-4 text-sm text-amber-200">
                <p className="font-semibold uppercase tracking-[0.2em]">Integration deprecated</p>
                <p className="mt-1">{lifecycleWarning}</p>
              </div>
            )}

            <div className="col-span-12 mt-4">
              <button
                type="button"
                onClick={() => setShowTemplates((open) => !open)}
                className="rounded-xl border-2 border-black bg-[#1e293b] px-4 py-2 text-[11px] font-black uppercase tracking-[0.2em] text-white"
              >
                {showTemplates ? "Hide templates" : "Templates"}
              </button>
            </div>

            {showTemplates && (
              <div className="col-span-12">
                <TemplatePanel
                  isOpen={showTemplates}
                  onClose={() => setShowTemplates(false)}
                    currentValues={{ stakeAmountInput, currency, roundSpeed, arenaCapacity, optionCount, extraLifeEnabled }}
                  onApply={(values: TemplateFormValues) => {
                    setStakeAmountInput(values.stakeAmountInput);
                    setCurrency(values.currency);
                    setRoundSpeed(values.roundSpeed);
                    setArenaCapacity(values.arenaCapacity);
                    setOptionCount(values.optionCount ?? 2);
                    setExtraLifeEnabled(values.extraLifeEnabled ?? false);
                    setShowTemplates(false);
                  }}
                />
              </div>
            )}

            {flow.step === "review" && (
              <PoolCreationReviewStep
                stakeAmount={stakeAmount}
                currency={currency}
                roundSpeed={roundSpeed}
                arenaCapacity={arenaCapacity}
                optionCount={optionCount}
                extraLifeEnabled={extraLifeEnabled}
                onEdit={flow.edit}
              />
            )}

            <div className="col-span-12 mt-4">
              {/* Fee and Total Cost Display */}
              {isConnected && isFormValid && (
                <div className="mb-4 bg-[#1e293b] border-3 border-black p-4 space-y-2">
                  <div className="flex justify-between items-center text-sm font-bold">
                    <span className="text-slate-400 uppercase tracking-wide">Estimated Network Fee:</span>
                    <span className="text-white">{formatFeeDisplay(estimatedFee)}</span>
                  </div>
                  <div className="flex justify-between items-center text-base font-black border-t-2 border-white/10 pt-2">
                    <span className="text-primary uppercase tracking-wide">Total Cost:</span>
                    <span className="text-primary">{formatTotalCostDisplay(stakeAmount, currency, estimatedFee)}</span>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={async () => {
                  if (!isConnected) {
                    await connect();
                  } else if (isFormValid && !noCompatibleCurrency && !lifecycleWarning && flow.step === "configure") {
                    flow.review();
                  } else if (isFormValid && !noCompatibleCurrency && !lifecycleWarning && flow.step === "review") {
                    setTxDetails([
                      { label: "Operation", value: "Create Pool" },
                      { label: "Stake Amount", value: `${stakeAmount} ${currency}` },
                      { label: "Round Speed", value: roundSpeed },
                      { label: "Capacity", value: arenaCapacity },
              { label: "Choices", value: optionCount },
              { label: "Extra life", value: extraLifeEnabled ? "One per player" : "Off" },
                      { label: "Network Fee", value: formatFeeDisplay(estimatedFee) },
                      { label: "Network", value: "Soroban Testnet" },
                      ...(rematch
                        ? [{ label: "Rematch Of", value: rematch.arenaId }]
                        : []),
                    ]);
                    setShowTxModal(true);
                  }
                }}
                disabled={isConnected && (!isFormValid || noCompatibleCurrency || Boolean(lifecycleWarning) || whitelistState === "checking" || whitelistState === "required")}
                className="w-full bg-primary text-black border-3 border-black py-6 text-2xl lg:text-3xl font-black uppercase italic tracking-tighter shadow-[4px_4px_0px_0px_#000] hover:translate-x-1 hover:translate-y-1 hover:shadow-none transition-all flex items-center justify-center gap-3 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:translate-x-0 disabled:hover:translate-y-0 disabled:hover:shadow-[4px_4px_0px_0px_#000]"
                aria-label={isConnected ? "Initialize arena" : "Connect wallet"}
              >
                {isConnected ? (flow.step === "review" ? "Review & Deploy" : "Initialize Arena") : "Connect Wallet"}
                <span className={`material-symbols-outlined text-3xl ${isDeploying ? "animate-spin" : ""}`}>
                  {isConnected ? (isDeploying ? "cached" : "rocket_launch") : "account_balance_wallet"}
                </span>
              </button>

              {/* Validation hint when the form is invalid or an integration is deprecated */}
              {isConnected && lifecycleWarning && (
                <div className="mt-3 text-sm font-bold text-amber-300 text-center">
                  {lifecycleWarning}
                </div>
              )}

              {isConnected && !isFormValid && (
                <div className="mt-3 text-sm font-bold text-slate-500 text-center">
                  Please correct the errors above to continue
                </div>
              )}

              <div className="mt-4 flex justify-center items-center gap-6 text-slate-500 font-bold text-xs uppercase tracking-widest flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="size-2 bg-primary" /> Soroban Network
                </div>
                <div className="flex items-center gap-2">
                  <span className="size-2 bg-primary" /> Smart Contract V2.4
                </div>
                <div className="flex items-center gap-2">
                  <span className="size-2 bg-primary" /> Yield Verified
                </div>
              </div>
            </div>
          </div>
        </div>
      </Modal>

      <TransactionModal
        isOpen={showTxModal}
        onClose={() => { setShowTxModal(false); flow.reset(); }}
        title="Confirm Pool Creation"
        description="Review transaction details"
        details={txDetails}
        onConfirm={async ({ onSigned }) => {
          if (!address) throw new Error("Wallet disconnected. Please reconnect and try again.");
          flow.sign();
          await runTrackedTransaction({
            kind: "create_pool",
            actionKey: `create_pool:${currency}:${stakeAmount}:${roundSpeed}:${arenaCapacity}:${optionCount}:${extraLifeEnabled}`,
            publicKey: address,
            buildTransaction: () =>
              buildCreatePoolTransaction(address, {
                stakeAmount,
                currency,
                roundSpeed,
                arenaCapacity,
                optionCount,
                extraLifeEnabled,
              }),
            signTransaction,
            submitSignedTransaction,
            networkPassphrase: NETWORK_PASSPHRASE,
            onSigned,
          }).then(({ hash }) => {
            // Persist the rematch linkage only after the factory transaction
            // confirmed; the backend re-verifies the hash on-chain (#1572).
            // Fire-and-forget: the arena exists on-chain either way, and a
            // backend hiccup must not surface as a failed creation.
            if (rematch) {
              void recordRematchArena({
                txHash: hash,
                rematchOf: rematch.arenaId,
                sourceArenaId: rematch.arenaId,
                entryFee: stakeAmount,
                maxPlayers: arenaCapacity,
                stakeToken: currency,
              }).catch(() => {});
            }
          });
          // The pool was created successfully, so the draft no longer
          // represents unsaved work; clear it rather than letting a stale
          // draft resurface on the next Pool Creation open (#1405).
          clearPoolDraft();
          flow.confirm();
          onInitialize?.({
            stakeAmount,
            currency,
            roundSpeed,
            arenaCapacity,
            optionCount,
            extraLifeEnabled,
          });
          setShowTxModal(false);
          onClose();
        }}
        confirmLabel="Sign & Deploy"
      />
    </>
  );
  if (errorMessage) {
    return (
      <div className="mt-3 rounded-2xl border border-red-500/30 bg-red-900/60 p-4 text-sm text-red-300">
        <p className="font-semibold uppercase tracking-[0.2em]">{errorMessage}</p>
      </div>
    );
  }
}
