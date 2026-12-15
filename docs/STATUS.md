# Status

Updated 2026-12-15 by the project manager.

## Current wave: group rename sync (owner report 2026-12-15)

- Bug: renaming a Zalo group did not update the Beeper room name.
- Cause: `group_event` of type `update` / `update_setting` (new name in `data.groupName`) was dropped; the room name was set only at creation.
- Fix: branch `fix/group-rename`, commit `396cfff` (normalizer `src/zalo/group-name-events.ts`, `PortalManager.renameGroupPortal`, `MappingStore.setPortalName`).
- Checks: typecheck, lint, test (578 passed) green; prettier green on the committed files; quality-control APPROVE on both the live rename and the backfill.
- Start-up backfill (same branch): `src/bridge/group-name-backfill.ts`. Once per process, after the first catch-up, one `getGroupInfo` call per 20 group portals (3 s apart; 51 groups = 3 calls) and `renameGroupPortal` for each differing name. Logs `[sync] group names: checked=N renamed=N failed=N`.
- Known low-risk gap: no per-thread lock, so two back-to-back events may send `m.room.name` twice; it self-corrects.

## Current wave: Zalo reaction sync (owner report 2026-12-15)

- Bug: reactions set in the Zalo app did not reach Beeper.
- Cause: zca-js issue #360. Reactions from the Zalo mobile app arrive with `gMsgID` 0, so the bridge found no target and dropped them silently. DB: 0 own group reactions bridged since 2026-12-01.
- Fix: branch `fix/zalo-reaction-sync` (on `fix/group-rename`): `780b572` one `[reaction] in ...` outcome log line per event (counts only, no ids), `d693024` resolve the target by client msg id (unique match only) when `gMsgID` is absent, `281679c` fall back only when the global id is absent or has no Matrix event.
- Checks: typecheck, lint, test (611 passed) green; prettier green on committed files; quality-control APPROVE twice.
- Beeper to Zalo reactions: unchanged; work per the code.
- Known gap: `old_reactions` (reactions missed during a disconnect) is not handled.

## Next step

- Reaction fix: waiting for the owner's OK to deploy (combined build with the group-name backfill, tip `281679c`); then check the `[reaction] in ... via=` counts after the owner reacts from the Zalo phone.
- Waiting for the owner's OK to push (the backfill makes 3 Zalo calls on the next start, so deploy it in the same release) and open a PR on the fork (never upstream), then deploy with the rollback set from `docs/deployment/operations.md`.
