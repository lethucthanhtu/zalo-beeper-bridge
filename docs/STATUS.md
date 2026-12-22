# Status

Updated 2026-12-22 by the project manager.

## Live state (checked 2026-12-22)

- The repo moved to `E:\lethu\LETU\infra\docker\zalo-beeper-bridge` on 2026-12-18. Rollback set: git tag `rollback/pre-move`, image tag `rollback-pre-move`, `/data/bridge.db.bak-pre-move`.
- The container was recreated 2026-12-22 21:01:56 (+07) from the same image (built 2026-12-15 from `fix/zalo-reaction-sync`), with only `NODE_OPTIONS` (20 s connect limit) added through `E:\Applications\zalo-beeper-bridge-recovery\compose.connect-timeout.yaml`. A plain `podman compose up` from `main` or `fix/zalo-reaction-sync` drops that setting. DB backup: `/data/bridge.db.bak-pre-connect-timeout`.
- Neither `fix/zalo-reaction-sync` nor `fix/inbound-retry` is merged or pushed; `main` is still `b379fd1`.
- `Error registering user: User ID is in use` in the Appservice log is benign: an existing ghost is registered again on first use after a start, then treated as registered.

## Fixed on a branch, not deployed: inbound messages lost when the Matrix send fails

- Outage 2026-12-22 (owner report): no messages arrived until 21:02:31. New TCP connections took 3-9 s; Node gives up on each address after 250 ms, so sends failed with `Failed to join room`. Cloudflare WARP is the likely cause of the slowness, not proven.
- Lost: at least 28 messages still missing at 21:05 on 2026-12-22; failures from about 20:02 to 20:42 were never listed. Ids are in `E:\Applications\zalo-beeper-bridge-recovery\`. The fix below does not recover them.
- Fix: branch `fix/inbound-retry` (on `fix/zalo-reaction-sync`). Failed messages are stored (`inbound_failure`, schema v12) and retried after 10 s, 1, 5, 15 min, then hourly for 7 days, also after a restart. `compose.yaml` sets the 20 s connect limit.
- Reviews: security-developer (no exploitable flaw) and quality-control (one blocking defect: a retry that threw synchronously stopped all later retries; fixed).
- Known limits: failed reactions, pins and polls are not retried; failed redactions are only logged; a late retry can duplicate a message whose response was lost; after a rollback to v11 the leftover `inbound_failure` rows must be dropped by hand.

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
- OK to deploy `fix/inbound-retry` (contains `fix/zalo-reaction-sync`), after a rollback set.
- WARP: off and on again, off, or as is.
- Whether to recover the lost messages.
