# Subagents and delegation

For parallel edits, ask the agent to delegate each task in a separate Git worktree. **Uncommitted edits stay behind.** Without isolation, agents can edit the same files.

- **Same machine**. The worktree starts at the parent thread's commit. Commit any required edits first.
- **[Linked machine](./remote-access.md#link-another-environment)**. The worktree uses the target project's remote default branch when available. If it needs changes from your feature branch, give the agent a patch or a commit it can fetch.

Use `@` to suggest another model. A delegated agent can't exceed the parent's [permissions](./permission-modes.md).

Expand the work duration or tap the mobile agent count. Open a delegated thread to send instructions or approve work. Provider-native agents are read-only here. Message their parent instead.

## Request a task

On web or desktop, choose **New task** in the parent thread header or command palette, or press
`mod+alt+t`. Pick the provider instance, model and reasoning level, then describe the work in up to
12,000 characters. The request queues behind an active turn. The parent takes a turn to handle it
and wakes for another turn when the task completes. If the parent declines or its runtime denies
approval, the task stays unstarted.

The child inherits the parent's permissions and interaction mode. It receives the task prompt.
**Let the parent add relevant thread context** allows a summary and is off by default.

## Stopping and archiving

Stopping the parent also stops delegated work. Archiving the parent cancels and archives its local
task threads. Other active local delegated tasks must finish or be cancelled first. Tasks on linked
environments keep running. Ask the parent to [watch PRs](./source-control.md#linked-pull-requests-and-watching).
