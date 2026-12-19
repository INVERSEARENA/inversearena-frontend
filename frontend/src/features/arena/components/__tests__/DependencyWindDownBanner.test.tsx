import React from "react";
import { render, screen } from "@testing-library/react";
import { DependencyWindDownBanner } from "../DependencyWindDownBanner";
import type { RegistryLifecycleSnapshot } from "@/shared/lib/stellar/registry-lifecycle";

let snapshot: RegistryLifecycleSnapshot;
jest.mock("@/features/pools/model/useRegistryLifecycle", () => ({
  useRegistryLifecycle: () => snapshot,
}));

const entry = (kind: "token" | "vault" | "oracle", state: "Active" | "Deprecated" | "Disabled") => ({
  kind,
  address: `C${kind}`,
  state,
  effectiveLedger: 1,
  reason: "removed",
});

describe("DependencyWindDownBanner (#1973)", () => {
  it("stays hidden while dependencies are active or only deprecated", () => {
    snapshot = { revision: 3, available: true, entries: [entry("vault", "Deprecated"), entry("token", "Active")] };
    const { container } = render(<DependencyWindDownBanner vault="Cvault" token="Ctoken" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("names every disabled dependency and points players to the claim inbox", () => {
    snapshot = { revision: 4, available: true, entries: [entry("vault", "Disabled"), entry("oracle", "Disabled")] };
    render(<DependencyWindDownBanner vault="Cvault" oracle="Coracle" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("wound down");
    expect(alert).toHaveTextContent("yield vault and oracle");
    expect(alert).toHaveTextContent("claim inbox");
  });

  it("stays hidden when the registry could not be read", () => {
    snapshot = { revision: 0, available: false, entries: [] };
    const { container } = render(<DependencyWindDownBanner vault="Cvault" />);
    expect(container).toBeEmptyDOMElement();
  });
});
