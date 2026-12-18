import { Networks } from "@creit-tech/stellar-wallets-kit";
import type { ModuleInterface } from "@creit-tech/stellar-wallets-kit/types";
import { FreighterModule } from "@creit-tech/stellar-wallets-kit/modules/freighter";
import { xBullModule } from "@creit-tech/stellar-wallets-kit/modules/xbull";
import { AlbedoModule } from "@creit-tech/stellar-wallets-kit/modules/albedo";
import {
  WalletConnectModule,
  WalletConnectTargetChain,
} from "@creit-tech/stellar-wallets-kit/modules/wallet-connect";

export interface KitModuleOptions {
  network: Networks;
  /** WalletConnect Cloud project id. Without it, mobile wallets are not offered. */
  walletConnectProjectId?: string | undefined;
  /** This app's public origin, shown to the user by their mobile wallet. */
  appOrigin?: string | undefined;
}

/**
 * Wallet modules handed to the kit (#1972). Browser extensions are always
 * offered. WalletConnect is added only when a project id is configured: it
 * opens a QR code on desktop and a deep link into the wallet app on mobile
 * (LOBSTR and other WalletConnect wallets).
 */
export function buildKitModules({
  network,
  walletConnectProjectId,
  appOrigin,
}: KitModuleOptions): ModuleInterface[] {
  const modules: ModuleInterface[] = [new xBullModule(), new FreighterModule(), new AlbedoModule()];
  const projectId = walletConnectProjectId?.trim();
  if (!projectId) return modules;

  const origin = appOrigin ?? (typeof window !== "undefined" ? window.location.origin : "");
  modules.push(
    new WalletConnectModule({
      projectId,
      metadata: {
        name: "Inverse Arena",
        description: "Inverse Arena",
        url: origin,
        icons: origin ? [`${origin}/favicon.ico`] : [],
      },
      allowedChains: [
        network === Networks.PUBLIC ? WalletConnectTargetChain.PUBLIC : WalletConnectTargetChain.TESTNET,
      ],
    }),
  );
  return modules;
}
