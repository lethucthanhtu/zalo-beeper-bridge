# Status

Updated 2026-12-15 by the project manager.

## Current wave: group rename sync (owner report 2026-12-15)

- Bug: renaming a Zalo group did not update the Beeper room name.
- Cause: `group_event` of type `update` / `update_setting` (new name in `data.groupName`) was dropped; the room name was set only at creation.
- Fix: branch `fix/group-rename`, commit `396cfff` (normalizer `src/zalo/group-name-events.ts`, `PortalManager.renameGroupPortal`, `MappingStore.setPortalName`).
- Checks: typecheck, lint, test (578 passed) green; prettier green on the committed files; quality-control APPROVE on both the live rename and the backfill.
- Start-up backfill (same branch): `src/bridge/group-name-backfill.ts`. Once per process, after the first catch-up, one `getGroupInfo` call per 20 group portals (3 s apart; 51 groups = 3 calls) and `renameGroupPortal` for each differing name. Logs `[sync] group names: checked=N renamed=N failed=N`.
- Known low-risk gap: no per-thread lock, so two back-to-back events may send `m.room.name` twice; it self-corrects.

## Next step

- Waiting for the owner's OK to push (the backfill makes 3 Zalo calls on the next start, so deploy it in the same release) and open a PR on the fork (never upstream), then deploy with the rollback set from `docs/deployment/operations.md`.
