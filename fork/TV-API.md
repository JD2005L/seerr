# Levac TV over Seerr

What the Levac TV app calls once it has no API keys: each profile signs in with
its own Plex token and uses the session cookie. The server works out who is
asking from the cookie on every call. Paths are under `/api/v1`. The tests that
hold this table are `server/routes/tvApp.test.ts`, `levactv.test.ts` and, for
seasons and episodes, `episodeDeletes.test.ts`.

"Manager" means Seerr's Manage Requests permission (admins have it). "Can see
the request" means it is their own, or it goes to a library Plex shares with
them.

## Signing in

| | |
| --- | --- |
| Sign in | `POST /auth/plex` `{"authToken": "<the profile's Plex token>"}`: the user, and a `connect.sid` cookie |
| Who am I | `GET /auth/me`: `id`, `displayName`, `permissions`. Replaces matching the profile against the user list |

- **One cookie jar per profile.** Signing in again with the same cookie turns
  that session into the other person.
- **Keep the cookie, sign in rarely.** The cookie runs out 30 days after the
  sign-in and is not renewed by using it. On the server the session lasts 30
  days from its last use. So a TV signs in again about once a month: do it when
  the cookie has run out, or when `GET /auth/me` answers 401 or 403, then repeat
  the call once.
- **403 has two meanings.** No cookie at all is a 401. A cookie that ran out is
  a 403, the same as "not allowed". Ask `GET /auth/me` which it is: it always
  answers 200 for somebody signed in.
- **Sign-in answers.** 403: Plex doesn't share the server with them, or they
  have no Seerr user (new people are not added by signing in while
  `newPlexLogin` is off). 500: Plex refused the token or was away; get a new
  token before trying again, and wait longer each time.
- **Rate limits.** Seerr has none on sign-in or on any route here. Each sign-in
  makes two or three calls to plex.tv, so don't sign in on every start.
- **CSRF protection.** If it is ever turned on in Seerr's network settings,
  every POST also needs the `XSRF-TOKEN` cookie's value in an `X-XSRF-TOKEN`
  header.
- **User 1.** Library sync, sharing and everybody's sign-in check use the
  administrator's stored Plex token. A TV's sign-in no longer replaces it while
  it works; it is only replaced once Plex refuses it (401 or 403).

### Plex Home managed users (a child's profile without an email)

`/auth/plex` takes a managed user's switched token only if a Seerr user already
has that managed user's Plex id. Seerr has no way to make that link: importing
from Plex skips accounts without an email, linking an account compares emails,
and sign-in never makes a user without one. An unlinked managed user gets a 403.
It is not known yet that plex.tv answers a switched token the way this expects:
that needs one try with a real one.

So for such a profile use `POST /auth/local` `{"email", "password"}` with the
Seerr user's own email and password, typed in once when the TV is set up (needs
local sign-in enabled in Seerr). The session that gives is the same, with that
user's own permissions: their requests wait for approval. Never sign the profile
in as a parent and send `userId`: a request made by a manager is approved at
once.

## Calls to Seerr

| TV call | Session route | Who |
| --- | --- | --- |
| Details | `GET /movie/{tmdbId}`, `GET /tv/{tmdbId}`, `GET /tv/{tmdbId}/season/{n}` | signed in |
| Search | `GET /search?query=` | signed in |
| Discover | `GET /discover/...` | signed in |
| Request | `POST /request` `{"mediaType", "mediaId", "seasons"?, "skipSearch"?}` | Request permission, quota; waits for approval unless they have auto-approve |
| Radarr and Sonarr details | not needed | the server picks the server, folder, quality and tags |
| List of users | not needed: `GET /auth/me` | |
| Approve, decline | `POST /request/{id}/approve`, `/decline` | manager |
| Waiting for approval | `GET /request?filter=pending` | their own; with Manage Requests, everybody's |

- **Leave out `rootFolder`, `tags`, `serverId` and `userId`.** For a non-manager
  the first three are thrown away and their own override rules decide, and
  `userId` is a 403, even their own. A manager may still send them.
- **A person's own override rule must be on the default Radarr or Sonarr
  server.** One on another server is ignored unless they have the Advanced
  Requests permission: their request goes to the default server's folder.
- Somebody with no library of their own can still ask: it goes to the Radarr or
  Sonarr server's default folder, as on the web. Hide the button if that isn't
  wanted; `GET /pipeline/title/.../libraries` lists none that is `mine`.
- **Somebody else asked for it already: ask all the same.** `mediaInfo` on
  `GET /movie/{id}` and `GET /tv/{id}` has `joinable` (true: show Request, not
  Requested) and, for a show, `joinableSeasons` (the seasons somebody else
  asked for or has, that this person can still ask for). Missing means no.
  `POST /request` then answers 201 with an ordinary request of their own,
  pending or approved. It's downloaded once and lands in both libraries. Its
  progress, arrival notice and cancel work like any other; `chooseDownload` is
  false on it, and `cancel` stays true until it's in their library. The other
  way round, `cancel` can be false on a request whose download has started
  when somebody else waits for it too; cancelling anyway is a 409 with a
  sentence to show, which never says who. Go by `actions`.
