# Status

Updated 2026-12-22 by the project manager.

## Live state (checked 2026-12-22)

- The repo moved to `E:\lethu\LETU\infra\docker\zalo-beeper-bridge` on 2026-12-18. Rollback set: git tag `rollback/pre-move`, image tag `rollback-pre-move`, `/data/bridge.db.bak-pre-move`.
- The container is healthy, up since 2026-12-18 22:32 (+07) with 0 restarts. It runs the group rename and reaction fixes below, built 2026-12-15 from `fix/zalo-reaction-sync`. That branch is not merged or pushed; `main` is still `b379fd1`.
- `Error registering user: User ID is in use` in the Appservice log is benign: an existing ghost is registered again on first use after a start, then treated as registered.

## Open bug: inbound messages lost when the Matrix send fails

- Seen: 2026-12-20 13:07 to 2026-12-22 20:02, 21 inbound messages logged `[bridge] inbound <id> failed` (18 `Failed to join room`, 3 connect timeouts). 2 are in the DB, 19 are not. Not checked in Beeper itself.
- Cause (from the code): `enqueue` in `src/bridge/inbound-handler.ts` only logs the error. There is no retry and no failure record. `catchUp` in `src/bridge/sync-manager.ts` starts from the newest bridged message, so it skips an older failed one.
- Likely trigger, not proven: connect timeouts to `matrix.beeper.com` in bursts from 2026-12-19 to 2026-12-22. matrix-appservice-bridge hides the real cause of a failed join.
- Same period: 6 group reactions and 1 group rename failed with `Failed to join room`. The rename may leave one room name stale until the next start's backfill.
- No fix started.

## Live, not merged: group rename sync (owner report 2026-12-15)

- Bug: renaming a Zalo group did not update the Beeper room name.
- Cause: `group_event` of type `update` / `update_setting` (new name in `data.groupName`) was dropped; the room name was set only at creation.
- Fix: branch `fix/group-rename`, commit `396cfff` (normalizer `src/zalo/group-name-events.ts`, `PortalManager.renameGroupPortal`, `MappingStore.setPortalName`).
- Checks: typecheck, lint, test (578 passed) green; prettier green on the committed files; quality-control APPROVE on both the live rename and the backfill.
- Start-up backfill (same branch): `src/bridge/group-name-backfill.ts`. Once per process, after the first catch-up, one `getGroupInfo` call per 20 group portals (3 s apart; 51 groups = 3 calls) and `renameGroupPortal` for each differing name. Logs `[sync] group names: checked=N renamed=N failed=N`.
- Known low-risk gap: no per-thread lock, so two back-to-back events may send `m.room.name` twice; it self-corrects.

## Live, not merged: Zalo reaction sync (owner report 2026-12-15)

- Bug: reactions set in the Zalo app did not reach Beeper.
- Cause: zca-js issue #360. Reactions from the Zalo mobile app arrive with `gMsgID` 0, so the bridge found no target and dropped them silently. DB: 0 own group reactions bridged since 2026-12-01.
- Fix: branch `fix/zalo-reaction-sync` (on `fix/group-rename`): `780b572` one `[reaction] in ...` outcome log line per event (counts only, no ids), `d693024` resolve the target by client msg id (unique match only) when `gMsgID` is absent, `281679c` fall back only when the global id is absent or has no Matrix event.
- Checks: typecheck, lint, test (611 passed) green; prettier green on committed files; quality-control APPROVE twice.
- Beeper to Zalo reactions: unchanged; work per the code.
- Known gap: `old_reactions` (reactions missed during a disconnect) is not handled.
- Live counts 2026-12-18 to 2026-12-22: 136 posted (all `via=gmsg`), 1 removed, 1 duplicate, 11 without a bridged target, 6 failed. The client msg id fallback (`via=cli`) has not been used live yet, and no own group reaction has been seen.

## Next step

Waiting for the owner:

- OK to push `fix/zalo-reaction-sync` (contains `fix/group-rename`) and merge it into `main` on the fork, never upstream. Then remove the worktree and both local branches.
- React to a group message from the Zalo phone, then check for `via=cli` in the `[reaction] in` log lines.
- Decide on the fix for lost inbound messages, and whether to recover the 19.
