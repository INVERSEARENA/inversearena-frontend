// Jest stand-in for the kit's WalletConnect module (#1972), which pulls in
// ESM-only WalletConnect and Reown packages and opens a relay connection.
export const mockWcParams: unknown[] = [];

export enum WalletConnectTargetChain {
  PUBLIC = "stellar:pubnet",
  TESTNET = "stellar:testnet",
}

export class WalletConnectModule {
  productId = "wallet_connect";
  constructor(params: unknown) {
    mockWcParams.push(params);
  }
}
