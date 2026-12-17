import { getStellarConfig } from "./stellarConfig";
import { env } from "./env";

export function getConfiguredNetwork(): string {
  return env.STELLAR_NETWORK_PASSPHRASE?.trim() || getStellarConfig().networkPassphrase;
}
