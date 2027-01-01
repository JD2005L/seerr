# Levac Seerr fork

This is the Seerr that runs at https://requests.levac.net (pve1 CT306). It is
upstream Seerr plus our changes, built from this repository. Nothing is
patched inside a running container any more.

## Why this exists

Until November 2026 our changes were string patches applied to the compiled
files inside the stock `ghcr.io/seerr-team/seerr:latest` container, re-applied
by two systemd timers on CT306. On 2026-10-30 Watchtower pulled a new image,
the patches no longer matched the compiled code, and the custom UI vanished
without anyone noticing. The fix is to keep the changes in source, pin the
upstream base, and only ship a build that has passed tests.

Retired on CT306, do not re-enable: `seerr-fanout-patch.timer`,
`seerr-custom-patches.timer` (they rewrite compiled files and would break this
build), and the `watchtower` container (it only watched Seerr).

## What is ours

`git diff v3.5.1 levac` (or whatever `fork/UPSTREAM` says) shows all of it:

- **Libraries on title pages.** One "Libraries" button on every movie and TV
  page that any library holds, partly available ones included. For people who
  manage requests it opens a panel with every person's library and where the
  title stands in each: tick several and copy it to all of them in one go
  (each on its own, so one failing doesn't stop the others), take it out of
  one, or delete the last copy. Everybody else gets "Copy to my library" for
  titles in a library they can see, and "My library" for their own copy. A
  line by the title says whose libraries have it, naming only those the person
  may know about. With the pipeline's `libraries` action the Media Pipeline
  does the work. Without it the panel falls back to the older fan-out: Seerr
  records the wish in `media_fanout_intent` and the media routing watchdog
  does the add or remove and writes back `fulfilled` / `removed` / `error`
  (no Delete then). Code: `src/components/MediaPipeline/Libraries.tsx`,
  `LibrariesLine.tsx`, `server/lib/titleLibraries.ts`, `server/lib/fanout.ts`,
  `server/constants/fanout.ts`.
- **Deleting a season or an episode.** From one library, while the rest of the
  show stays. `GET` and `POST /pipeline/title/tv/{id}/delete/episodes` ask the
  Media Pipeline what would go, and then have it done. Needs the pipeline's
  `deleteEpisodes` action, and is a 404 until then. Nothing on this site has a
  button for it: the Levac TV app uses it.
  - The ledger is `media_episode_removal`: one row per library owner, show and
    episode, `remove_pending`, `removed` or `error`. Like `media_fanout_intent`
    it is made on first use, outside the migrations, and the media routing
    watchdog reads and writes it in the SQLite file. So its columns are an
    agreement with the watchdog: `owner`, `tmdbId`, `tvdbId`, `season`,
    `episode`, `status`, `lossAllowed`, `lastError`, `requestedAt`, `updatedAt`.
  - `lossAllowed` is somebody's yes to losing that episode's file for good, for
    that one delete. `requestedAt` is when it was asked, set again every time,
    because the watchdog ignores an old yes.
  - The pipeline reads and writes it through `GET` and
    `POST /request/fanout/episodes` (request managers only, so its admin key).
    Both answer with the rows, as a list. The body is `{"owner", "tmdbId",
    "tvdbId"?, "episodes": [[2, 1]], "desiredState": "absent" or "present",
    "goes"?: [[2, 1]], "done"?}`. `absent` has the watchdog delete them, or with
    `done` only records that they are gone. `goes` are those that may go for
    good; every other episode in the call loses an earlier yes. `present`
    deletes the rows. A call is saved whole or not at all.
  - A row keeps the episode out of that library until its owner asks again.
    These delete rows: `present`; copying the whole show in, from the panel or
    with `POST /request/fanout`; and a new request a person makes for the show,
    for its seasons, in the library it goes to (its root folder's, or else the
    requester's own). Seasons added to a waiting request count as a new request,
    and so do all of its seasons when it is moved to another library.
    One made with `skipSearch` deletes none: the pipeline does that for the
    episodes it is then asked for. A request that is refused or can't be saved
    deletes none either.
  - A request the watchlist sync makes by itself (`isAutoRequest`) deletes no
    rows, and neither does approving or moving it: nobody asked. Seasons a
    person adds to it do count.
  - Such a request leaves out every season with a row, whatever its status, for
    the library it would go to. With no season left it isn't made, and nothing
    is saved, so a later sync makes it once the rows are gone. When the rows
    can't be read it isn't made either: that is logged, the rest of the sync
    goes on, and the next sync tries again.
  - A request that was already waiting when an episode was deleted isn't
    changed. Once it is approved, all its seasons go to Sonarr.
  - `POST /request/fanout` with `present` always counts as copying the show in,
    also when it is sent right before `absent` to enter a copy in the ledger.
  - To go back to a version without this, empty `media_episode_removal` as well
    once anything was deleted this way. The watchdog keeps every episode listed
    there out of that library, and the older version never clears a row. With the
    table empty the watchdog may copy those episodes back in.
  - Code: `server/lib/episodeRemovals.ts` (the ledger), `deleteEpisodes` in
    `server/lib/titleLibraries.ts`, `server/routes/pipeline.ts`.
- **"Available" means available to that person.** Seerr's status is global, so
  a poster showed the green check for a title only in someone else's library.
  `GET /api/v1/library/mine` (`server/routes/library.ts`) returns the title keys
  in the Plex sections the person can see (`limited: false` for admins and
  request managers, or when the library list can't be read). Cards show a sky
  plus badge and title pages "In another library" with no Play link when the
  title is available but not in theirs; the green check stays while the list loads. Code: `src/hooks/useMyLibrary.ts`, `StatusBadgeMini`, `StatusBadge`,
  `TitleCard`.
- **Ask AI about a library change.** A fan-out change that failed or is still
  waiting after 10 minutes gets "Ask AI to fix it" in the panel. See "Notify
  PVIBot" below. The site calls PVIBot "AI" everywhere, as the TV app does.
- **Problem reports go to PVIBot.** Every new "Report an Issue", a
  comment from its reporter, and a reopen is sent to PVIBot as a signed
  `seerr_issue` event (`server/lib/issueRelay.ts`, through `levacEvents.ts`;
  one retry after a minute; no `eventsUrl` = nothing sent). Comments starting
  "PVIBot:" are never relayed. PVIBot answers with `seerr-issue-note <id>
  <comment|resolve> <base64 json>` on CT306 (`fork/seerr-issue-note`,
  installed by every deploy), so Seerr's own notifications tell the reporter.
- **Request As picks the destination.** Each person's Radarr/Sonarr server,
  profile, root folder and tags come from their override rule. The request
  modal fills them in when an admin changes Request As, and the server applies
  the same mapping when the request is created (`applyDestination`).
- **Request modal.** Root Folder and Tags are hidden (still submitted).
  Regular users see who the request is for as plain text; only admins get the
  Request As picker.
- **Show requests without a search (`skipSearch`).** A show request made with
  `skipSearch: true` goes to Sonarr without Seerr's series search, whatever
  the server's automatic search setting; every other request keeps it. Levac
  TV asks for shows an episode at a time: the Media Pipeline (CT326) then has
  Sonarr watch only the episodes asked for and searches for those. Its seasons
  also go to Sonarr unwatched (new shows get `monitorNewItems: none`), so
  Sonarr's RSS check can't grab a whole season before the pipeline marks the
  episodes asked for; for a show Sonarr already has, its seasons stay as they
  were instead of being re-watched. The flag
  is on the entity during creation (the auto-approved hand-off happens in the
  same save) and in the `media_request_nosearch` table for later approvals and
  re-sends. Code: `server/lib/noSearch.ts`, `MediaRequest.request()`,
  `MediaRequestSubscriber.sendToSonarr()`, `seerr-api.yml`.
- **Several people asking for one title.** What somebody else asked for can be
  requested too, at any stage: an ordinary request with that person's own
  permission, quota, approval and library (upstream answers 409, or 202 for a
  show). There is one download. Radarr or Sonarr get a request only when no
  other approved request is fetching the same thing; otherwise it is joined
  to that one (`media_request_joined`, a side table) and the media routing
  watchdog copies the title into every asker's library when it lands. That is
  worked out under the title's lock when a request is handed over, so two at
  once are still one download. When the request that carries it is taken back,
  the next joined one takes over; the last one out ends it. The same when the
  hand-off to Radarr or Sonarr fails, or the account is deleted. Taking over
  asks Radarr or Sonarr whether it still has the title and hands it off again
  when it doesn't. The request lists a manager gets (and so the pipeline) say
  who carries what: `joined` and `joinedSeasons`. A pending request
  carries nothing, so joining never approves somebody else's. Shows go by the
  season: the overlap is shared, the rest is requested, and Sonarr searches
  the new seasons only. A request for single episodes stays that
  (`media_request_episode` tells the watchdog which). It takes a library of
  one's own on the default server: 4K, people without one, two people with the
  same library, and watchlist auto-requests keep upstream's behaviour. Title
  pages carry `mediaInfo.joinable` and `joinableSeasons` for the buttons.
  Needs the watchdog of mcp-tools `feat/shared-requests` first, and Media
  Pipeline 1.21.0 for the progress and cancelling. That pipeline clears a title
  with `DELETE /media/{id}?unused=true`, which is refused (409) while anybody
  has a request for it. `POST /request` answers without other people's
  requests. While the pipeline's `GIVE_DOWNLOADS` is off, a download somebody
  else waits for can't be cancelled by the one who has it (its `cancelHeld`
  takes the button away). An admin's Delete Request
  on the website goes through the pipeline's cancel when somebody else still
  waits for the same movie or season, so a running download becomes theirs
  (`handOverRequest` in `server/lib/pipelineControl.ts`). If the pipeline says
  it can't be moved or is too late, or `GIVE_DOWNLOADS` is off, and whenever
  nobody else waits, it is a plain delete that doesn't touch the seedbox. If
  the pipeline stops part way or doesn't answer, the request stays and the page
  says to try again. A delete sent with the API key is always plain: that is
  how the pipeline ends its own cancel. Code:
  `server/lib/joinedRequest.ts`, `MediaRequest.request()`,
  `MediaRequestSubscriber`, `server/routes/request.ts`.
- **New people set up automatically.** On startup, every 15 minutes and
  after a Plex sign-in creates or links a user, Seerr enables every
  per-person Plex library, and for each Plex user with no override rule finds
  their library owner (their username, or the library Plex shares with them),
  sets an empty username to it, and adds the Radarr and Sonarr override rules
  (root folder, profile, owner tag; the tag is created if missing). It never
  edits rules, disables libraries or changes permissions. A person it cannot
  finish is sent to PVIBot as `needs_james`, and each outcome is sent once
  (`user_setup_notice`). Code: `server/lib/userSetup.ts`, `server/routes/auth.ts`,
  `server/index.ts`.
- **Quality profile.** A profile picked in the request window is kept instead
  of being replaced by the person's override rule
  (`server/entity/MediaRequest.ts`). Only people with the advanced request
  permission can pick one: since v3.5.2 Seerr's API ignores it from others.
- API spec entries for the new endpoints (`seerr-api.yml`).
- **Discover per person.** For anyone who doesn't manage requests, "Recently
  Added" lists what arrived in the Plex libraries they have (their own plus
  what Plex shares with them, newest copy first), and "Recent Requests" and
  the Requests page their own requests plus those going to those libraries
  (by root folder `/library/<owner>`). The server owner and request managers
  still see everything. Library contents come from the Plex server and
  sharing from plex.tv's `shared_servers` list, cached; when Plex can't be
  reached a person sees only their own requests, never everyone's. Code:
  `server/lib/libraryAccess.ts`, used by `GET /media?sort=mediaAdded` and
  `GET /request`. People who don't manage requests can only copy titles from
  libraries they can see.
- **Media pipeline controls.** The same tracker and controls as the Levac TV
  app. Seerr's own status says "Processing" for weeks on most requests; the
  Media Pipeline service knows the real step.
  - Title pages show, for each open request the person may see, the five
    steps with their times, live percent, speed and time left, MediaForge's
    step, the whole problem text, what the AI is doing and its notes, and the
    history. It refreshes every 5 seconds while something moves or the AI is
    at work.
  - Buttons: Check again, Ask AI, Choose a download (sortable, confirmed),
    Cancel request (confirmed; only until the download is done). Shows also
    get Choose episodes, Download next episode, Get all of season N when only
    packs exist, and Track / Stop tracking.
  - Request cards and the Requests page show the step, the problem and the AI's
    state with a quick menu, and the page has a "Stuck" filter
    (`GET /request?filter=stuck`).
  - Config: `levac-pipeline.json` in the config directory,
    `{"url": "...", "key": "...", "controlKey": "..."}`. No file: none of this
    shows. No `controlKey`, or a pipeline without `GET /api/capabilities`:
    the status shows and the buttons don't. Each button also needs its action
    in the capabilities list. Neither key ever reaches the browser.
  - The pipeline trusts the key completely, so this server decides who may do
    what, on every route (`server/lib/pipelineControl.ts`): see "Who may do
    what" below.
  - Code: `server/routes/pipeline.ts`, `server/lib/pipelineClient.ts` (every
    call to the pipeline), `pipelineControl.ts`, `showEpisodes.ts`,
    `titleLibraries.ts`, `pipelineStatus.ts`; `src/components/MediaPipeline/`
    and `src/components/PipelineStatus/` (cards). Upstream files only get a
    line or two each.
- **Levac TV app without keys.** The TV app signs each profile in with that
  person's Plex token and uses the same routes as the site, with the same rules.
  `fork/TV-API.md` lists every call, who may make it and what it answers.
  - Added for it: `GET /pipeline/requests`, `/pipeline/requests/{id}`,
    `/pipeline/libraries` and `/pipeline/title/{type}/{id}/delete`.
  - The app's releases: `GET /levactv/release` and `/levactv/release/apk`,
    passed on from the Media Pipeline, where they are published. Code:
    `server/lib/levacTvRelease.ts`, `server/routes/levactv.ts`.
  - A request by anyone but a request manager goes to their own library. The
    root folder, server and tags they send are thrown away, on asking and on
    editing (the advanced request permission lets people send them), and their
    override rules decide. Anime, for which Seerr skips ordinary rules, goes to
    their own library too. Code: `server/lib/ownDestination.ts`, used in
    `routes/request.ts` and `MediaRequest.createRequest()`.
  - Signing in with Plex (`server/routes/auth.ts`): user 1's stored token stays
    while it works, so a TV signed out of Plex later can't stop library sync;
    and a Plex Home managed user, who has no email, only ever matches a user by
    Plex id.
- **Levac TV branding.** `logo_stacked.svg` (login, setup, password reset)
  and `logo_full.svg` (sidebar) are the wordmark from the Levac TV app's
  "Who's watching?" screen (LevacTV `ProfilesScreen.kt`, `Wordmark()`):
  "LEVAC" in the app's Inter at Black with wide spacing and a silver
  gradient, then a glowing Sky (`#4FC3F7`) "TV" badge, drawn as outlines from
  the app's own font file. Favicons and home-screen icons are the app's
  launcher house on its dark tile, drawn with depth; the iOS splash screens
  carry the wordmark; the missing-poster images a flat muted house. All of it
  comes from `fork/branding/brand.py` (how to run it is at its top). If the
  app's wordmark changes, change the numbers there to match. If an upstream
  merge conflicts on one of these files, keep ours, then re-run the script in
  case upstream added a new size. The background poster rotation is
  upstream's and untouched. These files reach the image because `build.sh`
  bundles `public/` and the Dockerfile copies it over upstream's.
- **"Request Now Available" means in your own library.** Seerr's status is
  global, so its own message went out as soon as anybody had the title, and a
  show only got one when every episode of the season was there. With the
  pipeline configured those messages are off and a job (`available-notice`,
  every minute, on the Jobs page) sends the same one when the pipeline says the
  request is in the library without a problem, which is what the tracker shows
  as "In library". For a show that means the aired episodes asked for; later
  episodes send nothing. An approval of a title somebody else has sends the
  ordinary approval message.
  - One read of the pipeline's list per run, none when nobody is waiting.
  - Once per request, ever: it is written to `request_available_notice`
    before the message goes out. A crash in between loses that message.
    Row 0 is when the pipeline was last read.
  - First run (no row 0): every request that is completed, in its library, or
    not in the pipeline's list but available in Seerr is recorded as `before`
    and nobody is told. It waits for a first good, non-empty list.
  - Pipeline (or Seerr) away for up to a day: everyone is told once it's back.
    Longer: only what arrived in the last day by the pipeline's own time, the
    rest is recorded as `late`. Declined and deleted requests never send.
  - Not in the pipeline's list (4K, older than its 90 days): Seerr must have
    everything asked for, and the title must be in the requester's own Plex
    library, read at most every 10 minutes. Plex's list doesn't tell seasons or
    quality, so a show or 4K request also needs the title to have arrived there
    after the request; if they already had it, nothing is sent.
  - Time limits, because TMDB and Plex are asked without a timeout: 5 minutes
    for a whole check, 30 seconds for one title. What wasn't claimed by then is
    tried again on the next run, titles that hung last. A check that is given
    up logs `Check given up` (label `Available Notice`) and can't record or
    claim anything if it wakes up later. A Plex read that hung is tried again
    after the usual 10 minutes.
  - No `levac-pipeline.json`: upstream's messages, unchanged.
  - Code: `server/lib/availableNotice.ts`, with `pipelineSources.config()`
    checks in `MediaRequestSubscriber` and `MediaRequest`.
- **Ask to turn on notifications.** Right after a successful request or `Copy to my library`, a small prompt offers to turn on Web Push for this device (reusing upstream's `pushSubscriptionHelpers`). It shows only when push is supported, permission is undecided and the device has no subscription, and `Not now` hides it for 30 days. If permission is already granted it subscribes quietly. On iPhone/iPad outside the Home Screen app it explains how to add the site instead. A response interceptor spots the successful requests, so the request modals are untouched. Code: `src/components/NotifyPrompt/` (`decide.ts` holds the tested decision), mounted in `Layout`.

## Who may do what

| Action | Who |
| --- | --- |
| See a request's progress | whoever can see the request |
| Check again, Ask AI | whoever can see the request |
| Choose a download | the requester or a request manager, if their requests of that type are auto-approved; approved requests only |
| Cancel request | the requester or a request manager |
| Request into a library | their own; any library for a request manager |
| Ask for seasons or episodes | the same permission, quota and approval as the Request button |
| Track / Stop tracking | a request manager, or the owner of the library the show is in |
| Copy in, take out | their own library; any library for a request manager. Never the last copy |
| Delete a copy others have all of too | the library's owner or a request manager |
| Delete the last copy, files and all | a request manager; the library's own owner if `levac-deletes.json` names them |
| Delete a season or an episode others have too | the library's owner or a request manager |
| Delete a season or an episode when files go for good | a request manager; the library's own owner if `levac-deletes.json` names them |
| See how a delete is going | the library's owner or a request manager |
| Download the Levac TV app | anyone signed in |

- "Request manager" is Seerr's Manage Requests permission (admins have it).
  The user always comes from the session; only a request manager can name
  somebody else.
- A season that still needs approval can only be asked for whole. The pipeline
  starts on single episodes without looking at Seerr's approval, so it is never
  told about a season nobody approved.
- A copy is the last one when no other library keeps the title, or, for a show,
  when some of its episodes are only in that library. The Media Pipeline counts
  those (`onlyHere`). While it can't, or is too old to, nobody can take out or
  delete a show, and the same goes for shows without the pipeline's `libraries`
  action. While one library's copy of a show is on its way out, the others stay.
  Code: `lossOf` in `titleLibraries.ts`.
- Taking out and deleting read who has the title again at that moment, and
  refuse when that can't be read or another copy is being deleted. A copy on
  its way out doesn't count as one that stays. Taking out always leaves a copy,
  whoever asks and however many libraries are named; the last one only goes
  through Delete, which also refuses when the answer changed since the person
  confirmed. The pipeline is sent what they were told (`whole`) and checks it
  once more.
- Deleting a season or an episode goes by the same rule, for those episodes only.
  The pipeline says which would be deleted and which of their files go for good.
  Seerr reads that again when it's confirmed and refuses when it is no longer
  what the person was told, when it can't be told (for managers too), or when
  the answer is incomplete or about something else. Who may is decided from that
  second answer, and the pipeline only hears of files that were in both. All the
  episodes a library has is a delete of the show, with that one's checks.
- An episode on its way out of a library is nobody's backup. While any of a show
  is `remove_pending` or `error` in the ledger, in whichever library, no other
  delete or take-out of that show starts. The pipeline takes back an `error`
  nobody is working on when it is asked about the show, so Seerr reads the
  ledger after the pipeline's answer. Managers' calls to `POST /request/fanout`
  pass, as below.
- `levac-deletes.json` in the config directory, `{"ownLastCopy": ["sam"]}`,
  names the library owners who may delete the last copy in their own library,
  of a title or of an episode, which deletes the files for good. Upper or
  lower case doesn't matter. No file, or one that can't be read or isn't that
  shape, means nobody. An edit counts at once, without a restart. It gives
  nothing on anybody else's library, and taking out still leaves the last
  copy. Code: `server/lib/levacDeletes.ts`, and `mayDelete` in
  `titleLibraries.ts` for both the button and the delete itself.
- `POST /request/fanout` holds everybody but request managers to the same rule.
  Managers pass because the pipeline calls it with the admin key while it takes
  out or deletes a copy itself.
- A download can only be picked from that request's own search, for 10 minutes.
- People can't rename themselves to somebody else's library owner; an admin
  can still do it.
- Each action is logged with who did it (label `Pipeline Control`).

## Notify PVIBot

```
Seerr (CT306) --POST, X-Seerr-Key--> n8n "MEDIA - Seerr library help to Hermes"
  (192.168.10.12, /webhook/seerr/library-help) --signed body as is-->
  Hermes webhook route seerr-library (CT321 :8644) --> PVIBot, then Telegram
PVIBot --seerr-library-note.sh--> pve.sh ct 306 seerr-help-note --> Seerr API
```

- `POST /request/fanout/help` saves the request in `media_fanout_help`, then
  sends the title, library, what the person saw, the copy worker's status and
  error, and the title's intent rows. The body is signed for Hermes's generic
  webhook check (hex HMAC-SHA256 of `<timestamp>.<body>`); n8n checks the key
  header and forwards the body byte for byte. A failed send is kept as
  `send_failed` and the page tells the person to let James know.
- PVIBot posts progress with `/root/.hermes/scripts/seerr-library-note.sh <id>
  <investigating|resolving|resolved|needs_james> "<note>"`
  (`fork/hermes/seerr-library-note.sh`). That runs
  `/usr/local/sbin/seerr-help-note` on CT306 (`fork/seerr-help-note`,
  installed by every deploy), which calls
  `POST /request/fanout/help/:id/note` with Seerr's own API key. The page
  shows the last 3 notes.
- Settings live in `/docker/overseerr/levac-notify.json` on CT306
  (`{"url", "key", "hermesSecret"}`, mode 600, owner 1000). `key` must match
  the n8n workflow's check and `hermesSecret` the `seerr-library` route's
  secret in `/root/.hermes/webhook_subscriptions.json` (mode 600). The route's
  prompt tells PVIBot how the copy worker works and what it may fix.
- TV shows: Sonarr usually holds no episode files here, so the copy worker
  finds them through Plex (`plexShowForFanout`, added 2026-11-04), as it does
  for movies.

## Branches

- `levac`: production. Upstream release tag + our commits, merged forward.
- `develop`: upstream's branch, untouched.
- `upstream` remote: https://github.com/seerr-team/seerr.

## Automatic updates

`seerr-fork-update.timer` on pve1 runs `/usr/local/sbin/seerr-fork-update`
(copy of `fork/pve1-update.sh`) every day at 04:30 Edmonton time:

1. Syncs the release clone on CT320 (`/home/admin/seerr-release`, automation
   only, reset to `origin/levac` every run) and installs dependencies.
2. If upstream has a newer stable release (`vX.Y.Z`), pulls its image on
   CT306, merges the tag into `levac` and pins the image digest in
   `fork/UPSTREAM` (`fork/update.sh merge`).
3. If CT306 is not already running that commit: `fork/build.sh`, then
   `fork/deploy.sh` (smoke test on a copy of live data, cut over, automatic
   rollback).
4. Pushes an upstream merge to GitHub only once it is live.

So anything pushed to `levac` on GitHub goes live the next morning, and so
does each upstream release that merges cleanly and passes every gate. A
merge conflict or any failed gate stops the run; production keeps what it
was running. Results land in `/var/log/seerr-fork-update-events.jsonl` on
pve1, and PVIBot relays them to James on Telegram
(`fork/hermes/check_seerr_fork_update_events.py`, Hermes cron job
`seerr-fork-update-events`). Full output: `/var/log/seerr-fork-update.log`.

Run it now: `systemctl start seerr-fork-update` on pve1 (takes ~15 minutes).
Pause it: `systemctl disable --now seerr-fork-update.timer`.

Install or refresh on pve1 from a checkout:
`install -m 755 fork/pve1-update.sh /usr/local/sbin/seerr-fork-update` and
`install -m 644 fork/systemd/* /etc/systemd/system/`, then
`systemctl daemon-reload && systemctl enable --now seerr-fork-update.timer`.

## Taking a new upstream release by hand

Needed when the updater reports a conflict. On CT320 as admin, in
`/opt/project-workbench/workspaces/seerr` (not the release clone):

1. `git fetch upstream --tags`
2. `git checkout levac && git merge vX.Y.Z` and resolve conflicts. Keep both
   sides' intent; our changes are small and listed above.
3. Set `UPSTREAM_TAG` in `fork/UPSTREAM` to `vX.Y.Z` and `BASE_IMAGE` to that
   release's digest (`docker pull ghcr.io/seerr-team/seerr:vX.Y.Z` on CT306,
   then `docker image inspect --format '{{json .RepoDigests}}'`). Commit.
4. Build and deploy as below. `build.sh` stops if our dependencies differ from
   the release (the image reuses upstream's `node_modules`).
5. `git push origin levac`.

### A newer Next.js than upstream's

`fork/NEXT` names a Next.js with security fixes that upstream's release doesn't
have yet. `build.sh` then puts it in the bundle and the Dockerfile swaps it in
over upstream's, with `@next/env`. Only Next.js may differ: the file holds the
exact `package.json` and `pnpm-lock.yaml` it was checked with, and the release
they are for. To change it, check that the new version's `dependencies` (other
than `@next/env`) are the same, update those lines (`git hash-object FILE`),
and keep everything else in the lockfile as upstream has it. When a new
upstream release conflicts on these two files or stops the build, take
upstream's and delete `fork/NEXT`, if theirs is at least as new.

## Build and deploy

The checkout is owned by `admin`; Node 22 lives in `~/.local/node22`.

```sh
# CT320, as admin: tests, typecheck, lint, build, bundle
fork/build.sh                      # prints BUNDLE=/tmp/seerr-bundle-<sha>.tar

# pve1: copy the bundle to CT306
pct exec 320 -- cat /tmp/seerr-bundle-<sha>.tar | pct exec 306 -- sh -c 'mkdir -p /root/seerr-bundle-<sha> && tar -C /root/seerr-bundle-<sha> -xf -'

# CT306, as root: build image, smoke test on a copy of live data, cut over
sh /root/seerr-bundle-<sha>/deploy.sh /root/seerr-bundle-<sha> --smoke   # optional dry run
sh /root/seerr-bundle-<sha>/deploy.sh /root/seerr-bundle-<sha>
```

`deploy.sh` backs up the database and `settings.json` to
`/root/seerr-backup-<time>`, keeps the old container as `seerr-prev-<time>`,
and rolls back by itself if the new one does not report the expected commit.
It prints the manual rollback command at the end. Remove old `seerr-prev-*`
containers and `local/seerr-fork:*` images once a release has settled.

Long steps (`build.sh` takes ~10 minutes, `deploy.sh` a few) should run under
`setsid nohup ... > log 2>&1 &` when started through a remote shell that times
out.
