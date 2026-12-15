# Status

Updated 2026-12-15 by the project manager.

## Current wave: group rename sync (owner report 2026-12-15)

- Bug: renaming a Zalo group did not update the Beeper room name.
- Cause: `group_event` of type `update` / `update_setting` (new name in `data.groupName`) was dropped; the room name was set only at creation.
- Fix: branch `fix/group-rename`, commit `396cfff` (normalizer `src/zalo/group-name-events.ts`, `PortalManager.renameGroupPortal`, `MappingStore.setPortalName`).
- Checks: typecheck, lint, test (564 passed) green; prettier green on the committed files; quality-control APPROVE.
- Known low-risk gap: no per-thread lock, so two back-to-back events may send `m.room.name` twice; it self-corrects.

## Next step

- Waiting for the owner's OK to push and open a PR on the fork (never upstream), then deploy with the rollback set from `docs/deployment/operations.md`.
