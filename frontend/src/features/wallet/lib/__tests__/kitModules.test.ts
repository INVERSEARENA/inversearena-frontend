import { Networks } from "@creit-tech/stellar-wallets-kit";

jest.mock("@creit-tech/stellar-wallets-kit/modules/freighter", () => ({
  FreighterModule: class { productId = "freighter"; },
}));
jest.mock("@creit-tech/stellar-wallets-kit/modules/xbull", () => ({
  xBullModule: class { productId = "xbull"; },
}));
jest.mock("@creit-tech/stellar-wallets-kit/modules/albedo", () => ({
  AlbedoModule: class { productId = "albedo"; },
}));

import { buildKitModules } from "../kitModules";
import { mockWcParams } from "@/__mocks__/stellar-wallets-kit-wallet-connect";

const ids = (modules: { productId: string }[]) => modules.map((m) => m.productId);

describe("buildKitModules (#1972)", () => {
  beforeEach(() => {
    mockWcParams.length = 0;
  });

  it("offers only browser extensions without a WalletConnect project id", () => {
    expect(ids(buildKitModules({ network: Networks.TESTNET }))).toEqual(["xbull", "freighter", "albedo"]);
    expect(ids(buildKitModules({ network: Networks.TESTNET, walletConnectProjectId: "  " }))).not.toContain(
      "wallet_connect",
    );
    expect(mockWcParams).toHaveLength(0);
  });

  it("adds WalletConnect for the app's network when a project id is set", () => {
    const modules = buildKitModules({
      network: Networks.TESTNET,
      walletConnectProjectId: "abc123",
      appOrigin: "https://app.example",
    });
    expect(ids(modules)).toEqual(["xbull", "freighter", "albedo", "wallet_connect"]);
    expect(mockWcParams[0]).toMatchObject({
      projectId: "abc123",
      allowedChains: ["stellar:testnet"],
      metadata: { url: "https://app.example", icons: ["https://app.example/favicon.ico"] },
    });
  });

  it("asks for the public chain on mainnet", () => {
    buildKitModules({ network: Networks.PUBLIC, walletConnectProjectId: "abc123", appOrigin: "https://app.example" });
    expect(mockWcParams[0]).toMatchObject({ allowedChains: ["stellar:pubnet"] });
  });
});
