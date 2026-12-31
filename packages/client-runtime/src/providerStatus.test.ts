import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { getProviderSummary, installedProviderVersion } from "./providerStatus.ts";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getProviderSummary", () => {
  it("does not hide a provider error behind a previous authenticated state", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        message: "The provider process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The provider process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their provider status is error", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Not signed in",
      detail: "Run codex login.",
    });
  });
});

function kimiProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("kimi"),
    driver: ProviderDriverKind.make("kimi"),
    displayName: "Kimi",
    enabled: true,
    installed: true,
    version: "1.2.3",
    status: "ready",
    auth: { status: "authenticated", label: "Kimi Code membership" },
    checkedAt: "2026-07-22T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("Kimi provider status presentation", () => {
  it("shows Kimi membership authentication and version", () => {
    expect(getProviderSummary(kimiProvider())).toEqual({
      headline: "Signed in · Kimi Code membership",
      detail: null,
      account: "Kimi Code membership",
    });
    expect(installedProviderVersion(kimiProvider())).toBe("v1.2.3");
  });

  it("preserves actionable Kimi installation, login, and compatibility guidance", () => {
    expect(
      getProviderSummary(
        kimiProvider({
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          message: "Install the current Kimi Code CLI and refresh provider status.",
        }),
      ),
    ).toMatchObject({
      headline: "Not installed",
      detail: "Install the current Kimi Code CLI and refresh provider status.",
    });

    expect(
      getProviderSummary(
        kimiProvider({
          status: "error",
          auth: { status: "unauthenticated" },
          message: "Run `kimi login` for this KIMI_CODE_HOME, then refresh status.",
        }),
      ),
    ).toMatchObject({
      headline: "Not signed in",
      detail: "Run `kimi login` for this KIMI_CODE_HOME, then refresh status.",
    });

    expect(
      getProviderSummary(
        kimiProvider({
          status: "error",
          auth: { status: "unknown" },
          message: "This Kimi Code CLI does not expose the required ACP capabilities.",
        }),
      ),
    ).toMatchObject({
      headline: "Unavailable",
      detail: "This Kimi Code CLI does not expose the required ACP capabilities.",
    });
  });
});
