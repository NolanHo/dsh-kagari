import { describe, expect, it } from "vitest";
import {
  Config,
  DEFAULT_TURN_WATCHDOG_MS,
  adapterEnabled,
  resolveProviderOptions,
} from "../src/config.ts";

describe("adapter enablement", () => {
  it("enables OMP by default and keeps Codex/Claude opt-in", () => {
    const config = Config({} as never);
    expect(adapterEnabled("omp", config)).toBe(true);
    expect(adapterEnabled("codex", config)).toBe(false);
    expect(adapterEnabled("claude", config)).toBe(false);
  });

  it("keeps the adapter launch arguments when the provider omits them", () => {
    const config = Config({
      providers: { omp: { model: "gpt-6.1-sol" } },
    } as never);
    expect(resolveProviderOptions("omp", config).args).toEqual(["--mode", "rpc"]);
  });

  it("reads the configured provider model", () => {
    const config = Config({
      providers: { omp: { model: "gpt-6.1-sol" } },
    } as never);
    expect(resolveProviderOptions("omp", config).model).toBe("gpt-6.1-sol");
  });

  it("honors explicit enable and disable and keeps the compatibility key", () => {
    const config = Config({
      providers: {
        omp: { enabled: false },
        codex: { enabled: true },
        claude: { enabled: false },
      },
      // Accepted for older rows; providers are selected by registration.
      defaultAdapter: "codex",
    } as never);
    expect(adapterEnabled("omp", config)).toBe(false);
    expect(adapterEnabled("codex", config)).toBe(true);
    expect(adapterEnabled("claude", config)).toBe(false);
    expect(config.defaultAdapter).toBe("codex");
  });

  it("disables silence-based turn watchdog by default while allowing explicit opt-in", () => {
    expect(DEFAULT_TURN_WATCHDOG_MS).toBe(0);
    expect(Config({} as never).turnWatchdogMs).toBe(0);
    expect(Config({ turnWatchdogMs: 120_000 } as never).turnWatchdogMs).toBe(120_000);
  });
});
