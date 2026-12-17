import type { Command } from "commander";
import type { Context } from "../context.js";
import { print } from "../output.js";
import { resolveArena } from "./arena.js";
import { listPools } from "./factory.js";
import { ArgumentError } from "../encode.js";

const PUBLIC_KEY = /^G[A-Z2-7]{55}$/;

interface Reserves {
  vault: string;
  total_deposited: string;
  arenas?: Array<{ arena: string; balance: string }>;
  /** total_deposited minus the sum of arena balances; non-zero needs a look. */
  unaccounted?: string;
}

export async function vaultReserves(ctx: Context, opts: { arenas: string[]; reconcile: boolean }): Promise<Reserves> {
  const vault = ctx.contract("vault");
  const total = String(await ctx.ops.read(vault, "vault", "get_total_deposited"));
  const reserves: Reserves = { vault, total_deposited: total };

  let arenas = await Promise.all(opts.arenas.map((id) => resolveArena(ctx, id)));
  if (opts.reconcile) {
    const pools = (await listPools(ctx, { maxPages: 20 })) as Array<{ arena_address: string }>;
    arenas = [...new Set([...arenas, ...pools.map((p) => p.arena_address)])];
  }
  if (arenas.length === 0) return reserves;

  reserves.arenas = await Promise.all(
    arenas.map(async (arena) => ({ arena, balance: String(await ctx.ops.read(vault, "vault", "balance_of", [arena])) })),
  );
  if (opts.reconcile) {
    const held = reserves.arenas.reduce((sum, a) => sum + BigInt(a.balance), 0n);
    reserves.unaccounted = (BigInt(total) - held).toString();
  }
  return reserves;
}

export function registerVault(program: Command, context: () => Context) {
  const vault = program.command("vault").description("RWA vault adapter views and shortfall-reserve operations");

  vault
    .command("reserves")
    .description("Total deposited, per-arena balances, and reconciliation against the factory's arenas")
    .option("--arena <id...>", "arena(s) to show the balance of (contract or pool id)", [])
    .option("--reconcile", "compare the total with every factory arena's balance", false)
    .action(async (opts: { arena: string[]; reconcile: boolean }) => {
      const ctx = context();
      print(await vaultReserves(ctx, { arenas: opts.arena, reconcile: opts.reconcile }), ctx.json);
    });

  // ── #1901: shortfall reserve ────────────────────────────────────────────────

  vault
    .command("shortfall")
    .description("Reserve contract state: funded balance, caps, today's cover usage")
    .action(async () => {
      const ctx = context();
      const reserve = ctx.contract("reserve");
      const read = (method: string) => ctx.ops.read(reserve, "reserve", method);
      const state = await Promise.all([
        read("balance").catch(() => undefined),
        read("caps").catch(() => undefined),
        read("covered_today").catch(() => undefined),
      ]);
      print(
        {
          reserve,
          network: ctx.ops.deployment.network,
          balanceAtomic: state[0] ?? null,
          caps: state[1] ?? null,
          coveredTodayAtomic: state[2] ?? null,
        },
        ctx.json,
      );
    });

  vault
    .command("cover <arena> <amountAtomic>")
    .description("Cover an arena's settlement shortfall from the reserve (#1901). Dry run unless --submit")
    .requiredOption("--caller <address>", "authorized caller (admin or allow-listed keeper) authorizing the cover")
    .action(async (id: string, amountAtomic: string, opts: { caller: string }) => {
      const ctx = context();
      if (!/^\d+$/.test(amountAtomic) || BigInt(amountAtomic) <= 0n) {
        throw new ArgumentError(`amountAtomic must be a positive integer, got "${amountAtomic}"`);
      }
      if (!PUBLIC_KEY.test(opts.caller)) {
        throw new ArgumentError(`--caller must be a Stellar public key (G...), got "${opts.caller}"`);
      }
      const arena = await resolveArena(ctx, id);
      const reserve = ctx.contract("reserve");
      // cover(caller, arena, amount): the mutation is simulated unless
      // --submit is set, so an operator reviews caps and authorization in the
      // report before anything reaches the ledger.
      print(
        await ctx.ops.mutate(reserve, "reserve", "cover", [opts.caller, arena, amountAtomic]),
        ctx.json,
      );
    });
}
