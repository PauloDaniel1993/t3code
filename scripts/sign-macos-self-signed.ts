import type { SignOptions } from "@electron/osx-sign";

import sign from "./sign-macos.ts";

/**
 * Signs the fork's app with its own certificate, named by SHA-1 hash. Squirrel.Mac only installs
 * an update signed by the certificate of the running app, which an ad hoc signature never is.
 */
export default async function signSelfSigned(options: SignOptions): Promise<void> {
  const identity = process.env.T3CODE_MAC_SELF_SIGNED_CERTIFICATE;
  if (!identity) throw new Error("T3CODE_MAC_SELF_SIGNED_CERTIFICATE is not set.");
  await sign({
    ...options,
    identity,
    identityValidation: false,
    // Apple's timestamp server only matters for notarization, and asking it per file is slow.
    optionsForFile: (...file) => ({ ...options.optionsForFile?.(...file), timestamp: "none" }),
  });
}
