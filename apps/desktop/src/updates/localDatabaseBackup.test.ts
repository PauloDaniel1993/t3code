import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { backUpLocalDatabase } from "./localDatabaseBackup.ts";

const layerEnvironment = (home: string) =>
  DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: home,
    platform: "win32",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
    isLocalIdentity: true,
  }).pipe(Layer.provide(DesktopConfig.layerTest({ T3CODE_HOME: home })));

describe("backUpLocalDatabase", () => {
  it.effect("replaces the previous backup, leaving nothing of it behind", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-backup-" });
      yield* Effect.gen(function* () {
        const { stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
        const database = path.join(stateDir, "statev2.sqlite");
        const backup = path.join(stateDir, "update-backup");
        yield* fs.makeDirectory(stateDir, { recursive: true });

        yield* backUpLocalDatabase;
        assert.isFalse(yield* fs.exists(backup));

        yield* fs.writeFileString(database, "first");
        yield* fs.writeFileString(`${database}-wal`, "first log");
        yield* backUpLocalDatabase;
        assert.equal(
          yield* fs.readFileString(path.join(backup, "statev2.sqlite-wal")),
          "first log",
        );

        // A leftover log beside a newer database would corrupt a restore.
        yield* fs.writeFileString(database, "second");
        yield* fs.remove(`${database}-wal`);
        yield* backUpLocalDatabase;
        assert.deepEqual(yield* fs.readDirectory(backup), ["statev2.sqlite"]);
        assert.equal(yield* fs.readFileString(path.join(backup, "statev2.sqlite")), "second");
        assert.isFalse(yield* fs.exists(`${backup}.partial`));
      }).pipe(Effect.provide(layerEnvironment(home)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
