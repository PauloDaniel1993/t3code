# Architecture

Run work on the environment that owns it, even when desktop bundles a local server.
Never redirect a settings write to another host. **All environments** edits currently
connected hosts once. Client preferences stay local.

## Durable intent and side effects

- Acknowledgement means [intent committed](../../apps/server/src/orchestration-v2/EventSink.ts).
  Commit events, projections, receipts and outbox together. Notify after commit.
  Keep I/O outside decisions except short local checks needed to accept a command.
- [Workers](../../apps/server/src/orchestration-v2/EffectWorker.ts) preserve per-thread ordering
  across lanes. A hung provider must not block Stop or cleanup. Retire lost-process effects on restart.
- The bounded log cannot rebuild projections. Preserve them and keep old events decodable across upgrades.
  [Step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) can remove steps and
  execution nodes silently. Persist lasting output in messages, attachments or `inline_work_output`.

## Fork database upgrades

Keep the upstream migration ledger separate from the [fork ledger](../../apps/server/src/persistence/ForkMigrations.ts).
On the V1 copy, reconcile old ledger entries and normalize project rows before upstream creates baseline
events. Run fork migrations after upstream creates the base schema.

Repair shell previews before task links so task items follow reserved transcript positions. Route
task-link repair through the event sink before recovery or command admission.
[Import compatibility](../../apps/server/src/orchestration-v2/legacy/ForkImportCompatibility.ts)
checks reasoning items, message source tags, task-link receipts and their transcript positions.
For an incompatible import, follow [V1 recovery](../user/updating.md#recover-v1-threads).

## Turn completion and checkpoints

Provider duration and activity end with the provider turn. Until its checkpoint commits,
readers show capture pending and commands wait behind it. Keep checkpoints off the user's branch.
Reject unsupported conversation rollback before touching files. Only the server decides settlement.

## Desktop process isolation

Isolate potentially blocking native calls in workers or children with deadlines.
Load native modules dynamically in Electron main. Only launch-critical work belongs before the first window.
