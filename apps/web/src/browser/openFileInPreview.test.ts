import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  BrowserFileAssetUrlError,
  BrowserFileExternalOpenError,
  openFileOutsideT3,
} from "./openFileInPreview";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};

describe("openFileOutsideT3", () => {
  it("opens a workspace-relative PDF asset in the system browser", async () => {
    const createAssetUrl = vi.fn(async () =>
      AsyncResult.success({
        relativeUrl: "/api/assets/signed/quarterly-report.pdf",
        expiresAt: 1_800_000_060_000,
      }),
    );
    const openExternal = vi.fn(async () => undefined);

    const result = await openFileOutsideT3({
      threadRef,
      filePath: "output/pdf/quarterly-report.pdf",
      httpBaseUrl: "http://localhost:13785",
      createAssetUrl,
      openExternal,
    });

    expect(result._tag).toBe("Success");
    expect(createAssetUrl).toHaveBeenCalledWith({
      environmentId: "local",
      input: {
        resource: {
          _tag: "workspace-file",
          threadId: "thread-1",
          path: "output/pdf/quarterly-report.pdf",
        },
      },
    });
    expect(openExternal).toHaveBeenCalledWith(
      "http://localhost:13785/api/assets/signed/quarterly-report.pdf",
    );
  });

  it("returns the typed asset URL error when the environment returns an invalid URL", async () => {
    const result = await openFileOutsideT3({
      threadRef,
      filePath: "output/report.pdf",
      httpBaseUrl: "http://localhost:13785",
      createAssetUrl: async () =>
        AsyncResult.success({ relativeUrl: "http://[", expiresAt: 1_800_000_060_000 }),
      openExternal: vi.fn(async () => undefined),
    });

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(Cause.squash(result.cause)).toBeInstanceOf(BrowserFileAssetUrlError);
    }
  });

  it("returns the typed external-open error when the browser launch fails", async () => {
    const result = await openFileOutsideT3({
      threadRef,
      filePath: "output/report.pdf",
      httpBaseUrl: "http://localhost:13785",
      createAssetUrl: async () =>
        AsyncResult.success({
          relativeUrl: "/api/assets/signed/report.pdf",
          expiresAt: 1_800_000_060_000,
        }),
      openExternal: vi.fn(async () => {
        throw new Error("launch failed");
      }),
    });

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(Cause.squash(result.cause)).toBeInstanceOf(BrowserFileExternalOpenError);
    }
  });
});
