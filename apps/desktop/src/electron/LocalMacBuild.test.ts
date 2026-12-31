// oxlint-disable effecttsgo/node-builtin-import -- Writes a stand-in for the script the packaged app ships.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { buildMacUpdate } from "./LocalMacBuild.ts";

const runScript = (body: string, percents: number[] = []) => {
  const script = NodePath.join(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-build-")),
    "update-mac-app.sh",
  );
  NodeFS.writeFileSync(script, body);
  return buildMacUpdate({
    script,
    version: "1.2.4",
    workDir: "/work",
    env: {},
    onProgress: (percent) => percents.push(percent),
    onStarted: () => () => undefined,
  });
};

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("buildMacUpdate", () => {
  it.effect("reports progress and returns the built app", () =>
    Effect.gen(function* () {
      const percents: number[] = [];
      const built = yield* runScript(
        'echo "progress 2"; echo "other output"; echo "progress 95"; echo "built $3/$1 $2.app"',
        percents,
      );
      assert.equal(built, "/work/build 1.2.4.app");
      assert.deepEqual(percents, [2, 95]);
    }),
  );

  it.effect("fails with the last line the script wrote about the problem", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        runScript("echo 'a warning' >&2; echo 'This needs 10 GB of free disk space.' >&2; exit 1"),
      );
      assert.equal(error.message, "This needs 10 GB of free disk space.");
    }),
  );
});
