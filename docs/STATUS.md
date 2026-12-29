# Status

Updated 2026-12-29 by the project manager.

## Live state (checked 2026-12-29 21:32)

- The released poll fix (PR #10, code of `bdf4149`) was deployed 2026-12-29 21:31 (+07): image `2ec2b89227be`, schema v12, no migration. It is the vote-retry version below without the diagnostic log. Healthy, 0 restarts, sources in the container match the branch. Rollback set: local git tag `rollback/pre-poll-release` (`884067c`; the replaced image `6a45582c902a` was built from uncommitted changes on top of it), image tag `rollback-pre-poll-release`, `/data/bridge.db.bak-pre-poll-release`.
- Rollback images kept (2026-12-29, owner's choice): `pre-poll-release`, `pre-vote-retry`, `pre-poll-fix`, `pre-poll-log`. The older image tags named in this file were deleted; to go back further, rebuild from the `rollback/*` git tag. The database backups are all kept.
- `fix/group-poll-messages` (`301591a`) was deployed 2026-12-29 18:53 (+07): image `1d75e4d87031`, schema v12, no migration. It only added a diagnostic log for group polls, since removed. Rollback set: local git tag `rollback/pre-poll-log`, image tag `rollback-pre-poll-log`, `/data/bridge.db.bak-pre-poll-log`.
- The group poll fix (same branch) was deployed for a live test 2026-12-29 20:06 (+07): image `528813cd3110`, no migration. It turns `group.poll` chat messages into real polls, using the `pollId` in their `params`. Confirmed 2026-12-29 20:13 with a real poll: its failed create message was put back in the retry queue (backup `/data/bridge.db.bak-pre-poll-rebuild`) and posted as a poll with its original time, 5 options and 12 votes. Two votes cast in Beeper at 20:13:59 and 20:14:32 did not reach Zalo. About 10 s after each, the bridge posted a notice whose length fits `fetch failed`, while other requests timed out too (20:14 to 20:16), so a slow network is the likely cause, not proven. Measured later (20:55): connections to Zalo stall for up to 9 s from both the container and Windows while Cloudflare stays under 40 ms, and one unauthenticated test request to the vote address failed with `fetch failed` (ECONNRESET). A vote retry (three attempts, newest vote wins, errors logged) was deployed on 2026-12-29 at 21:14 (image `6a45582c902a`; rollback set `pre-vote-retry`). The owner confirmed on 2026-12-29 that a vote from Beeper works; that vote needed no retry, so the retry itself is covered by tests only. Rollback set: local git tag `rollback/pre-poll-fix`, image tag `rollback-pre-poll-fix`, `/data/bridge.db.bak-pre-poll-fix`.
- Compose provider: Docker Desktop's `docker-compose` is no longer on this PC. Before `podman compose`, set `PODMAN_COMPOSE_PROVIDER=E:\Applications\docker-compose\docker-compose.exe` (official standalone 5.1.4).
- `fix/owner-double-puppet` (`e9fe6d4`, `90e76b8`) was deployed 2026-12-24 21:21 (+07): image `ca8519c27258`, schema v12, no migration. Rollback set: local git tag `rollback/pre-owner-dp`, image tag `rollback-pre-owner-dp`, `/data/bridge.db.bak-pre-owner-dp`. Merged into `main` by fast-forward on 2026-12-25 (PR #8).
- Checked 2026-12-25 22:29 (+07): healthy, 0 restarts. Since the deploy: 386 messages from Zalo (47 photos), 13 from Beeper, 0 stored failures.
- The Podman VM has 4 GB RAM and 2 CPUs since 2026-12-24 21:14 (was 2 GB and 1 CPU), set in `.wslconfig`.
- The repo moved to `E:\lethu\LETU\infra\docker\zalo-beeper-bridge` on 2026-12-18. Rollback set: git tag `rollback/pre-move`, image tag `rollback-pre-move`, `/data/bridge.db.bak-pre-move`.
- `fix/inbound-retry` (contains `fix/zalo-reaction-sync` and `fix/group-rename`) was deployed 2026-12-22 22:16 (+07): image `46062a413d3d`, schema v12, 20 s connect limit from `compose.yaml`. Rollback set: git tag `rollback/pre-inbound-retry`, image tag `rollback-pre-inbound-retry`, `/data/bridge.db.bak-pre-inbound-retry`.
- Checked 2026-12-23 08:47 (+07): 11 inbound messages bridged since the deploy, 0 stored failures, 0 restarts. The branch is merged into `main` by fast-forward. The retry queue was first used live on 2026-12-23, for the recovery below.
- `Error registering user: User ID is in use` in the Appservice log is benign: an existing ghost is registered again on first use after a start, then treated as registered.

## Container image on GHCR

- Owner request 2026-12-27: build and publish the image on GitHub, as a fork already does. Owner's choices: build on every green push to `main`, public image.
- Job `image` in `.github/workflows/ci.yml` runs only on `main` of this repository, after `check` and `docs` pass. It pushes `ghcr.io/lethucthanhtu/zalo-beeper-bridge` for amd64 and arm64 with the tags `latest` and `sha-<7>`.
- `latest` moves only if the commit of the run is still the tip of `main` at the tag step, so an older run never overwrites a newer image. If a newer commit lands during a run and then fails CI, the older green commit gets only its `sha-` tag, and `latest` moves again at the next green push.
- The GHCR package is public (checked 2026-12-29 with a request that was not logged in).
- `.dockerignore` now also keeps nested configs, databases and keys out of the build context.
- Not tested: running the image on an arm64 machine.
- The live container still runs the locally built image; this change does not touch it.

## Live: owner markers and image sizes

- Fix 1 (`e9fe6d4`): events the bridge posts as the owner carry `fi.mau.double_puppet_source` in cleartext, so Beeper does not mark them "not sent".
- Fix 2 (`90e76b8`): image `info.w` and `info.h` are whole numbers, because Beeper reads them as integers.
- Checks: typecheck, lint, docs build and tests (639 passed, 5 skipped) green locally; CI green on PR #8 and on `main`.
- Confirmed by the owner on 2026-12-25: own messages from the Zalo app show no "not sent" mark, photos open in Beeper, and messages from Beeper reach Zalo.
- Follow-ups from the Codex review (older gaps, not regressions):
  - `setPinned` in `src/bridge/inbound-handler.ts` sends pins without the marker.
  - Removing the owner's own reaction in `src/bridge/presence-handler.ts` uses `redactEvent`, which cannot carry the marker.
  - `dimensions()` in `src/bridge/media-content.ts` lets `Infinity` through.

## Live: retry of inbound messages whose Matrix send failed

- Outage 2026-12-22 (owner report): no messages arrived until 21:02:31. New TCP connections took 3-9 s; Node gives up on each address after 250 ms, so sends failed with `Failed to join room`. Cloudflare WARP is the likely cause of the slowness, not proven.
- Lost: 29 known messages (28 group messages, 1 call record; 2026-12-20 13:06 to 2026-12-22 20:45). Recovered 2026-12-23 09:43 (+07): with the bridge stopped for 37 s, all 29 were fetched from Zalo; 28 were loaded into `inbound_failure` and posted by the retry queue on the first attempt, with their original Zalo time (checked on the homeserver) and no duplicates. Message `8618662985669` was not posted because it was recalled or deleted in Zalo. DB backup from before: `/data/bridge.db.bak-pre-recover`. Script `recover.mjs` and the ids: `recoverable-ids-2026-12-22.txt` in `E:\Applications\zalo-beeper-bridge-recovery\`.
- Fix: branch `fix/inbound-retry` (on `fix/zalo-reaction-sync`). Failed messages are stored (`inbound_failure`, schema v12) and retried after 10 s, 1, 5, 15 min, then hourly for 7 days, also after a restart. `compose.yaml` sets the 20 s connect limit.
- Reviews: security-developer (no exploitable flaw) and quality-control (one blocking defect: a retry that threw synchronously stopped all later retries; fixed).
- Known limits: failed reactions, pins and polls are not retried; failed redactions are only logged; a late retry can duplicate a message whose response was lost; after a rollback to v11 the leftover `inbound_failure` rows must be dropped by hand.

## Closed: delays on 2026-12-23 (owner report)

- Cause: the whole PC stalled from about 15:29 to 15:57 (+07); not a bridge fault. The Podman VM logged CPU soft lockups of up to 103 s, and Windows services, WARP included, hung or stopped in the same period. What overloaded the PC is not known.
- Effect: the Beeper and Zalo connections dropped, and 13 messages were caught up at 15:55:44 and posted by 15:57:31. Two thumbnails failed; their photos were posted.
- Loss: none found. At 20:12 the bridge was stopped for 13 s and Zalo's feed was compared with the DB: 50 messages from 14:54 to 19:48, 0 missing. 0 stored failures, so the retry queue was not used. Script: `gap-1223.mjs` in `E:\Applications\zalo-beeper-bridge-recovery`.
- Not covered: no message was sent from Beeper to Zalo between the stall and that check, so that direction was not tested after it.
- Changed: nothing in code or config.

## Live: group rename sync (owner report 2026-12-15)

- Bug: renaming a Zalo group did not update the Beeper room name.
- Cause: `group_event` of type `update` / `update_setting` (new name in `data.groupName`) was dropped; the room name was set only at creation.
- Fix: branch `fix/group-rename`, commit `396cfff` (normalizer `src/zalo/group-name-events.ts`, `PortalManager.renameGroupPortal`, `MappingStore.setPortalName`).
- Checks: typecheck, lint, test (578 passed) green; prettier green on the committed files; quality-control APPROVE on both the live rename and the backfill.
- Start-up backfill (same branch): `src/bridge/group-name-backfill.ts`. Once per process, after the first catch-up, one `getGroupInfo` call per 20 group portals (3 s apart; 51 groups = 3 calls) and `renameGroupPortal` for each differing name. Logs `[sync] group names: checked=N renamed=N failed=N`.
- Known low-risk gap: no per-thread lock, so two back-to-back events may send `m.room.name` twice; it self-corrects.

## Live: Zalo reaction sync (owner report 2026-12-15)

- Bug: reactions set in the Zalo app did not reach Beeper.
- Cause: zca-js issue #360. Reactions from the Zalo mobile app arrive with `gMsgID` 0, so the bridge found no target and dropped them silently. DB: 0 own group reactions bridged since 2026-12-01.
- Fix: branch `fix/zalo-reaction-sync` (on `fix/group-rename`): `780b572` one `[reaction] in ...` outcome log line per event (counts only, no ids), `d693024` resolve the target by client msg id (unique match only) when `gMsgID` is absent, `281679c` fall back only when the global id is absent or has no Matrix event.
- Checks: typecheck, lint, test (611 passed) green; prettier green on committed files; quality-control APPROVE twice.
- Beeper to Zalo reactions: unchanged; work per the code.
- Known gap: `old_reactions` (reactions missed during a disconnect) is not handled.
- Live counts 2026-12-18 to 2026-12-22: 136 posted (all `via=gmsg`), 1 removed, 1 duplicate, 11 without a bridged target, 6 failed. The client msg id fallback (`via=cli`) has not been used live yet, and no own group reaction has been seen.
- 2026-12-23: the owner reports that the phone reaction test worked. The bridge log since the 2026-12-22 22:16 deploy has no `self=1` or `via=cli` line, so the client msg id fallback is still not confirmed from the log.

## Next step

None. The 2026-12-22 and 2026-12-23 incidents are closed.

Decided 2026-12-22: Cloudflare WARP stays as it is; the bridge relies on the 20 s connect limit.
