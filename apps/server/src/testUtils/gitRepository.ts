import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as VcsProcess from "../vcs/VcsProcess.ts";

export const initRepoWithCommit = Effect.fn("test.initRepoWithCommit")(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  yield* fileSystem.writeFileString(path.join(cwd, "README.md"), "# test\n");
  yield* Effect.forEach(
    [
      ["init"],
      ["config", "user.email", "test@test.com"],
      ["config", "user.name", "Test"],
      ["add", "."],
      ["commit", "-m", "initial commit"],
    ],
    (args) => vcs.run({ command: "git", operation: "test.initRepoWithCommit", cwd, args }),
    { discard: true },
  );
});
