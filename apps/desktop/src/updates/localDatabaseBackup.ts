import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const DATABASE_FILE = "statev2.sqlite";
const BACKUP_DIRECTORY = "update-backup";

export class DesktopUpdateDatabaseBackupError extends Schema.TaggedError<DesktopUpdateDatabaseBackupError>()(
  "DesktopUpdateDatabaseBackupError",
  {
    databasePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The update was not installed because the database at ${this.databasePath} could not be backed up.`;
  }
}

/**
 * Keeps one copy of the database from before the latest update. Fork builds follow a branch that
 * gets rebased, so a build can run migrations that the next one no longer knows. Call it only
 * after the backends stopped: it copies the files, not a live snapshot.
 */
export const backUpLocalDatabase = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const { path, stateDir } = yield* DesktopEnvironment.DesktopEnvironment;
  const databasePath = path.join(stateDir, DATABASE_FILE);
  const backupDirectory = path.join(stateDir, BACKUP_DIRECTORY);
  const partialDirectory = `${backupDirectory}.partial`;

  yield* Effect.gen(function* () {
    if (!(yield* fileSystem.exists(databasePath))) return;
    yield* fileSystem.remove(partialDirectory, { recursive: true, force: true });
    yield* fileSystem.makeDirectory(partialDirectory, { recursive: true });
    for (const name of [DATABASE_FILE, `${DATABASE_FILE}-wal`]) {
      const source = path.join(stateDir, name);
      if (yield* fileSystem.exists(source)) {
        yield* fileSystem.copyFile(source, path.join(partialDirectory, name));
      }
    }
    // The previous backup goes only once the new one is complete.
    yield* fileSystem.remove(backupDirectory, { recursive: true, force: true });
    yield* fileSystem.rename(partialDirectory, backupDirectory);
  }).pipe(
    Effect.tapError(() =>
      fileSystem.remove(partialDirectory, { recursive: true, force: true }).pipe(Effect.ignore),
    ),
    Effect.mapError((cause) => new DesktopUpdateDatabaseBackupError({ databasePath, cause })),
  );
}).pipe(Effect.withSpan("desktop.updates.backUpLocalDatabase"));
