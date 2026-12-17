import type { Command } from "commander";
import type { Context } from "../context.js";
import { print } from "../output.js";
import { readAll } from "../reads.js";

export async function feeRouterStatus(ctx: Context) {
  const router = ctx.contract("feeRouter");
  const read = (method: string) => ctx.ops.read(router, "feeRouter", method);
  return {
    fee_router: router,
    network: ctx.ops.deployment.network,
    ...(await readAll({
      version: () => read("version"),
      storage_version: () => read("storage_version"),
      paused: () => read("is_paused"),
      pending_upgrade: () => read("pending_upgrade"),
      admin: () => read("admin"),
      treasury: () => read("treasury"),
      staking_contract: () => read("staking_contract"),
      staking_share_bps: () => read("staking_share_bps"),
      reserve_share_bps: () => read("reserve_share_bps"),
      jackpot_share_bps: () => read("jackpot_share_bps"),
    })),
  };
}

/** Fee router lifecycle (#1887). Mutations are dry runs unless --submit. */
export function registerFeeRouter(program: Command, context: () => Context) {
  const router = program.command("fee-router").description("Inspect, pause and upgrade the fee router");

  router
    .command("status")
    .description("Versions, pause flag, pending upgrade and routing configuration")
    .action(async () => {
      const ctx = context();
      print(await feeRouterStatus(ctx), ctx.json);
    });

  const mutation = (usage: string, method: string, description: string) =>
    router
      .command(usage)
      .description(`${description} (admin). Dry run unless --submit`)
      .action(async (wasmHash: unknown) => {
        const ctx = context();
        // Commands without an argument get commander's options object here.
        const args = typeof wasmHash === "string" ? [wasmHash] : [];
        print(await ctx.ops.mutate(ctx.contract("feeRouter"), "feeRouter", method, args), ctx.json);
      });

  mutation("pause", "pause", "Block receive_fees and flush");
  mutation("unpause", "unpause", "Resume receive_fees and flush");
  mutation("propose-upgrade <wasm-hash>", "propose_upgrade", "Start the timelock for an upgrade to an uploaded WASM");
  mutation("upgrade <wasm-hash>", "upgrade", "Apply the proposed upgrade once its timelock has elapsed");
  mutation("cancel-upgrade", "cancel_upgrade", "Cancel the pending upgrade");
}
