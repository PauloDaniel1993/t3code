import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { withoutParentSpan } from "../serverActivation.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import { describeRemoteFolder } from "./workspaceFileDefinition.ts";
import * as WorkspaceFolderResolver from "./WorkspaceFolderResolver.ts";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  type ProjectTrackedFolder,
  type ProjectWorkspaceFolder,
  type WorkspaceFileStatus,
  WorkspaceFileStatus as WorkspaceFileStatusSchema,
} from "@t3tools/contracts/project";

const DEFAULT_CACHE_CAPACITY = 512;
const DEFAULT_MAX_PENDING = 512;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SUCCESS_TTL = Duration.minutes(1);
// Frequent shell reads scan ~20 files per project; icons change rarely, so cache longer than identities.
const DEFAULT_FAVICON_TTL = Duration.minutes(15);
const FAILURE_BASE_TTL = Duration.seconds(5);
const FAILURE_MAX_TTL = Duration.minutes(15);
const FOLDER_PROBE_CONCURRENCY = 4;

export interface ProjectEnrichment {
  readonly repositoryIdentity: RepositoryIdentity | null;
  readonly faviconPath: string | null;
  readonly repositoryIdentityResolved: boolean;
}

export type ProjectEnrichmentChange =
  | {
      readonly workspaceRoot: string;
      readonly enrichment: ProjectEnrichment;
      readonly repositoryIdentityResolved: boolean;
    }
  | { readonly folderPath: string }
  | { readonly projectId: ProjectId };

const sameWorkspaceFileStatus = Schema.toEquivalence(Schema.UndefinedOr(WorkspaceFileStatusSchema));

export interface ProjectEnrichmentServiceOptions {
  readonly cacheCapacity?: number;
  readonly maxPending?: number;
  readonly concurrency?: number;
}