- 409 on a movie: they (or somebody with the same library) asked already. 202
  on a show: no season left to ask for. A movie another library already has is
  copied, not requested: see libraries below.

## Calls to the Media Pipeline

The shapes are in `server/interfaces/api/pipelineInterfaces.ts`. Errors are
`{"message"}`, a sentence to show. 404 is also the answer for a request somebody
can't see and for an action this pipeline doesn't have; 503 means the pipeline
was away.

| TV call | Session route | Who |
| --- | --- | --- |
| Requests list | `GET /pipeline/requests` (new) | signed in; the ones they can see |
| One request | `GET /pipeline/requests/{id}` (new) | can see the request |
| One request, refreshed | `POST /pipeline/requests/{id}/recheck`, then the GET | can see the request |
| Title lookup | `GET /pipeline/title/{movie or tv}/{tmdbId}` | signed in; the requests they can see |
| Alert (ask the AI) | `POST /pipeline/requests/{id}/alert` | can see the request |
| Releases | `GET /pipeline/requests/{id}/releases`, `?fresh=1`, `?poll=1` | requester or manager, if auto-approved for that type; approved requests only |
| Grab | `POST /pipeline/requests/{id}/grab` `{"release"}` | the same |
| Cancel | `POST /pipeline/requests/{id}/cancel` | requester or manager |
| Libraries index | `GET /pipeline/libraries` (new) | signed in; the libraries they can see |
| One title's libraries | `GET /pipeline/title/{type}/{tmdbId}/libraries` | signed in; the libraries they can see |
| Add, remove | `POST` the same `{"want": "add" or "remove", "owners"?}` | their own library; any for a manager. To add, the title must be in a library they can see. Never removes the last copy, nor a show whose `onlyHere` is null |
| Follow | `GET`, `POST /pipeline/title/tv/{tmdbId}/follow` `{"follow": true}` | owner of a library the show is in, or a manager |
| Delete a title | `POST /pipeline/title/{type}/{tmdbId}/delete` `{"whole", "owner"?}` | their own copy; any for a manager. The last copy: managers, and for their own library the owners `levac-deletes.json` names |
| Delete status | `GET` the same (new) | that library's owner, or a manager |
| Season or episode, what would go | `GET /pipeline/title/tv/{tmdbId}/delete/episodes?season=2`, `&episode=5` (new) | their own library; any for a manager, with `&owner=` |
| Delete a season or an episode | `POST` the same `{"season", "episode"?, "episodes", "goes", "owner"?}` (new) | the same. When files go for good: managers, and for their own library the owners `levac-deletes.json` names |
| Episodes, read | `GET /pipeline/title/tv/{tmdbId}/episodes` | permission to request shows |
| Episodes, ask | `POST` the same `{"seasons"?: [1], "episodes"?: [[2, 5]]}` | the same, with quota and approval as for a request |
| IMDb scores | `GET /pipeline/imdb?titles=tv:1396,movie:603` (new): 1 to 60 titles, by TMDB id | signed in |

Leave out `owner`, `owners` and `userId` unless the person is a manager: without
them it is always the caller's own, and somebody else's is a 403. A `ratingKey`
is never read. Unknown query parameters are a 400.

### Where the answers differ from the pipeline's own

- **Requests**: `{available, stale, requests}`. `available: false` means the
  pipeline is away. Each request is trimmed (`PipelineRequestInfo`):
  - `requestId`, not `id`. `problem` is the text, with `problemSince` beside it.
  - `approval` is `pending`, `approved`, `declined` or `failed`.
  - `mine`, and `library` for whose library it goes to.
  - `requestedBy` and `ratingKey` are null unless it is theirs or they are a
    manager.
  - `actions` says which buttons to show (`recheck`, `askAi`, `chooseDownload`,
    `cancel`). Use it instead of working it out: the server checks the same
    rules again.
  - There is no title or poster: get those from the details route by `type` and
    `tmdbId`.
- **The list** has the last 90 days, newest first, finished and waiting ones
  included, declined ones not. **One request** adds `timeline` and `aiLog`.
- **Title lookup**: `{available, requests, tools}`, with full requests, and
  `tools.episodes` and `tools.follow` for which controls to offer.
- **Recheck** answers `{headline, problem}` only. **Alert** and **cancel**:
  `{ok: true}`. **Grab**: `{title}`.
- **Releases** can take minutes: `{searching: true, startedAt}` means ask again
  with `?poll=1`; `{searching: false, searchedAt, releases}` is the result. Grab
  sends a result's `id` as `release`, not a `guid` and `indexerId`; it is good
  for 10 minutes.
