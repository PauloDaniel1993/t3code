import { useAtomValue } from "@effect/atom-react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsWorkspaceAction, VcsWorkspaceActionMemberResult } from "@t3tools/contracts/git";
import {
  workspaceGitCheckouts,
  isCheckoutDrifted,
  type WorkspaceThread,
} from "@t3tools/shared/workspaceFolders";
import {
  workspaceCheckoutStatusCwds,
  workspaceActionState,
  workspaceActionOutcomeText,
} from "@t3tools/client-runtime/state/vcs";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { plural, part, T, Var, msg, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, GitBranchIcon, FileDiffIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useOpenLink } from "../../browser/useOpenLink";
import { usePaginatedBranches } from "../../state/queries";
import { useWorkspaceStatuses } from "../../state/workspaceVcs";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { randomUUID, cn } from "../../lib/utils";
import { withAsyncCleanup } from "../../lib/withAsyncCleanup";
import GitActionsControl from "../GitActionsControl";
import { type WorkspaceFoldersProject, type WorkspaceFolderRow } from "../workspaceFolders.logic";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { workspaceChangedFiles } from "./workspaceVersionControl.logic";
import type { DraftId } from "../../composerDraftStore";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";

export type WorkspaceOperation = "action" | "branch" | null;

export function WorkspaceVersionControl(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  project: WorkspaceFoldersProject;
  thread: WorkspaceThread | null;
  rows: ReadonlyArray<WorkspaceFolderRow>;
  onShowChanges?: ((folder: WorkspaceFolderRow) => void) | undefined;
  draftBranchControl?: ReactNode;
  draftId?: DraftId;
  showBranch?: boolean;
  showActions?: boolean;
  showChanges?: boolean;
  showBreakdown?: boolean;
  showRepositoryBranches?: boolean;
  operation: WorkspaceOperation;
  onOperationChange: (operation: WorkspaceOperation) => void;
  compact?: boolean;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const {
    environmentId,
    threadId,
    rows,
    showBranch = true,
    showActions = true,
    showChanges = true,
    showBreakdown = true,
    showRepositoryBranches = showBranch,
    operation,
    onOperationChange,
    compact = true,
  } = props;
  const threadRef = { environmentId, threadId };
  const thread = props.thread ?? {
    worktreePath: null,
    workspaceFolders: rows.map((row) => ({
      ...row.folder,
      label: row.label,
      checkoutRoot: row.checkoutRoot,
    })),
    worktrees: undefined,
  };
  const checkouts = workspaceGitCheckouts(thread, props.project);
  const statusCwds = workspaceCheckoutStatusCwds(checkouts, rows);
  const statuses = useWorkspaceStatuses(environmentId, statusCwds);
  const {
    eligible: available,
    ready,
    members,
    branch,
  } = workspaceActionState(checkouts, statusCwds, statuses);
  const [breakdown, setBreakdown] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchQuery, setBranchQuery] = useState("");
  const [pendingAction, setPendingAction] = useState<VcsWorkspaceAction | null>(null);
  const [message, setMessage] = useState("");
  const busy = operation !== null;
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Record<string, string>>({});
  const [results, setResults] = useState<ReadonlyArray<VcsWorkspaceActionMemberResult>>([]);
  const runWorkspaceAction = useAtomCommand(vcsEnvironment.runWorkspaceAction, {
    reportFailure: false,
  });
  const switchBranch = useAtomCommand(vcsEnvironment.switchWorktreeSetBranch, {
    reportFailure: false,
  });
  const actionPermissionAtom = vcsEnvironment.runWorkspaceAction.permissionAtom(environmentId);
  const branchPermissionAtom = vcsEnvironment.switchWorktreeSetBranch.permissionAtom(environmentId);
  const canRunWorkspaceAction = useAtomValue(actionPermissionAtom);
  const canSwitchBranch = useAtomValue(branchPermissionAtom);
  const openLink = useOpenLink(threadRef);
  const branches = usePaginatedBranches({
    environmentId,
    cwd: branchOpen ? (checkouts[0]?.cwd ?? null) : null,
    query: branchQuery,
  });
  const actionDisabled =
    !canRunWorkspaceAction ||
    busy ||
    props.thread === null ||
    !ready ||
    branch.drifted > 0 ||
    !available.some(Boolean);
  const changed = workspaceChangedFiles(
    props.project,
    thread,
    rows,
    statuses.map((query, index) => (available[index] ? query.status : null)),
  );
  const totals = changed.reduce(
    (sum, file) => ({
      insertions: sum.insertions + file.insertions,
      deletions: sum.deletions + file.deletions,
    }),
    { insertions: 0, deletions: 0 },
  );
  const changedRepos = new Set(changed.map((file) => file.checkout.repositoryRoot)).size;
  const outsideChanges =
    statuses.reduce(
      (count, query, index) =>
        count + (available[index] ? (query.status?.workingTree.files.length ?? 0) : 0),
      0,
    ) - changed.length;
  const stateMessage =
    props.thread === null
      ? gt`Start the thread to run workspace actions.`
      : !ready
        ? gt`Waiting for repository status.`
        : branch.drifted > 0
          ? gt`Batch actions paused. Switch drifted repositories back to their expected branches.`
          : available.some((value) => !value)
            ? gt`Unavailable repositories are excluded from batch actions.`
            : null;
  const run = async (action: VcsWorkspaceAction) => {
    if (actionDisabled || !appAtomRegistry.get(actionPermissionAtom)) return;
    onOperationChange("action");
    setError(null);
    setResults([]);
    setProgress({});
    await withAsyncCleanup(
      async () => {
        try {
          const result = await runWorkspaceAction({
            environmentId,
            input: {
              actionId: randomUUID(),
              threadId,
              action,
              ...(action === "commit" ? { commitMessage: message.trim() } : {}),
              members,
              cwds: statusCwds.filter(
                (cwd, index): cwd is string => available[index] === true && cwd !== null,
              ),
              onProgress: (event) => {
                if (
                  event.kind !== "phase_started" &&
                  event.kind !== "action_finished" &&
                  event.kind !== "action_failed"
                )
                  return;
                const label =
                  event.kind === "phase_started"
                    ? event.label
                    : event.kind === "action_finished"
                      ? event.result.toast.title
                      : event.message;
                setProgress((current) =>
                  current[event.cwd] === label ? current : { ...current, [event.cwd]: label },
                );
              },
            },
          });
          if (result._tag === "Failure") {
            setError(String(squashAtomCommandFailure(result)));
            return;
          }
          setResults(result.value.results);
          setPendingAction(null);
          setMessage("");
        } catch (cause) {
          setError(
            cause instanceof Error
              ? cause.message
              : resolveMessage(msg("Could not run the workspace action.")),
          );
        }
      },
      () => {
        onOperationChange(null);
      },
    );
  };
  const switchTo = async (name: string, members?: Array<string>) => {
    if (busy || !props.thread || !appAtomRegistry.get(branchPermissionAtom)) return;
    onOperationChange("branch");
    setError(null);
    await withAsyncCleanup(
      async () => {
        const result = await switchBranch({
          environmentId,
          input: { threadId, branch: name, ...(members ? { members } : {}) },
        });
        if (result._tag === "Failure") setError(String(squashAtomCommandFailure(result)));
        else setBranchOpen(false);
      },
      () => {
        onOperationChange(null);
      },
    );
  };
  return (
    <>
      {!showBranch ? null : props.thread === null && props.draftBranchControl ? (
        props.draftBranchControl
      ) : (
        <ThreadDetailsControl
          disabled={!canSwitchBranch || busy || !thread.worktrees?.length}
          onClick={() => setBranchOpen(true)}
          aria-label={gt`Switch shared branch`}
        >
          <GitBranchIcon className="size-3.5" />
          <span className="min-w-0 flex-1 truncate text-left">
            {checkouts.length === 0
              ? gt`No Git repositories`
              : gt`${{
                  branch: ready
                    ? members.length > 0
                      ? branch.branch
                      : gt`No available Git repositories`
                    : gt`Loading branches…`,
                }} · ${plural({ count: checkouts.length }, { one: part`${{ count: checkouts.length }} repo`, other: part`${{ count: checkouts.length }} repos` })}`}
          </span>
          <ChevronDownIcon className="size-3" />
        </ThreadDetailsControl>
      )}
      {showChanges ? (
        <ThreadDetailsControl
          onClick={() => setChangesOpen(!changesOpen)}
          aria-expanded={changesOpen}
        >
          <FileDiffIcon className="size-3.5" />
          <span className="flex-1 text-left">
            {gt`${{ files: changed.length }} files changed across ${plural({ repos: changedRepos }, { one: part`${{ repos: changedRepos }} repo`, other: part`${{ repos: changedRepos }} repos` })}`}
          </span>
          <span className="font-mono text-2xs">
            <span className="text-success">+{totals.insertions}</span>{" "}
            <span className="text-destructive">−{totals.deletions}</span>
          </span>
        </ThreadDetailsControl>
      ) : null}
      {showChanges && outsideChanges > 0 ? (
        <p className="px-2 py-1 text-2xs text-muted-foreground">
          {gt`+${{ count: outsideChanges }} changed ${plural({ count: outsideChanges }, { one: "file", other: "files" })} outside available workspace folders. Commit all includes these files.`}
        </p>
      ) : null}
      {showChanges && changesOpen ? (
        <div className="px-3 py-2 text-2xs">
          {changed.length === 0 ? (
            <p className="text-muted-foreground">
              {ready ? gt`No working tree changes.` : gt`Loading changes…`}
            </p>
          ) : (
            changed.map((file) => (
              <button
                type="button"
                key={`${file.checkout.repositoryRoot}/${file.path}`}
                className="block w-full truncate py-1 text-left hover:text-foreground text-muted-foreground"
                disabled={!props.onShowChanges}
                onClick={() => {
                  props.onShowChanges?.(file.row);
                }}
              >
                {file.canonicalPath}
              </button>
            ))
          )}
        </div>
      ) : null}
      {showActions && checkouts.length > 0 ? (
        <div className="flex flex-wrap gap-1 px-1 py-2">
          <Button
            variant="outline"
            size="xs"
            disabled={
              actionDisabled || !statuses.some((query) => query.status?.hasWorkingTreeChanges)
            }
            onClick={() => setPendingAction("commit")}
          >
            <T>Commit all</T>
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={actionDisabled}
            onClick={() => setPendingAction("push")}
          >
            <T>Push all</T>
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={actionDisabled}
            onClick={() => setPendingAction("create-prs")}
          >
            <T>
              Create PRs (<Var>{available.filter(Boolean).length}</Var>)
            </T>
          </Button>
        </div>
      ) : checkouts.length === 0 && (showActions || showChanges) && rows[0]?.effectivePath ? (
        <GitActionsControl
          gitCwd={rows[0].effectivePath}
          name={rows[0].folder.name}
          activeThreadRef={threadRef}
          compact={compact}
          showActions={showActions}
          showChanges={showChanges}
          {...(props.draftId ? { draftId: props.draftId } : {})}
        />
      ) : null}
      {showActions && stateMessage ? (
        <p
          className={cn(
            "px-2 py-1 text-2xs",
            branch.drifted ? "text-warning" : "text-muted-foreground",
          )}
        >
          {stateMessage}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="px-2 py-1 text-2xs text-destructive">
          {error}
        </p>
      ) : null}
      {showActions && operation === "action" ? (
        <div role="status" className="px-2 py-1 text-2xs">
          {checkouts.map((checkout, index) =>
            progress[statusCwds[index] ?? checkout.cwd] ? (
              <p key={checkout.repositoryRoot}>
                {checkout.label}: {progress[statusCwds[index] ?? checkout.cwd]}
              </p>
            ) : null,
          )}
        </div>
      ) : null}
      {results.length ? (
        <ul className="px-2 py-1 text-2xs" aria-label={gt`Workspace action results`}>
          {results.map((result) => (
            <li
              key={result.repositoryRoot}
              className={
                result.outcome._tag === "completed" ? "text-muted-foreground" : "text-warning"
              }
            >
              {result.label}: {workspaceActionOutcomeText(result, resolveMessage)}
              {result.outcome._tag === "completed" && result.outcome.result.pr.url ? (
                <Button
                  variant="link"
                  size="xs"
                  onClick={() =>
                    void openLink(
                      result.outcome._tag === "completed" ? result.outcome.result.pr.url! : "",
                    )
                  }
                >
                  <T>Open PR</T>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {showBreakdown ? (
        <ThreadDetailsControl onClick={() => setBreakdown(!breakdown)} aria-expanded={breakdown}>
          <ChevronRightIcon className={cn("size-3", breakdown && "rotate-90")} />
          <span className="flex-1 text-left">
            <T>Per-repo breakdown</T>
          </span>
          <Badge variant="secondary" size="sm">
            {checkouts.length}
          </Badge>
        </ThreadDetailsControl>
      ) : null}
      {showBreakdown && breakdown
        ? checkouts.map((checkout, index) => {
            const status = statuses[index]?.status;
            const drifted =
              available[index] && status != null && isCheckoutDrifted(checkout, status.refName);
            const row = rows.find((row) => row.label === checkout.label);
            return (
              <div
                key={checkout.repositoryRoot}
                className="ml-3 border-l border-border/60 pl-2 py-1"
              >
                <div className="px-1 text-xs font-medium">{row?.folder.name ?? checkout.label}</div>
                {showRepositoryBranches || showChanges ? (
                  <p
                    className={cn(
                      "px-1 text-2xs",
                      showRepositoryBranches && drifted ? "text-warning" : "text-muted-foreground",
                    )}
                  >
                    {!available[index]
                      ? gt`Unavailable · excluded from actions`
                      : status
                        ? [
                            ...(showRepositoryBranches
                              ? [status.refName ?? gt`Detached HEAD`]
                              : []),
                            ...(showChanges
                              ? [gt`${{ files: status.workingTree.files.length }} files changed`]
                              : []),
                            ...(showRepositoryBranches && drifted
                              ? [gt({ context: "repository branch status" })`Drifted`]
                              : []),
                          ].join(" · ")
                        : statuses[index]?.error
                          ? gt`Status unavailable`
                          : gt`Loading status…`}
                  </p>
                ) : null}
                {(showActions || showChanges) && available[index] && props.thread ? (
                  <GitActionsControl
                    gitCwd={statusCwds[index] ?? checkout.cwd}
                    name={row?.folder.name ?? checkout.label}
                    activeThreadRef={threadRef}
                    compact={compact}
                    showActions={showActions}
                    showChanges={showChanges}
                    disabled={busy}
                    syncThreadBranch={row?.isPrimary === true}
                    {...(row && props.onShowChanges
                      ? { onOpenChanges: () => props.onShowChanges?.(row) }
                      : {})}
                  />
                ) : null}
                {showRepositoryBranches && drifted && checkout.expectedBranch ? (
                  <div className="px-1 py-1">
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={!canSwitchBranch || busy}
                      onClick={() =>
                        void switchTo(checkout.expectedBranch!, [checkout.repositoryRoot])
                      }
                    >
                      <T>
                        Switch back to <Var>{checkout.expectedBranch}</Var>
                      </T>
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })
        : null}
      {showBreakdown
        ? rows
            .filter((row) => !row.isGit)
            .map((row) => (
              <p
                key={row.label}
                className={cn(
                  "px-2 py-1 text-2xs",
                  row.unavailable ? "text-warning" : "text-muted-foreground",
                )}
              >
                {row.folder.name} ·{" "}
                <Badge variant={row.unavailable ? "warning" : "secondary"} size="sm">
                  {row.unavailable
                    ? gt`Unavailable`
                    : gt({
                        context: "adjective, workspace folder shared with the project",
                      })`Shared`}
                </Badge>{" "}
                {row.unavailable ? row.reason : gt`· not checkpointed`}
              </p>
            ))
        : null}
      <Dialog
        open={showActions && pendingAction !== null}
        onOpenChange={(open) => {
          if (!busy && !open) setPendingAction(null);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              {pendingAction === "commit"
                ? gt`Commit all`
                : pendingAction === "push"
                  ? gt`Push all`
                  : gt`Create PRs`}
            </DialogTitle>
            <DialogDescription>
              {pendingAction === "commit"
                ? gt`Use one commit message for every repository. Each repository commits independently.`
                : pendingAction === "push"
                  ? gt`Push each available repository on its own branch.`
                  : gt`Open existing pull requests and create missing ones. Each repository runs independently.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {pendingAction === "commit" ? (
              <Textarea
                aria-label={gt`Commit message`}
                placeholder={gt`Commit message`}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                disabled={busy}
              />
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setPendingAction(null)}>
              <T>Cancel</T>
            </Button>
            <Button
              disabled={actionDisabled || (pendingAction === "commit" && !message.trim())}
              onClick={() => {
                if (pendingAction) void run(pendingAction);
              }}
            >
              {operation === "action"
                ? gt`Running…`
                : gt({ context: "verb, proceed with the action" })`Continue`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <Dialog
        open={showBranch && branchOpen}
        onOpenChange={(open) => {
          if (!busy) setBranchOpen(open);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Switch shared branch</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Switch every member of this worktree set. The branch must exist in each repository.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              aria-label={gt`Find branch`}
              value={branchQuery}
              onChange={(event) => setBranchQuery(event.target.value)}
            />
            <div className="mt-2 max-h-64 overflow-auto">
              {branches.refs
                .filter((ref) => !ref.isRemote)
                .map((ref) => (
                  <div key={ref.name}>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={!canSwitchBranch || busy}
                      onClick={() => void switchTo(ref.name)}
                    >
                      {ref.name}
                    </Button>
                  </div>
                ))}
              {branches.isPending ? <p className="text-xs">{gt`Loading branches…`}</p> : null}
              {branches.error ? <p className="text-xs text-destructive">{branches.error}</p> : null}
              {branches.data?.nextCursor != null ? (
                <Button variant="ghost" size="sm" onClick={branches.loadNext}>
                  <T>Load more</T>
                </Button>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setBranchOpen(false)}>
              <T>Cancel</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