export class ProjectEnrichmentService extends Context.Service<
  ProjectEnrichmentService,
  {
    readonly peek: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly request: (workspaceRoot: string) => Effect.Effect<void>;
    readonly getAvailable: (workspaceRoot: string) => Effect.Effect<ProjectEnrichment>;
    readonly readRepositoryIdentity: (
      workspaceRoot: string,
    ) => Effect.Effect<RepositoryIdentity | null>;
    /**
     * Probe workspace folders now, at most 4 at a time: availability, and the
     * git checkout of each available one. Admission reads this, never the
     * cache, which these results refresh.
     */
    readonly probeFolders: (
      paths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<WorkspaceFolderResolver.WorkspaceFolderProbe>>;
    /**
     * A linked project's folders with their cached availability and git facts.
     * Facts not probed yet stay absent and resolve in the background.
     */
    readonly getAvailableFolders: (
      folders: ReadonlyArray<ProjectWorkspaceFolder>,
      options?: { readonly request?: boolean },
    ) => Effect.Effect<ReadonlyArray<ProjectWorkspaceFolder>>;
    /** Hydrate shell metadata without awaiting filesystem work. Refreshes can opt out of requests. */
    readonly enrichShell: (
      shell: OrchestrationProjectShell,
      options?: { readonly request?: boolean },
    ) => Effect.Effect<{
      readonly project: OrchestrationProjectShell;
      readonly repositoryIdentityResolved: boolean;
    }>;
    /** A linked project's workspace-file sync health; undefined until its file is read. */
    readonly getWorkspaceFileStatus: (
      projectId: ProjectId,
    ) => Effect.Effect<WorkspaceFileStatus | undefined>;
    /** Record a linked project's sync health, or forget it with undefined. */
    readonly setWorkspaceFileStatus: (
      projectId: ProjectId,
      status: WorkspaceFileStatus | undefined,
    ) => Effect.Effect<void>;
    /** Invalidate workspace-derived metadata. */
    readonly invalidate: (workspaceRoots: Iterable<string>) => Effect.Effect<void>;
    /** Re-resolves past both identity caches and publishes a found identity, leaving the favicon alone. */
    readonly refreshRepositoryIdentity: (workspaceRoot: string) => Effect.Effect<void>;
    readonly subscribeChanges: Effect.Effect<
      PubSub.Subscription<ProjectEnrichmentChange>,
      never,
      Scope.Scope
    >;
  }
>()("t3/project/ProjectEnrichmentService") {}

function availableValue<A, E>(cached: Option.Option<Exit.Exit<A, E>>): A | null {
  return Option.match(cached, {
    onNone: () => null,
    onSome: (exit) =>
      Exit.match(exit, {
        onFailure: () => null,
        onSuccess: (value) => value,
      }),
  });
}

function isSuccessfullyResolved<A, E>(cached: Option.Option<Exit.Exit<A, E>>): boolean {
  return Option.match(cached, {
    onNone: () => false,
    onSome: (exit) => Exit.isSuccess(exit),
  });
}

type EnrichmentField = "repositoryIdentity" | "faviconPath" | "workspaceFolder";

// A folder on a dead or disconnected drive fails every lookup, so each failure in a row doubles
// the wait before the next one.
const makeLookupTtl = (successTtl: Duration.Duration) => {
  const failureStreaks = new Map<string, number>();
  return {
    timeToLive: <A, E>(exit: Exit.Exit<Exit.Exit<A, E>>, workspaceRoot: string) => {
      if (Exit.isSuccess(exit) && Exit.isSuccess(exit.value)) {
        failureStreaks.delete(workspaceRoot);
        return successTtl;
      }
      const streak = failureStreaks.get(workspaceRoot) ?? 0;
      failureStreaks.set(workspaceRoot, streak + 1);
      return Duration.min(Duration.times(FAILURE_BASE_TTL, 2 ** streak), FAILURE_MAX_TTL);
    },
    reset: (workspaceRoot: string) => failureStreaks.delete(workspaceRoot),
  };
};

interface EnrichmentWorkLane {
  readonly pendingRoots: Ref.Ref<ReadonlySet<string>>;
  readonly queue: Queue.Queue<string>;
}

export const make = Effect.fn("ProjectEnrichmentService.make")(function* (
  options: ProjectEnrichmentServiceOptions = {},
) {
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
  const folderResolver = yield* WorkspaceFolderResolver.WorkspaceFolderResolver;
  const cacheCapacity = Math.max(1, options.cacheCapacity ?? DEFAULT_CACHE_CAPACITY);
  const maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const repositoryIdentityRefreshes = new Set<string>();

  // Outlives the cache entry so an expired or refreshing identity still reads as its last value.
  const lastRepositoryIdentities = new Map<string, RepositoryIdentity>();
  // `invalidate` drops a root's in-flight lookup so its late result cannot overwrite a newer one.
  const lookupsInFlight = new Map<string, object>();
  const rememberRepositoryIdentity = (
    workspaceRoot: string,
    repositoryIdentity: RepositoryIdentity | null,
  ) => {
    lastRepositoryIdentities.delete(workspaceRoot);
    if (repositoryIdentity === null) return;
    if (lastRepositoryIdentities.size >= cacheCapacity) {
      const oldestRoot = lastRepositoryIdentities.keys().next().value;
      if (oldestRoot !== undefined) lastRepositoryIdentities.delete(oldestRoot);
    }
    lastRepositoryIdentities.set(workspaceRoot, repositoryIdentity);
  };

  const repositoryIdentityTtl = makeLookupTtl(DEFAULT_SUCCESS_TTL);
  const repositoryIdentityCache = yield* Cache.makeWith(
    (workspaceRoot: string) =>
      Effect.suspend(() => {
        const lookup = {};
        lookupsInFlight.set(workspaceRoot, lookup);
        const isCurrent = () => lookupsInFlight.get(workspaceRoot) === lookup;
        return Effect.exit(
          repositoryIdentityResolver.resolve(workspaceRoot, {
            refresh: repositoryIdentityRefreshes.delete(workspaceRoot),
          }),
        ).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (Exit.isSuccess(result) && isCurrent()) {
                rememberRepositoryIdentity(workspaceRoot, result.value);
              }
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (isCurrent()) lookupsInFlight.delete(workspaceRoot);
            }),
          ),
        );
      }),
    {
      capacity: cacheCapacity,
      timeToLive: repositoryIdentityTtl.timeToLive,
    },
  );
  const faviconTtl = makeLookupTtl(DEFAULT_FAVICON_TTL);
  const faviconCache = yield* Cache.makeWith(
    (workspaceRoot: string) => Effect.exit(faviconResolver.resolvePath(workspaceRoot)),
    {
      capacity: cacheCapacity,
      // A missing folder answers at once, so it needs no backoff and shows its icon soon after
      // its drive is back.
      timeToLive: (exit, workspaceRoot) =>
        Exit.isSuccess(exit) &&
        Option.exists(
          Exit.findErrorOption(exit.value),
          ProjectFaviconResolver.isMissingWorkspaceRoot,
        )
          ? FAILURE_BASE_TTL
          : faviconTtl.timeToLive(exit, workspaceRoot),
    },
  );
  // Display facts for workspace folders, keyed by folder path. A probe never fails.
  const folderCache = yield* Cache.makeWith(
    (path: string) => folderResolver.probe(path, { vcs: true }),
    { capacity: cacheCapacity, timeToLive: () => DEFAULT_SUCCESS_TTL },
  );
  const makeWorkLane = Effect.gen(function* () {
    const pendingRoots = yield* Ref.make<ReadonlySet<string>>(new Set());
    const queue = yield* Effect.acquireRelease(Queue.dropping<string>(maxPending), (queue) =>
      Queue.shutdown(queue),
    );
    return { pendingRoots, queue } satisfies EnrichmentWorkLane;
  });
  const repositoryIdentityLane = yield* makeWorkLane;
  const faviconLane = yield* makeWorkLane;
  const folderLane = yield* makeWorkLane;
  // Linked projects' workspace-file health, by project. It is never an event,
  // so a restart derives it again.
  const workspaceFileStatuses = yield* Ref.make<ReadonlyMap<ProjectId, WorkspaceFileStatus>>(
    new Map(),
  );
  const changes = yield* Effect.acquireRelease(
    PubSub.sliding<ProjectEnrichmentChange>(256),
    (pubsub) => PubSub.shutdown(pubsub),
  );
  // Keep the last published facts across TTL expiry, bounded like the display cache.
  const publishedFolderFacts = new Map<string, WorkspaceFolderResolver.WorkspaceFolderProbe>();
  const publishFolderFacts = Effect.fn("ProjectEnrichmentService.publishFolderFacts")(function* (
    probe: WorkspaceFolderResolver.WorkspaceFolderProbe,
  ) {
    const previous = publishedFolderFacts.get(probe.path);
    const checkoutChanged =
      previous === undefined
        ? yield* Cache.has(repositoryIdentityCache, probe.path)
        : previous.vcs?.checkoutRoot !== probe.vcs?.checkoutRoot;
    if (checkoutChanged) {
      // Both this cache and the resolver cache are keyed by folder path. A
      // folder gaining or leaving a nested checkout changes that path's owner.
      // If its previous probe was evicted, a warm identity still needs checking.
      repositoryIdentityRefreshes.add(probe.path);
      lookupsInFlight.delete(probe.path);
      lastRepositoryIdentities.delete(probe.path);
      yield* Cache.invalidate(repositoryIdentityCache, probe.path);
    }
    publishedFolderFacts.delete(probe.path);
    publishedFolderFacts.set(probe.path, probe);
    if (publishedFolderFacts.size > cacheCapacity) {
      const oldest = publishedFolderFacts.keys().next().value!;
      publishedFolderFacts.delete(oldest);
      repositoryIdentityRefreshes.delete(oldest);
    }
    if (
      previous !== undefined &&
      previous.availability === probe.availability &&
      previous.unavailableReason === probe.unavailableReason &&
      previous.vcs?.checkoutRoot === probe.vcs?.checkoutRoot &&
      (previous.vcs === null) === (probe.vcs === null)
    )
      return;
    yield* PubSub.publish(changes, { folderPath: probe.path });
    if (checkoutChanged && probe.vcs != null)
      yield* requestLane(repositoryIdentityLane, probe.path, "repositoryIdentity");
  });

  const removePending = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.update(lane.pendingRoots, (current) => {
      if (!current.has(workspaceRoot)) return current;
      const next = new Set(current);
      next.delete(workspaceRoot);
      return next;
    });

  const reservePending = (lane: EnrichmentWorkLane, workspaceRoot: string) =>
    Ref.modify(lane.pendingRoots, (current) => {
      if (current.has(workspaceRoot) || current.size >= maxPending) {
        return [false, current] as const;
      }
      const next = new Set(current);
      next.add(workspaceRoot);
      return [true, next] as const;
    });

  const logFailure = <A, E>(
    workspaceRoot: string,
    field: EnrichmentField,
    result: Exit.Exit<A, E>,
  ) =>
    Exit.isFailure(result)
      ? Effect.logWarning("Failed to enrich optional project metadata", {
          workspaceRoot,
          field,
          cause: Cause.pretty(result.cause),
        })
      : Effect.void;

  const resolveRepositoryIdentity = Effect.fn("ProjectEnrichmentService.resolveRepositoryIdentity")(
    function* (workspaceRoot: string) {
      let repositoryIdentity = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      // Invalidation can race an in-flight lookup. Its old result is detached
      // from the cache; finish the replacement before publishing completion.
      while (repositoryIdentityRefreshes.has(workspaceRoot))
        repositoryIdentity = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      yield* logFailure(workspaceRoot, "repositoryIdentity", repositoryIdentity);
      const faviconPath = yield* Cache.getSuccess(faviconCache, workspaceRoot);
      const repositoryIdentityResolved = Exit.isSuccess(repositoryIdentity);
      yield* PubSub.publish(changes, {
        workspaceRoot,
        repositoryIdentityResolved,
        enrichment: {
          repositoryIdentity: availableValue(Option.some(repositoryIdentity)),
          faviconPath: availableValue(faviconPath),
          repositoryIdentityResolved,
        },
      });
    },
  );

  const resolveFavicon = Effect.fn("ProjectEnrichmentService.resolveFavicon")(function* (
    workspaceRoot: string,
  ) {
    const faviconPath = yield* Cache.get(faviconCache, workspaceRoot);
    const isMissingWorkspaceRoot = Option.exists(
      Exit.findErrorOption(faviconPath),
      ProjectFaviconResolver.isMissingWorkspaceRoot,
    );
    if (isMissingWorkspaceRoot) {
      return;
    }
    yield* logFailure(workspaceRoot, "faviconPath", faviconPath);
  });

  const startWorkers = (
    lane: EnrichmentWorkLane,
    resolve: (workspaceRoot: string) => Effect.Effect<void>,
  ) => {
    const worker = Queue.take(lane.queue).pipe(
      Effect.flatMap((workspaceRoot) =>
        resolve(workspaceRoot).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* removePending(lane, workspaceRoot);
              // A checkout change can arrive after completion is published but
              // before this lane releases its reservation. Do not drop its retry.
              if (lane === repositoryIdentityLane && repositoryIdentityRefreshes.has(workspaceRoot))
                yield* requestLane(lane, workspaceRoot, "repositoryIdentity");
            }),
          ),
        ),
      ),
      Effect.forever,
      withoutParentSpan,
    );
    return Effect.forEach(Array.from({ length: concurrency }), () => Effect.forkScoped(worker), {
      discard: true,
    });
  };
  // Every project read lands here; only an actual enqueue gets a span, the resolve workers trace the work.
  const requestLane = Effect.fnUntraced(function* (
    lane: EnrichmentWorkLane,
    workspaceRoot: string,
    field: EnrichmentField,
  ) {
    if (!(yield* reservePending(lane, workspaceRoot))) return;
    yield* Effect.gen(function* () {
      if (!(yield* Queue.offer(lane.queue, workspaceRoot))) {
        yield* removePending(lane, workspaceRoot);
        yield* Effect.logWarning("Project metadata enrichment queue is full", {
          workspaceRoot,
          field,
        });
      }
    }).pipe(Effect.withSpan("ProjectEnrichmentService.requestLane"));
  });

  // peek/request/getAvailable run per project on every shell read, inside the caller's span; own spans were ~0ms noise.
  const peek: ProjectEnrichmentService["Service"]["peek"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const [repositoryIdentity, faviconPath] = yield* Effect.all(
        [
          Cache.getSuccess(repositoryIdentityCache, workspaceRoot),
          Cache.getSuccess(faviconCache, workspaceRoot),
        ] as const,
        { concurrency: "unbounded" },
      );
      const repositoryIdentityResolved = isSuccessfullyResolved(repositoryIdentity);
      return {
        repositoryIdentity: repositoryIdentityResolved
          ? availableValue(repositoryIdentity)
          : (lastRepositoryIdentities.get(workspaceRoot) ?? null),
        faviconPath: availableValue(faviconPath),
        repositoryIdentityResolved,
      };
    },
  );

  const request: ProjectEnrichmentService["Service"]["request"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const [hasRepositoryIdentity, hasFaviconPath] = yield* Effect.all(
        [Cache.has(repositoryIdentityCache, workspaceRoot), Cache.has(faviconCache, workspaceRoot)],
        { concurrency: "unbounded" },
      );
      yield* Effect.all(
        [
          hasRepositoryIdentity
            ? Effect.void
            : requestLane(repositoryIdentityLane, workspaceRoot, "repositoryIdentity"),
          hasFaviconPath ? Effect.void : requestLane(faviconLane, workspaceRoot, "faviconPath"),
        ],
        { concurrency: "unbounded", discard: true },
      );
    },
  );

  const getAvailable: ProjectEnrichmentService["Service"]["getAvailable"] = Effect.fnUntraced(
    function* (workspaceRoot) {
      const available = yield* peek(workspaceRoot);
      yield* request(workspaceRoot);
      return available;
    },
  );

  const probeFolders: ProjectEnrichmentService["Service"]["probeFolders"] = Effect.fn(
    "ProjectEnrichmentService.probeFolders",
  )(function* (paths) {
    const probes = new Map(
      yield* Effect.forEach(
        new Set(paths),
        (path) =>
          folderResolver.probe(path, { vcs: true }).pipe(
            Effect.tap((probe) => Cache.set(folderCache, path, probe)),
            Effect.tap(publishFolderFacts),
            Effect.map((probe) => [path, probe] as const),
          ),
        { concurrency: FOLDER_PROBE_CONCURRENCY },
      ),
    );
    return paths.map((path) => probes.get(path)!);
  });

  // A folder's own repository identity, cached by folder path like a root's.
  const availableRepositoryIdentity = Effect.fnUntraced(function* (path: string, request = true) {
    const cached = yield* Cache.getSuccess(repositoryIdentityCache, path);
    if (isSuccessfullyResolved(cached)) return availableValue(cached);
    if (request) yield* requestLane(repositoryIdentityLane, path, "repositoryIdentity");
    return lastRepositoryIdentities.get(path);
  });

  const availableTrackedRepositories = Effect.fnUntraced(function* (
    folders: ReadonlyArray<ProjectTrackedFolder>,
    request: boolean,
  ) {
    const identities = yield* Effect.forEach(folders, ({ path }) =>
      availableRepositoryIdentity(path, request),
    );
    const repositories = identities.filter((identity) => identity != null);
    return repositories.length === 0 && identities.includes(undefined) ? undefined : repositories;
  });

  const getAvailableFolders: ProjectEnrichmentService["Service"]["getAvailableFolders"] = Effect.fn(
    "ProjectEnrichmentService.getAvailableFolders",
  )(function* (folders, options) {
    return yield* Effect.forEach(folders, (folder, index) =>
      Effect.gen(function* (): Effect.fn.Return<ProjectWorkspaceFolder> {
        if (folder.path === undefined) {
          const remoteDescription =
            folder.uri === undefined ? undefined : describeRemoteFolder(folder.uri);
          return {
            ...folder,
            availability: "unavailable",
            unavailableReason: "remote",
            ...(remoteDescription === undefined ? {} : { remoteDescription }),
          };
        }
        const cached = yield* Cache.getSuccess(folderCache, folder.path);
        if (Option.isNone(cached)) {
          if (options?.request !== false)
            yield* requestLane(folderLane, folder.path, "workspaceFolder");
        }
        const probe = Option.getOrUndefined(cached) ?? publishedFolderFacts.get(folder.path);
        if (probe === undefined) return folder;
        if (probe.availability === "unavailable") {
          return {
            ...folder,
            availability: "unavailable",
            ...(probe.unavailableReason === undefined
              ? {}
              : { unavailableReason: probe.unavailableReason }),
          };
        }
        if (probe.vcs == null) {
          return {
            ...folder,
            availability: "available",
            ...(probe.vcs === null ? { vcs: null } : {}),
          };
        }
        // The primary's identity is the project's own `repositoryIdentity`.
        const repositoryIdentity =
          index === 0
            ? undefined
            : yield* availableRepositoryIdentity(folder.path, options?.request !== false);
        return {
          ...folder,
          availability: "available",
          vcs: {
            checkoutRoot: probe.vcs.checkoutRoot,
            ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
          },
        };
      }),
    );
  });

  const getWorkspaceFileStatus: ProjectEnrichmentService["Service"]["getWorkspaceFileStatus"] = (
    projectId,
  ) => Ref.get(workspaceFileStatuses).pipe(Effect.map((statuses) => statuses.get(projectId)));

  const setWorkspaceFileStatus: ProjectEnrichmentService["Service"]["setWorkspaceFileStatus"] =
    Effect.fn("ProjectEnrichmentService.setWorkspaceFileStatus")(function* (projectId, status) {
      const changed = yield* Ref.modify(workspaceFileStatuses, (current) => {
        if (sameWorkspaceFileStatus(current.get(projectId), status))
          return [false, current] as const;
        const next = new Map(current);
        if (status === undefined) next.delete(projectId);
        else next.set(projectId, status);
        return [true, next] as const;
      });
      if (changed) yield* PubSub.publish(changes, { projectId });
    });

  const enrichShell: ProjectEnrichmentService["Service"]["enrichShell"] = Effect.fn(
    "ProjectEnrichmentService.enrichShell",
  )(function* (shell, options) {
    const enrichment = yield* options?.request === false
      ? peek(shell.workspaceRoot)
      : getAvailable(shell.workspaceRoot);
    const workspaceFileStatus = shell.workspaceFile
      ? yield* getWorkspaceFileStatus(shell.id)
      : undefined;
    const trackedRepositories = shell.trackedFolders?.length
      ? yield* availableTrackedRepositories(shell.trackedFolders, options?.request !== false)
      : undefined;
    return {
      project: {
        ...shell,
        repositoryIdentity: enrichment.repositoryIdentity,
        ...(shell.workspaceFile && shell.folders !== undefined
          ? { folders: yield* getAvailableFolders(shell.folders, options) }
          : {}),
        ...(workspaceFileStatus === undefined ? {} : { workspaceFileStatus }),
        ...(trackedRepositories === undefined ? {} : { trackedRepositories }),
      },
      repositoryIdentityResolved: enrichment.repositoryIdentityResolved,
    };
  });

  const readRepositoryIdentity: ProjectEnrichmentService["Service"]["readRepositoryIdentity"] =
    Effect.fn("ProjectEnrichmentService.readRepositoryIdentity")(function* (workspaceRoot) {
      let resolved = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      while (repositoryIdentityRefreshes.has(workspaceRoot))
        resolved = yield* Cache.get(repositoryIdentityCache, workspaceRoot);
      return Exit.isSuccess(resolved) ? resolved.value : null;
    });

  const invalidate: ProjectEnrichmentService["Service"]["invalidate"] = Effect.fn(
    "ProjectEnrichmentService.invalidate",
  )(function* (workspaceRoots) {
    yield* Effect.forEach(
      new Set(workspaceRoots),
      (workspaceRoot) =>
        Effect.all(
          [
            Cache.invalidate(repositoryIdentityCache, workspaceRoot),
            Effect.sync(() => {
              lookupsInFlight.delete(workspaceRoot);
              lastRepositoryIdentities.delete(workspaceRoot);
              repositoryIdentityTtl.reset(workspaceRoot);
              faviconTtl.reset(workspaceRoot);
            }),
            Cache.invalidate(faviconCache, workspaceRoot),
            // The resolver keeps its own misses, which would outlive a clone filling the folder.
            faviconResolver.invalidate(workspaceRoot),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      { discard: true },
    );
  });

  yield* Effect.all(
    [
      startWorkers(repositoryIdentityLane, resolveRepositoryIdentity),
      startWorkers(faviconLane, resolveFavicon),
      startWorkers(
        folderLane,
        Effect.fn("ProjectEnrichmentService.resolveFolder")(function* (path) {
          const probe = yield* Cache.get(folderCache, path);
          // A cold shell cannot request the secondary's identity until its git
          // probe completes. Schedule it here; refresh-frame hydration only peeks.
          if (probe.vcs != null) yield* availableRepositoryIdentity(path);
          yield* publishFolderFacts(probe);
        }),
      ),
    ],
    { concurrency: "unbounded", discard: true },
  );
  const refreshRepositoryIdentity: ProjectEnrichmentService["Service"]["refreshRepositoryIdentity"] =
    Effect.fn("ProjectEnrichmentService.refreshRepositoryIdentity")(function* (workspaceRoot) {
      // Remote-less folders hit this after every turn; publishing their unchanged null would
      // push a shell frame to every subscriber. A Git timeout keeps the last identity too.
      const identity = yield* repositoryIdentityResolver
        .resolve(workspaceRoot, { refresh: true })
        .pipe(Effect.orElseSucceed(() => null));
      if (identity === null) return;
      yield* Cache.invalidate(repositoryIdentityCache, workspaceRoot);
      yield* resolveRepositoryIdentity(workspaceRoot);
    });

  return ProjectEnrichmentService.of({
    peek,
    request,
    getAvailable,
    probeFolders,
    getAvailableFolders,
    enrichShell,
    getWorkspaceFileStatus,
    setWorkspaceFileStatus,
    readRepositoryIdentity,
    invalidate,
    refreshRepositoryIdentity,
    subscribeChanges: PubSub.subscribe(changes),
  });
});

export const layer = Layer.effect(ProjectEnrichmentService, make());