- **Libraries index**: `{titles: [{type, tmdb, owners, follow}]}`, with only the
  libraries they can see, and `follow` null unless the show is in theirs.
- **One title's libraries**: `{libraries, job}`. Each has `mine`, `has`,
  `state`, `canAdd`, `canRemove`, `canDelete`, `lastCopy` and `onlyHere`. **Add,
  remove**: `{results: [{owner, error}]}`; a 200 can hold an error for one
  library.
  - `lastCopy`: deleting it there deletes files for good. True when no other
    library keeps the title, and for a show also when some of its episodes are
    only in that library, although others have the rest.
  - `onlyHere`: how many of a show's episodes only that library has, to say in
    the warning. 0 when there are none and for a movie. `null` when it couldn't
    be checked: `canRemove` and `canDelete` are false then, `why` says so, and
    removing or deleting anyway is refused. Also `null`, like `why`, for a
    library that isn't theirs, unless they are a manager.
  - Removing a show from several libraries in one call takes it out of the first
    one only; the next has an error, because the two may hold each other's
    episodes. Ask again once the first is gone.
- **IMDb scores**: `{available, scores}`, with
  `{"tv:1396": {imdbId, rating, votes}, "movie:603": null}` in `scores`.
  - `null`: IMDb has no score for it. A title that isn't in `scores` couldn't be
    looked up just now: ask again later.
  - `available: false`, with no scores, is a 200 too: the pipeline is away, is
    too old to have this, or refuses the key. Show no score and ask again later.
  - Anything in `titles` but `tv:` or `movie:` and a number is a 400, as is a
    61st title.
- **Delete** wants `whole`: whether the person was told the files go for good
  (`lastCopy`; for a show that includes episodes only that library has). 409
  means that changed since, or that the title is being copied or taken out right
  now, and nothing was deleted. 503: who has what couldn't be checked, nothing
  was deleted either. The answer (202) is the job.
  Show the button by `canDelete`: it follows the same rule, last copy
  included, so don't work it out from `lastCopy` or from who is a manager.
  **Status**: `{job}`, null when nothing is being deleted. `season`, `episode`
  and `episodes` in it say what of a show is being deleted. All three are null
  for a whole title.
- **Delete a season or an episode** takes two calls. The GET says what would
  happen and changes nothing:

  ```json
  {"owner": "sam", "library": "Sam", "season": 2, "episode": null,
   "episodes": ["S02E01", "S02E02"], "goes": ["S02E02"],
   "wholeShow": false, "canDelete": true, "why": null}
  ```

  - `episodes`: what would be deleted. A file that holds several episodes goes
    as one, so this can be more than was asked for. Say so.
  - `goes`: those whose files go for good, because no other library keeps them.
    `null` when that can't be told: nobody can delete them then, managers
    included.
  - `canDelete` and `why` are for the person asking, last copies included. Don't
    work them out from the rest.
  - `wholeShow`: that is every episode the library has, so it is a delete of the
    show and takes the same permission.
  - The POST sends `season`, `episode`, `episodes` and `goes` as the GET gave
    them. Everything is read again first. Other episodes, or one more going for
    good, is a 409 and nothing is deleted: ask again and show the new answer.
    Fewer going for good is fine. The answer (202) is the job, which **Status**
    follows.
  - Season 0 is the specials. Leave `episode` out for a whole season.
  - 409 too while the title is being deleted, or while an episode of it is still
    on its way out of any library. 503: what would go couldn't be checked, or
    the answer was about something else. Nothing was deleted either way.
  - 404 until the pipeline offers `deleteEpisodes`: don't show the buttons.
  - A deleted episode stays marked as deleted from that library until its owner
    asks for it again, by request, by episode or by copying the whole show in. A
    request their watchlist makes by itself isn't them asking. When an earlier
    request covers the season, `POST /request` can refuse it: ask through
    **Episodes** below, which takes whole seasons too.
- While an episode of a show is on its way out of a library, or couldn't be
  taken out, nobody's copy of that show can be removed or deleted: `canRemove`
  and `canDelete` are false, `why` says so, and trying anyway is a 409.
- **Episodes**: `ShowEpisodes`, plus `note` after asking. Seasons in `wholeOnly`
  need approval and can only be asked for whole.

## App updates

| | |
| --- | --- |
| `GET /levactv/release` | `{versionCode, versionName, sha256, size, publishedAt}`, 404 when nothing is published, 503 when that can't be checked |
| `GET /levactv/release/apk` | the APK, or 404 / 503 |

Both for anyone signed in. The phone installer relies on these exact answers.

Nothing is published here. Seerr passes on the family build held by the Media
Pipeline (`/api/levactv/family/release` and `/apk`), using the `url` and read
`key` in `levac-pipeline.json`. The announcement is kept for up to a minute; the
APK is streamed and never stored. A download the pipeline can't finish ends as a
broken transfer. A 404 also means no `levac-pipeline.json`; the log says why a
503 happened (label `Levac TV Release`).
