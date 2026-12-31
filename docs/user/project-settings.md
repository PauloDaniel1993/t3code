# Project settings and scheduled tasks

Use the Settings filter to select a machine or project. **All environments** changes connected machines only. **Mixed** means they disagree. Choose the layers icon to inspect overrides. **Inherit** falls back from project to environment, then [`t3.json`](./t3-json.md), then built-in defaults. Appearance and confirmations stay on this device.

In **Settings → Projects** pin, archive or restore a project (under **Organize** on mobile). Connect every machine with that project first. Archiving keeps threads, files and settings.

## VS Code workspace files

Import a `.code-workspace` file as one project. Its first folder is the primary folder and must
exist on the environment. Other folders may be unavailable, including SSH, WSL and dev container paths.
For repositories configured through `t3.json`, see [multi-repo projects](./multi-repo-projects.md).

- **Web or desktop**. Choose **Add project → Import workspace file** in the command palette.
  Enter the path or use **Choose workspace file…** on desktop.
- **Mobile**. Choose **Add project → Folder or workspace file**.
- **Command line**. Run `t3 project add team.code-workspace` or `t3 app team.code-workspace` with
  the desktop app running. Importing an already linked file opens its project.

T3 Code reads the file without modifying it. Open the project's **Workspace** settings (on mobile,
**Settings → Projects & threads → Overview**) to manage the link.

- **Link workspace file…** keeps project settings and history. Put the existing project folder first
  in the file. The CLI equivalent is `t3 project link <project> <file>`.
- **Refresh** rereads the file. T3 Code also reads it at startup and watches it when possible.
  Fix and refresh a missing or invalid file to start new threads again.
- **Relink…** picks another file. **Unlink workspace file** or `t3 project unlink <project>`
  returns the project to its primary folder if no plain project already uses that folder.

A thread keeps its folder list until moved to another workspace. Turns skip unavailable secondary
folders and wait if the primary folder is missing. Codex, Claude and the ACP Registry version of GitHub Copilot can also read
and edit available folders outside the primary folder. Other providers require all available
folders to be inside it. See [multi-root threads](./thread-sidebar.md#threads-in-multi-root-projects).

### Project actions by folder

Select a single checkout, then choose a **Workspace folder** for an action or import that folder's
`t3.json` actions. Setup runs once in the primary folder. Older clients drop folder selections
when editing actions.

## Worktree settings

In **Settings → Worktrees**, choose branch naming, submodule depth and the location for new worktrees. If a folder inside another repo can't start a worktree, add the repo root or initialize and commit a separate repo there.

For sparse checkout set `worktreeSparsePatternsPath` in `t3.json` to a repo-relative file of non-cone Git patterns (Git 2.35+). Select **Skip** for submodules to avoid initializing excluded ones. See [multi-repo projects](./multi-repo-projects.md).

### Storage cleanup

**Settings → Worktrees → Cleanup** is off by default. Choose inactivity, settlement or merge rules. **Settings → Maintenance → Cleanup → Delete now** runs them immediately. Active sessions and shared worktrees are protected.

- **Uncommitted changes** protects tracked edits and untracked files. **Edited tracked files** protects only tracked edits. To keep ignored files like `.env` choose **Any local files**. Even protected worktrees can lose ignored `node_modules` and, except under **Any local files**, tagged caches. Reinstall dependencies manually.
- Sending another message recreates a removed worktree on its branch or commit. **Scratch files have no Git recovery.** Inactivity and settlement rules also apply to scratch folders unless they contain a repository or enabled scheduled task.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** for clean default branches with an upstream. Local changes or commits block the fast-forward.

## Scheduled tasks and webhooks

Open **Settings → Scheduled tasks**. Choose a new thread each run, continue one conversation or start fresh in the same thread. **Queue** waits for an active turn. **Steer or start** sends during it where supported. Settle the target to hide it. Archiving blocks runs and deleting it deletes bound tasks.

- For a new worktree in a multi-root project, the selected base branch applies to the primary repository.
- **Once** uses your local time and catches up when the server returns. Recurring fixed times use the environment's time zone. A slot more than ten minutes late is missed.
- Use **Run now** to test (except webhooks). Pause or resume from the list. Successful silent checks can settle without a notification.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [T3 Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.
