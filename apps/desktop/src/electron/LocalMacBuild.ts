// oxlint-disable effecttsgo/node-builtin-import -- Stopping a build must reach its whole process group.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const REPORT = /^(progress|built) (.+)$/;

export class LocalMacBuildError extends Schema.TaggedError<LocalMacBuildError>()(
  "LocalMacBuildError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Runs `update-mac-app.sh build` and returns the path of the built app. */
export const buildMacUpdate = (options: {
  readonly script: string;
  readonly version: string;
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly onProgress: (percent: number) => void;
  /** Receives a way to stop the build when the app quits, and returns how to unregister it. */
  readonly onStarted: (stop: () => void) => () => void;
}): Effect.Effect<string, LocalMacBuildError> =>
  Effect.callback((resume) => {
    const fail = (reason: string) => resume(Effect.fail(new LocalMacBuildError({ reason })));
    let built: string | undefined;
    let problem = "";
    const child = NodeChildProcess.spawn(
      "/bin/bash",
      [options.script, "build", options.version, options.workDir],
      { detached: true, env: options.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const stop = () => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      process.kill(-child.pid, "SIGTERM");
    };
    const unregister = options.onStarted(stop);
    NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
      const [, kind, value = ""] = REPORT.exec(line) ?? [];
      if (kind === "built") built = value;
      if (kind === "progress") options.onProgress(Number(value));
    });
    child.stderr.on("data", (chunk) => {
      problem = `${problem}${String(chunk)}`.slice(-2_000);
    });
    child.once("error", (error) => {
      unregister();
      fail(error.message);
    });
    child.once("close", (code) => {
      unregister();
      if (code !== 0 || built === undefined) {
        fail(problem.trim().split("\n").at(-1) || `The build stopped with code ${code}.`);
        return;
      }
      resume(Effect.succeed(built));
    });
    return Effect.sync(stop);
  });
