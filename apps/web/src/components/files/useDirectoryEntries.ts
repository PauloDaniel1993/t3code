import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectEntry, WorkspaceScopeFolder } from "@t3tools/contracts/project";
import { useAtomMount, useAtomSubscribe } from "@effect/atom-react";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { useMessages, msg } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useStableCallback } from "~/hooks/useStableCallback";

import {
  workspaceFileContextKey,
  workspaceFileReference,
  type WorkspaceFileContext,
} from "./workspaceFiles";

export function useDirectoryEntries(
  environmentId: EnvironmentId,
  cwd: string,
  workspace?: WorkspaceFileContext,
) {
  const workspaceKey = workspaceFileContextKey(cwd, workspace);
  const [folders, setFolders] = useState<readonly WorkspaceScopeFolder[]>([]);
  const m = useMessages();
  const [directories, setDirectories] = useState(new Map<string, readonly ProjectEntry[]>());
  const [errors, setErrors] = useState(new Map<string, string>());
  const [pending, setPending] = useState(1);
  const [loadingDirectories, setLoadingDirectories] = useState<ReadonlySet<string>>(
    () => new Set([""]),
  );
  // Source of truth for `directories`, so a listing can purge folders it no longer holds.
  const listings = useRef(new Map<string, readonly ProjectEntry[]>());
  type DirectoryAtom = ReturnType<typeof projectEnvironment.listEntries>;
  const requests = useRef(new Map<string, { atom: DirectoryAtom; request: Promise<void> }>());
  const detachedRequests = useRef(new Map<DirectoryAtom, Promise<void>>());
  const followUpRefreshes = useRef(new Map<string, Promise<void>>());
  const loaded = useRef(new Set<string>());
  const requested = useRef(new Set<string>());
  // Listed folders a refresh has not read again yet. `revalidate` reads one once it is on screen.
  const stale = useRef(new Set<string>());
  const active = useRef(true);
  const generation = useRef(0);
  const running = useRef(0);
  const waiting = useRef<Array<() => void>>([]);

  const startRequest = (directoryPath: string, refresh: boolean): Promise<void> => {
    const requestGeneration = generation.current;
    loaded.current.add(directoryPath);
    requested.current.add(directoryPath);
    stale.current.delete(directoryPath);
    const reference = directoryPath ? workspaceFileReference(workspace, directoryPath) : null;
    const scope = reference?.scope ?? workspace?.scope;
    const atom = projectEnvironment.listEntries({
      environmentId,
      input: scope ? { scope, directoryPath } : { cwd, directoryPath },
    });
    const detached = detachedRequests.current.get(atom);
    let readAgain = false;
    const request = (async () => {
      // A shared query still waiting would join the removed folder's read.
      if (detached) await detached;
      if (running.current >= 4) await new Promise<void>((resolve) => waiting.current.push(resolve));
      else running.current++;
      // A first read joins a listing already in flight, as one a closed explorer left behind,
      // which may predate the latest workspace mutation, so one fresh read follows it. A refresh
      // that joins one reads what another reader fetched for the same mutation.
      readAgain =
        !refresh &&
        active.current &&
        generation.current === requestGeneration &&
        Option.exists(
          appAtomRegistry
            .getNodes()
            .get(atom.initialValueTarget ?? atom)
            ?.valueOption() ?? Option.none(),
          (result) => result.waiting,
        );
      const result =
        active.current && generation.current === requestGeneration
          ? await executeAtomQuery(appAtomRegistry, atom, {
              refresh: true,
              reportFailure: false,
              reportDefect: false,
            })
          : undefined;
      const next = waiting.current.shift();
      if (next) next();
      else running.current--;
      return result;
    })()
      .then((result) => {
        // A request is dropped from `requests` when its folder disappears, so its read is stale.
        if (
          !active.current ||
          generation.current !== requestGeneration ||
          !result ||
          requests.current.get(directoryPath)?.request !== request
        )
          return;
        if (readAgain) void load(directoryPath, true);
        if (result._tag === "Success") {
          if (directoryPath === "") {
            const nextFolders = result.value.folders ?? [];
            setFolders((previous) =>
              previous.length === nextFolders.length &&
              previous.every((folder, index) => {
                const next = nextFolders[index]!;
                return (
                  folder.folderPath === next.folderPath &&
                  folder.label === next.label &&
                  folder.status === next.status
                );
              })
                ? previous
                : nextFolders,
            );
          }
          const children: readonly ProjectEntry[] =
            directoryPath === "" && result.value.folders && result.value.folders.length > 1
              ? result.value.folders.map((folder) => ({
                  path: folder.label,
                  kind: "directory" as const,
                }))
              : result.value.entries.filter(
                  (entry) =>
                    entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))) === directoryPath,
                );
          const listed = listings.current.get(directoryPath);
          const next = new Map(listings.current).set(directoryPath, children);
          const childDirectories = new Set(
            children.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
          );
          const prefix = directoryPath === "" ? "" : `${directoryPath}/`;
          const removed = [...requested.current].filter((path) => {
            if (path === directoryPath || !path.startsWith(prefix)) return false;
            const slash = path.indexOf("/", prefix.length);
            return !childDirectories.has(slash === -1 ? path : path.slice(0, slash));
          });
          for (const path of removed) {
            next.delete(path);
            loaded.current.delete(path);
            requested.current.delete(path);
            stale.current.delete(path);
            const detachedRequest = requests.current.get(path);
            if (detachedRequest)
              detachedRequests.current.set(detachedRequest.atom, detachedRequest.request);
            requests.current.delete(path);
            followUpRefreshes.current.delete(path);
          }
          // A refresh that finds a folder as it was publishes nothing, so the tree is not rebuilt.
          const unchanged =
            removed.length === 0 &&
            listed?.length === children.length &&
            children.every((entry, index) => {
              const known = listed[index]!;
              return (
                entry.path === known.path &&
                entry.kind === known.kind &&
                entry.ignored === known.ignored
              );
            });
          if (!unchanged) {
            listings.current = next;
            setDirectories(next);
          }
          if (removed.length > 0)
            setLoadingDirectories((previous) => {
              const remaining = new Set(previous);
              for (const path of removed) remaining.delete(path);
              return remaining;
            });
          setErrors((previous) => {
            const cleared = [directoryPath, ...removed].filter((path) => previous.has(path));
            if (cleared.length === 0) return previous;
            const remaining = new Map(previous);
            for (const path of cleared) remaining.delete(path);
            return remaining;
          });
        } else {
          loaded.current.delete(directoryPath);
          const cause = Cause.squash(result.cause);
          setErrors((previous) =>
            new Map(previous).set(
              directoryPath,
              thrownErrorMessage(cause, m) ?? m(msg("Unable to load folder.")),
            ),
          );
        }
      })
      .finally(() => {
        if (detachedRequests.current.get(atom) === request) detachedRequests.current.delete(atom);
        const current = requests.current.get(directoryPath)?.request === request;
        if (current) requests.current.delete(directoryPath);
        if (!active.current || generation.current !== requestGeneration) return;
        setPending((count) => count - 1);
        if (!refresh && current)
          setLoadingDirectories((previous) => {
            const next = new Set(previous);
            next.delete(directoryPath);
            return next;
          });
      });
    requests.current.set(directoryPath, { atom, request });
    return request;
  };

  const load = function loadDirectory(directoryPath: string, refresh = false): Promise<void> {
    const existing = requests.current.get(directoryPath)?.request;
    if (existing) {
      if (!refresh) return existing;
      let followUp = followUpRefreshes.current.get(directoryPath);
      if (!followUp) {
        followUp = existing.then(() => {
          if (followUpRefreshes.current.get(directoryPath) !== followUp) return;
          followUpRefreshes.current.delete(directoryPath);
          if (active.current && requested.current.has(directoryPath))
            return loadDirectory(directoryPath, true);
        });
        followUpRefreshes.current.set(directoryPath, followUp);
      }
      return followUp;
    }
    if (!refresh && loaded.current.has(directoryPath)) return Promise.resolve();
    setPending((count) => count + 1);
    if (!refresh) setLoadingDirectories((previous) => new Set(previous).add(directoryPath));
    return startRequest(directoryPath, refresh);
  };

  const startRootRequest = useStableCallback(() => startRequest("", false));
  const contextKey = `${environmentId}:${workspaceKey}`;
  const [loadedContextKey, setLoadedContextKey] = useState(contextKey);
  if (loadedContextKey !== contextKey) {
    setLoadedContextKey(contextKey);
    setFolders([]);
    setDirectories(new Map());
    setErrors(new Map());
    setPending(1);
    setLoadingDirectories(new Set([""]));
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate old reads in the commit, before their promises can update the new scope.
  useLayoutEffect(() => {
    generation.current++;
    active.current = true;
    listings.current.clear();
    for (const { atom, request } of requests.current.values())
      detachedRequests.current.set(atom, request);
    requests.current.clear();
    followUpRefreshes.current.clear();
    loaded.current.clear();
    requested.current.clear();
    stale.current.clear();
    void startRootRequest();
    return () => {
      active.current = false;
      generation.current++;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The stable request handler reads the new context; its generation must reset when that context changes.
  }, [contextKey, startRootRequest]);

  // A folder read fails at once while its environment is unreachable; read it again once a new
  // session is up rather than leaving the error until someone retries by hand.
  const sessionGeneration = environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, () => {
    for (const path of errors.keys()) void load(path);
  });

  const entries: ProjectEntry[] = [];
  const visit = (path: string) => {
    for (const entry of directories.get(path) ?? []) {
      entries.push(entry);
      if (entry.kind === "directory") visit(entry.path);
    }
  };
  visit("");

  const reachableDirectories = new Set([
    "",
    ...entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
  ]);

  // Reads the root and every failed folder with its ancestors, so Retry reaches collapsed folders.
  // Every other listed folder waits for `revalidate`, so a refresh costs what is on screen.
  const refresh = () => {
    if (!active.current) return;
    for (const path of requested.current) if (path !== "") stale.current.add(path);
    void load("", true);
    for (const path of errors.keys()) revalidate(path);
  };

  /** Reads again the stale listings that put a row on screen: `directoryPath` and its ancestors. */
  const revalidate = (directoryPath: string) => {
    if (!active.current) return;
    for (
      let end = directoryPath.length;
      end > 0 && stale.current.size > 0;
      end = directoryPath.lastIndexOf("/", end - 1)
    ) {
      const path = directoryPath.slice(0, end);
      if (stale.current.delete(path)) void load(path, true);
    }
  };

  return {
    entries,
    folders,
    load,
    refresh,
    revalidate,
    isPending: pending > 0,
    loadingDirectories,
    ready: directories.has(""),
    error: [...errors].find(([path]) => reachableDirectories.has(path))?.[1] ?? null,
  };
}
