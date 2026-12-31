// oxlint-disable effecttsgo/node-builtin-import -- The installer must outlive this process.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";
import { autoUpdater } from "electron-updater";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronUpdater from "./ElectronUpdater.ts";
import { buildMacUpdate, LocalMacBuildError } from "./LocalMacBuild.ts";

/**
 * The fork publishes no Mac app, only the news that a version exists. electron-updater still does
 * the check; "downloading" builds that version on this Mac, and installing swaps the app bundle.
 */
const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (
    environment.platform !== "darwin" ||
    !environment.isLocalIdentity ||
    !environment.isPackaged
  ) {
    return ElectronUpdater.make;
  }

  const script = environment.path.join(environment.resourcesPath, "update-mac-app.sh");
  const workDir = environment.path.join(environment.baseDir, "mac-build");
  const installedApp = environment.path.resolve(environment.resourcesPath, "../..");
  // The app's own environment can point the build's tools at the wrong Node or T3 home.
  const env = {
    HOME: environment.homeDirectory,
    LANG: "en_US.UTF-8",
    TMPDIR: (yield* HostProcess.Environment).TMPDIR ?? "/tmp",
  };

  let offeredVersion: string | undefined;
  let builtApp: string | undefined;
  autoUpdater.on("update-available", (info) => {
    offeredVersion = info.version;
  });

  const build = Effect.gen(function* () {
    const version = offeredVersion;
    if (version === undefined) {
      return yield* new LocalMacBuildError({ reason: "No update has been found yet." });
    }
    const app = yield* buildMacUpdate({
      script,
      version,
      workDir,
      env,
      onProgress: (percent) => {
        autoUpdater.emit("download-progress", {
          percent,
          transferred: percent,
          total: 100,
          delta: 0,
          bytesPerSecond: 0,
        });
      },
      onStarted: (stop) => {
        Electron.app.once("will-quit", stop);
        return () => Electron.app.removeListener("will-quit", stop);
      },
    });
    builtApp = app;
    autoUpdater.emit("update-downloaded", {
      version,
      downloadedFile: app,
      files: [],
      path: app,
      sha512: "",
      releaseDate: "",
    });
  });

  return ElectronUpdater.ElectronUpdater.of({
    ...ElectronUpdater.make,
    buildsLocally: true,
    downloadUpdate: build.pipe(
      Effect.mapError(
        (cause) =>
          new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
            channel: autoUpdater.channel,
            cause,
          }),
      ),
    ),
    prepareInstall: Effect.void,
    quitAndInstall: Effect.fn("LocalMacUpdater.quitAndInstall")(function* (options) {
      yield* Effect.try({
        try: () => {
          if (builtApp === undefined) throw new Error("The update has not been built.");
          NodeChildProcess.spawn(
            "/bin/bash",
            [script, "install", String(process.pid), builtApp, installedApp, workDir],
            { detached: true, env, stdio: "ignore" },
          ).unref();
          Electron.app.quit();
        },
        catch: (cause) =>
          new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
            channel: autoUpdater.channel,
            ...options,
            cause,
          }),
      });
    }),
  });
});

export const layer = Layer.effect(ElectronUpdater.ElectronUpdater, make);
