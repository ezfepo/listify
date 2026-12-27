# plan.md — Listify (local Spotify playlist organizer)

> How to use: open this folder in VS Code, run `claude`, and say
> **"Read plan.md and execute Phase N. Stop at the checkpoint."**
> One phase per session. Tick the boxes as you go. Do not skip checkpoints.

---

## 1. Goal

**Listify**: a local-only web app that splits one big Spotify playlist ("Main")
into many mood/context playlists ("songs for my girl in the car", "sad",
"road"...), using only songs already in Main, and handles monthly batches of
new songs.

- **Spotify app name:** Listify (already created in the Spotify Developer Dashboard)
- **Redirect URI:** `http://127.0.0.1:8787/auth/callback`

## 2. Decisions (already made — do not re-litigate)

| Topic           | Decision                                                                                                                                 | Why                                                                                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| App type        | Local web app,`http://127.0.0.1`                                                                                                       | Spotify OAuth needs a browser redirect anyway; no packaging/signing; best UI tooling. Can be wrapped in Tauri later if a desktop icon is wanted.                   |
| Stack           | Node**24.16.0+** + TypeScript. Fastify API, React + Vite + Tailwind UI, single repo (npm workspaces)                               | One language, Claude Code is strong at it.                                                                                                                         |
| Storage         | **`node:sqlite`** (built-in `DatabaseSync`) + JSON export/import                                                               | Songs shared between playlists = many-to-many. JSON gets painful; SQLite is still one file, no native module to compile. JSON export is the human-readable backup. |
| Source of truth | **Local DB**. Spotify is a sync target.                                                                                            | Enables re-organizing any time, undo, dry-run.                                                                                                                     |
| Song lifecycle  | **Option 2**: Main = inbox. After organizing, song is copied to `Main – Archive` and removed from Main.                         | Archive is the full pool for future criteria; Main only ever shows "what's new". Monthly 50 songs → drop into Main → Sync → they appear in Inbox.               |
| Main source     | Main can be **either** a real playlist **or Liked Songs** (read with `GET /me/tracks`, removed with `DELETE /me/library`), picked on the setup screen. Archive must always be a real playlist. | Liked Songs isn't a real playlist in the API (no ID, own endpoints, own scopes) but is a common place people actually keep their "everything" pool — worth supporting natively instead of forcing a manual copy into a real playlist first. |
| Classification  | **Assisted**: external data (ReccoBeats audio features + Last.fm tags) → per-playlist suggestions → human confirms with one key. | Spotify removed audio-features from its API; third-party sources fill the gap. Human always has the final say.                                                     |
| Playback        | Not a player. Only a "which song was this?" check:`Open in Spotify` link + optional play on active device.                             | User keeps listening in Spotify.                                                                                                                                   |
| Auth            | Authorization Code + PKCE, no client secret                                                                                              | Personal app.                                                                                                                                                      |

## 3. Spotify API rules (post Feb-2026 — most tutorials are WRONG)

Claude Code: **verify every endpoint against
https://developer.spotify.com/documentation/web-api before coding it.**
Never trust training-data knowledge of this API.

- App owner needs **Spotify Premium** or the app stops working.
- Redirect URI must be `http://127.0.0.1:<port>/...` (`localhost` is rejected).
- Playlist endpoints are `/playlists/{id}/items` (NOT `/tracks`):
  `GET`, `POST`, `PUT`, `DELETE`. DELETE body param is `items`, not `tracks`.
- Response fields renamed: `playlist.items.items[].item` (was `tracks.items[].track`).
- Create playlist: `POST /me/playlists` (the `/users/{id}/playlists` one is gone).
- Removed: batch `GET /tracks?ids=`, `popularity`, audio-features,
  recommendations. Get all metadata from the playlist-items response itself.
- Max 100 URIs per add/remove call → chunk. Paginate reads.
- Handle `429` with `Retry-After`; distinguish `reason: QUOTA_EXCEEDED`.
- Refresh tokens now expire (~6 months) → on refresh failure, show "Reconnect".
- Skip/flag `is_local` tracks and episodes (cannot be managed by URI).
- Scopes: `playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public user-read-playback-state user-modify-playback-state user-library-read user-library-modify`
- **Liked Songs is not a playlist.** No playlist ID; read via `GET /me/tracks`
  (paged, but the track lives under `track`, not `item` — a different shape from
  playlist items, and there's no `type`/episode field since this endpoint never
  returns episodes). Removing a song from it is `DELETE /me/library` with
  **Spotify URIs** (not track IDs), max **40** per call — not the playlist-items
  rules (100 URIs), and not the deprecated `DELETE /me/tracks` (IDs, max 50)
  this doc originally specified; corrected against live docs in Phase 5 (Sep
  2026) — re-verify before relying on this again. Needs
  `user-library-read`/`user-library-modify`, which the playlist-\* scopes don't
  cover.

### Developer Terms and Policy (effective 2027-01-07, reviewed 2026-12-27)

Listify runs on the **Personal** tier: non-commercial, the owner plus 5 users.

- Disconnect deletes all user data (library, settings, log, backups).
- Don't keep Spotify content without a use for it: pull forgets songs that are in no
  playlist, and snapshots store URIs and the user's choices without song metadata.
- Every view that shows songs links back to Spotify and attributes it.
- Not allowed: lyrics integration, or putting Spotify content into an AI model. AI
  coding tools may read Spotify docs and APIs, never real songs or playlists (no real
  data in fixtures, screenshots or logs shared with them).
- Accepted risk (owner's choice): suggestions compare songs with playlist profiles and
  use ReccoBeats and Last.fm, which the "no analysis" and third-party rules may cover.
- The owner keeps disk encryption on and MFA on the Spotify account.

## 4. Architecture

```
listify/
  plan.md  CLAUDE.md  .env  .gitignore  package.json (workspaces)
  apps/
    server/   Fastify · auth · spotify client · sync engine · SQLite
    web/      React · Vite · Tailwind · TanStack Query + Virtual
  data/       app.db · backups/*.json      (git-ignored)
```

- `server/src/spotify/` — the ONLY place that talks to Spotify (thin client,
  typed, zod-validated responses, retry/backoff, chunking).
- `server/src/sync/` — pure functions: `pull()`, `diff()`, `apply()`.
- Web never calls Spotify directly; it calls `/api/*`.

### Data model

```
tracks(uri PK, name, artists, album, image_url, duration_ms,
       added_at, first_seen_at, status['inbox'|'organized'|'skipped'],
       in_main, in_archive, is_local)
playlists(id PK, spotify_id NULL, name, criteria_note, emoji, color,
          kind['main'|'archive'|'sub'], sort_order)
playlist_tracks(playlist_id, track_uri, assigned_at, PRIMARY KEY(both))
track_features(track_uri PK, source, valence, energy, danceability, tempo,
       acousticness, instrumentalness, speechiness, loudness, fetched_at)
track_tags(track_uri, tag, weight, source, PRIMARY KEY(track_uri, tag, source))
playlist_recipes(playlist_id PK, include_tags_json, exclude_tags_json,
       feature_ranges_json)          -- e.g. {"valence":[0,0.35],"energy":[0,0.5]}
enrichment_status(track_uri, source, status['ok'|'not_found'|'error'], ts)
operations(id, ts, batch_id, type, payload_json, status, error)
settings(key PK, value)      -- tokens, main/archive ids
```

`playlists.spotify_id` (and the `settings` key `main_playlist_spotify_id`) can
hold the sentinel `"liked_songs"` instead of a real Spotify playlist ID, meaning
Main is Liked Songs rather than a playlist (`server/src/spotify/liked-songs.ts`,
`LIKED_SONGS_SENTINEL`/`isLikedSongs()`). Never treat it as a real ID when
calling playlist endpoints — check `isLikedSongs()` first and branch to the
`/me/tracks` client functions (`getSavedTracks`, `getSavedTracksTotal`, and —
Phase 6+ — the saved-tracks removal call) instead.

### Enrichment + suggestions

Providers live in `server/src/enrich/<provider>.ts` behind one interface
(`enrich(track) → {features?, tags?}`), so any of them can be swapped or dropped.
Verify each provider's live docs, rate limits and terms before coding.

| Provider                                                                  | Gives                                                                                    | Lookup key                   | Cost                                                       |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------- |
| **ReccoBeats** (primary)                                            | valence, energy, danceability, tempo, acousticness, instrumentalness... (Spotify-shaped) | Spotify track ID             | Free, no key. Coverage is not 100% → record`not_found`. |
| **Last.fm** `track.getTopTags` (+ `artist.getTopTags` fallback) | Crowd tags: "sad", "chill", "road trip", "love", genre, decade                           | artist + title               | Free API key                                               |
| MusicBrainz (optional)                                                    | genres, release year                                                                     | ISRC (`external_ids.isrc`) | Free, 1 req/s, needs User-Agent                            |

- Run as a background job after Pull: queue, concurrency 2, polite delay,
  cache forever in DB, retry only `error`, never block the UI.
- Normalize tags: lowercase, trim, drop tags with weight < 10, map synonyms
  (`sad`/`melancholy`/`melancholic` → `sad`).

**Suggestion score per (track, playlist)** — pure function, unit tested:

1. *Recipe match*: tag overlap + feature-range fit from `playlist_recipes`.
2. *Learn from examples*: once a playlist has ≥ 10 songs, compute its feature
   centroid + tag frequency; score = similarity to that profile. No ML libs,
   no external AI — plain cosine/Jaccard, all local.
3. Final = weighted mix, 0–100. Show top suggestions ≥ 60.

Starter recipes (editable in UI): Sad → valence < 0.35, energy < 0.5, tags
sad/melancholy · Road → energy > 0.65, tempo 100–140, tags driving/rock/road trip ·
For her in the car → valence > 0.5, tags love/romantic/pop, speechiness < 0.2.

### Sync engine (the critical part)

1. **Pull**: read Main, Archive, and every sub-playlist from Spotify → upsert.
   New URIs in Main → `status='inbox'`. Dedupe by URI. If Main is Liked Songs
   (see Data model above), this step reads `GET /me/tracks` instead of
   `GET /playlists/{id}/items` — same upsert/dedupe logic, different source.
2. **Diff**: desired (DB) vs actual (Spotify) → list of operations.
3. **Preview**: UI shows the diff ("+12 to Road, +30 to Archive, −30 from Main").
4. **Apply**, strictly in this order, idempotent, logged in `operations`:
   a. write JSON snapshot to `data/backups/`
   b. create missing playlists
   c. add to sub-playlists
   d. add to Archive
   e. re-read Archive, **verify**
   f. only then remove from Main (only URIs verified in Archive) — **if Main is
      Liked Songs, this is `DELETE /me/library` with Spotify URIs (chunked by 40),
      not the playlist-items removal call (chunked by 100, URIs), and not the
      deprecated `DELETE /me/tracks` (IDs, chunked by 50)**
5. Any failure → stop, keep Main untouched, show the log.

`DRY_RUN=true` env flag makes `apply()` log instead of write. Default ON until Phase 6.

### UI

> **Stale since Phase 5b** (noted in the 2026-11-11 review): the app is now light
> themed, with Setup · Organize · Triage · Sync tabs, a playlist shelf and an
> inspector instead of three panes. The text below is the original design and is
> kept for reference. Two things it promised are still missing and are scheduled
> in Phase 5f: `j/k` navigation in the table, and the top-bar **Sync** button with
> a pending-changes badge.

Dark, dense, keyboard-first. Three panes:

- **Left**: Inbox (count), Organized, Skipped · list of sub-playlists with
  emoji/color/count · "+ New playlist" (name + criteria note).
- **Center**: virtualized track table (cover, title, artist, added date,
  playlist chips). Search, filter by artist / untagged / "in N playlists".
  Multi-select + bulk assign.
- **Right / Triage mode**: one song at a time — big cover, play button,
  playlist toggle buttons numbered 1–9. Suggested playlists are pre-highlighted
  with their score and the reason ("valence 0.21 · tag: sad"); `a` accepts all suggestions.
- **Auto-sort view**: per playlist, a ranked list of candidate songs from the
  pool → tick/untick → bulk assign. This is the fast path for hundreds of songs.
- Keys: `j/k` move · `1–9` toggle playlist · `a` accept suggestions ·
  `o` open in Spotify · `space` play on active device (optional) · `enter` done → next · `s` skip · `u` undo · `/` search.
- Top bar: connection status, **Sync** button, pending-changes badge →
  opens Diff Preview → **Apply**.

---

## 5. Phases

### Phase 0 — Manual setup (human, ~10 min)

- [X] Install **Node 24.16.0 or newer** (check with `node -v`; versions below
  24.16.0 have a `node:sqlite` bug that silently truncates text), Git,
  VS Code, Claude Code (`npm i -g @anthropic-ai/claude-code`).
- [X] Spotify app created: **Listify**, Web API, redirect URI
  `http://127.0.0.1:8787/auth/callback` → copy the **Client ID** from the
  app's Settings page.
- [X] In Spotify, create an empty playlist named `Main – Archive`.
- [X] Terminal:
  ``mkdir listify && cd listify git init code .``
- [X] Get a free Last.fm API key: https://www.last.fm/api/account/create
- [X] Copy this `plan.md` into the folder. Create `.env`:
  ``SPOTIFY_CLIENT_ID=xxxx LASTFM_API_KEY=xxxx SPOTIFY_REDIRECT_URI=http://127.0.0.1:8787/auth/callback DRY_RUN=true``
- [X] VS Code terminal → `claude` → "Read plan.md and execute Phase 1."

### Phase 1 — Scaffold

- [X] Create `CLAUDE.md` containing: sections 2, 3 and 4 of this file
  (condensed), plus commands (`npm run dev`, `npm test`), plus rule
  "never write to Spotify outside `sync/apply.ts`".
- [X] npm workspaces, TypeScript strict, ESLint + Prettier, Vitest.
- [X] `package.json` → `"engines": { "node": ">=24.16.0" }` at the repo root.
- [X] DB access wrapped in one module (`server/src/db/index.ts`,
  `import { DatabaseSync } from 'node:sqlite'`). No `better-sqlite3` dependency.
- [X] `apps/server` (Fastify, port 8787) with `/api/health`.
- [X] `apps/web` (Vite + React + Tailwind, port 5173, proxy `/api` and `/auth` → 8787).
- [X] `.gitignore`: `.env`, `data/`, `node_modules`.
- [X] `npm run dev` starts both.

- **Checkpoint:** browser shows a page that displays `/api/health` OK. Commit.

### Phase 2 — Auth

- [X] `/auth/login` → PKCE → `/auth/callback` → store tokens in `settings`.
- [X] Auto-refresh; on failure return 401 `reconnect_required`.
- [X] `/api/me` → display name. UI: Connect / Connected as X.

- **Checkpoint:** login works end to end at `http://127.0.0.1:5173`. Commit.

### Phase 3 — DB + Pull (read-only)

- [X] Migrations for the data model in §4.
- [X] Spotify client: `getMyPlaylists`, `getPlaylistItems` (paginated), zod schemas.
- [X] Setup screen: pick **Main** and **Archive** from the user's playlists.
- [X] `POST /api/sync/pull` implements step 1 of the sync engine.
  Existing playlists the user owns can be "adopted" as sub-playlists.
- [X] Main can be **Liked Songs** instead of a real playlist (`GET /me/tracks`,
  `LIKED_SONGS_SENTINEL`) — appears as an option in the setup screen's Main
  picker; rejected if picked for Archive. Needs `user-library-read` — a user
  who connected before this landed must reconnect for the new scope.
- [X] Unit tests with recorded fixtures (no live calls in tests).

- **Checkpoint:** track count in DB == track count in Spotify Main. Commit.

**Known gap, carried to Phase 4:** the adopt-sub-playlist mechanism
(`POST /api/setup`'s `adopt` field, `pull()`'s handling of `kind='sub'`
playlists) is implemented and unit-tested, but the web UI only exposes
pickers for Main/Archive — there's no "adopt an existing playlist as a
sub-playlist" UI yet. Add that alongside the playlist CRUD in Phase 4's
three-pane layout.

### Phase 3b — Enrichment + suggestion engine

- [X] Add `external_ids.isrc` to the tracks table during Pull.
- [X] Provider interface + ReccoBeats + Last.fm providers (`LASTFM_API_KEY` in `.env`).
- [X] Background queue, status table, `/api/enrich/status` (progress + coverage %).
- [X] Tag normalization + synonym map (JSON file, editable).
- [X] `score(track, playlist)` pure function + tests. Recipes CRUD endpoints.

- [X] **Checkpoint:** reviewed against a real Spotify Liked Songs library (488
  tracks). ReccoBeats coverage 416/488 = 85.2%, Last.fm coverage 469/488 =
  96.1% — both well above the 60% bar, no fallback needed. Commit.

### Phase 4 — Organizer UI

- [X] No `frontend-design` skill was available in this session. Built the
  three-pane layout from §4, virtualized list (`@tanstack/react-virtual`),
  playlist CRUD (local only — no Spotify calls), assign/unassign,
  multi-select bulk assign, search + filters.
- [X] Triage mode + all keyboard shortcuts + undo stack.
- [X] Recipe editor per playlist (tag chips + range sliders), suggestion chips
  with reasons, Auto-sort view, feature columns sortable in the table.
- [X] "Which song is this?": `Open in Spotify` deep link (`spotify:track:…`).
  Optional: `PUT /me/player/play` on the active device. No in-app player.

- [X] **Checkpoint:** human organized real songs across several sessions,
  reporting friction each time — search losing focus, panels overflowing the
  viewport, undo toast overlapping other UI, bulk-assign requiring leaving
  Inbox view, skipped tracks stuck out of sync with playlist membership. All
  fixed and verified against the real running app. Commit.

### Phase 5 — Diff + Apply (DRY_RUN)

- [x] `diff()` as a pure function + thorough unit tests (adds, removes,
  shared songs, duplicates, local tracks, already-applied ops).
- [x] Diff Preview modal. `apply()` per §4 order, chunked by 100, backoff on 429,
  every op logged. With `DRY_RUN=true` only logs.
- [x] **If Main is Liked Songs** (`isLikedSongs()`), step 4.f's removal must call
  `DELETE /me/library` with Spotify URIs chunked by **40** — not the
  playlist-items removal endpoint (URIs, chunked by 100), and not the deprecated
  `DELETE /me/tracks` (IDs, chunked by 50). Cover both paths in `apply()`'s tests.
- [x] JSON snapshot + `Export JSON` / `Import JSON` of the whole DB.

- **Checkpoint:** human reviewed the dry-run log for a real batch (Sync tab →
  Preview Diff / Apply with `DRY_RUN=true`): 2 playlists created, 3+5 tracks
  added (one shared between both playlists, correctly deduped to 7 unique
  tracks added to Archive / removed from Main), backup written. Confirmed
  correct. Commit.

### Phase 5b — UI revamp: Organize + Triage

UI only apart from exposing two stored track fields read-only (see notes); no sync or Spotify changes. Mockups: canvas "Listify UI"
<https://claude.ai/artifact/63p1NHvSKyB6wxCiGRd9uz>. Stack stays React + Tailwind;
no new dependencies unless a step below says so.

- [x] Design tokens in Tailwind (`index.css` `@theme`): the light palette from the
  mockups (ground, surface, raise, line, text, muted, accent blue, done green),
  IBM Plex Sans + IBM Plex Mono (tabular numbers). Replace the hard-coded
  `zinc-*` classes. Shared building blocks: `Chip`, `Kbd`, `ProgressBar`.
- [x] App shell: header with tabs Setup · Organize · **Triage** · Sync (active
  tab underlined), undo indicator, connection status. `view` state gains
  `'triage'`. Keep `UndoIndicatorProvider` above both views.
- [x] **Organize** (the Ledger layout):
  - Progress card on top: % organized, Inbox / Archive / Skipped counts, and a
    "Triage the next song" button. Uses `statusCounts` from `/api/library`; no
    new endpoint.
  - Playlist shelf (horizontal tiles with counts) replaces the left pane. Keeps
    create, delete and edit recipe. Main and Archive stay read-only entries.
  - Status segmented control + search + sort above one dense table (cover,
    title/artist, album, playlists, suggested, energy, time). Keep the
    virtualization from Phase 4.
  - Floating bulk bar when songs are selected ("N selected, assign to …").
  - Right inspector for the focused song (suggestions, Play, Open in Spotify)
    with an "Open in Triage" button; the Auto-sort tab stays here.
- [x] **Triage** (the Deck layout, light theme): "Up next" queue rail, big song
  stage with audio facts and tags, 3×3 grid of target playlists (best match
  first, hotkeys 1–9), Skip / Accept 60+ / Done bar, and a session history column
  with Undo. Reuses `TriagePanel` logic (`registerHotkeys`, suggestions,
  `SUGGESTION_THRESHOLD`); extract it into a view-independent hook rather than
  copying.
- [x] Moving between views keeps the song: Organize → Triage starts on the
  focused song; leaving Triage returns to Organize with that song focused. New
  global hotkey `t` toggles the two views (ignored while typing).
- [x] Session history: the undo stack already holds labels; expose them (with
  timestamps) for the history column instead of a second store.
- [x] Responsive: layouts stack at phone width, tables scroll in their own box.
  Keyboard focus visible everywhere, contrast ≥ 4.5:1, `prefers-reduced-motion`
  respected.
- [x] Tests: update web tests for the new components (Testing Library, `lib/api`
  mocked, `react-virtual` mocked); cover the `t` hotkey, view handoff, bulk bar,
  progress card math, and that every Triage hotkey still works. `npm run lint`,
  `format:check`, `test`, `build` all pass.

- Implementation notes: the one server touch is read-only: `/api/tracks` now also
  returns `durationMs` and `addedAt` (already stored from Spotify) so the table
  can show a Time column. A "Columns" menu adds optional ones (all audio
  features, tags, date added, status) and remembers the choice in localStorage. IBM Plex is self-hosted (`apps/web/public/fonts`, SIL OFL licence included), so the
  app makes no external requests. Colour token for text is `ink`.

- **Checkpoint:** done. Human triaged real songs in both views and reviewed the
  UI; the Sync tab and Diff Preview still work. Merged in #33.

### Phase 5c — Concurrency hardening (several tabs / browsers)

PR #34. Same server, several clients: nothing here changes what is written to Spotify,
only prevents two clients from interleaving or acting on stale data.

- [x] `sync/lock.ts`: one sync-level operation at a time (`pull`, `apply`,
  `import`, `setup` change). A second caller gets `409 sync_in_progress`
  immediately (not queued); the lock is released on success and on error.
- [x] `pull` reads everything from Spotify first, then checks and writes in one
  synchronous stretch. If it would overwrite local assignments to an adopted
  playlist that Spotify doesn't have yet, it writes nothing and returns
  `409 pending_local_changes` (counts per playlist). `?force=true` discards them;
  Setup shows "Pull anyway (discard N local assignments)". (While `DRY_RUN` is on,
  `apply` never clears those assignments, hence the explicit override.)
- Known limit: the pull check sees local *additions* missing on Spotify, not a
  local *removal* of something Spotify still has (no last-synced baseline is
  stored), so such a removal is re-added by pull. Fixing it needs a baseline.
- [x] Revision counter bumped by every successful mutation, returned in the
  `x-listify-revision` header and streamed on `GET /api/events` (SSE;
  `GET /api/revision` for polling). Works across tabs *and* browsers.
- [x] Web: `ServerSync` refreshes all queries on any change; a change the client
  didn't make clears the undo history (with a toast) and re-checks the Spotify
  connection.
- [x] Tests for the lock, pull blocking, revision/SSE and the client logic;
  `sync-safety-reviewer` run on the diff.
- [x] Web test coverage: `@vitest/coverage-v8` as a dev dependency of
  `apps/web`, `npm run coverage -w apps/web`, and a CI gate (thresholds in
  `apps/web/vite.config.ts`: statements/lines/functions 95, branches 85; CI runs
  the server tests plainly and the web tests through `coverage`). Already on
  `master`: it shipped with #33, so nothing is left to do here.
- [x] Server coverage, same as the web: add `@vitest/coverage-v8` to
  `apps/server`, a `coverage` script, `coverage.include` over `src/**` (so files
  no test imports still count), and measure the current numbers first. Close
  the gaps that matter (`sync/`, `spotify/`, routes), then set thresholds just
  below the measured values and make CI run the server tests through
  `npm run coverage -w apps/server`, so the gate fails on regressions like the
  web one.

- **Checkpoint:** human opens two browsers, organizes in one and watches the
  other refresh; clicks Apply in both at once and sees the second refused.

### Phase 5e — Pre-live hardening (from the 2026-11-11 review)

A full review (as a Spotify engineer, a UI designer and a tech lead) found the
items below. **Everything in this phase must be done before Phase 6**: each item
either can lose songs, can break sync for good, or makes a real `apply` unsafe
to trigger. Endpoints were re-checked against the live Spotify docs on
2026-11-11 and are correct (`/playlists/{id}/items` GET/POST/DELETE with
`items`, page limit 50, `item` field, `POST /me/playlists`, `DELETE /me/library`
with 40 URIs, `external_ids` still returned). Items marked _(confirmed)_ were
reproduced with a throwaway test. Recommended order: 5e → 5f → 6 → 7, and decide
5d separately (see the review notes in 5d).

Setup validation (`routes/setup.ts`, Setup screen):

- [ ] Reject `mainSpotifyId === archiveSpotifyId` on the server and in the UI.
  Today nothing stops it, and `apply` would then "verify" against the same
  playlist and remove the songs from Main.
- [ ] Reject an `adopt` entry that is Main or Archive, and reject (or hide)
  playlists the user neither owns nor collaborates on: `GET
  /playlists/{id}/items` returns 403 for those. Filter the pickers by
  `owner.id === me.id` (or collaborative) and show the owner in the option.
- [ ] Changing Main leaves the old row as `kind='main'` in `playlists`; clean it
  up so there is one Main and one Archive row.

`apply` (`sync/apply.ts`):

- [ ] Stop on failure, as §4 step 5 says. Today a failed `createPlaylist` or
  `addToPlaylist` is logged and the run still archives and removes from Main.
  At minimum: only remove from Main the URIs whose sub-playlist adds all
  succeeded and that are verified in Archive. Add tests.
- [ ] Scoped apply: `apply({ uris })` or `{ limit }`, plus a way to pick the
  songs in the Sync tab. Phase 6's "batch of 5 songs" cannot be done today,
  because `apply()` always applies the whole diff.
- [ ] After a real (non dry-run) apply, refresh local state (run a pull, or
  update `in_main` / `in_archive` directly) so counts are not stale.
- [x] Write the backup snapshot only when there is something to apply (never on a
  dry run), and keep the last 5.
- [ ] `POST /api/tracks/:uri/status` accepts `organized` for a song in no
  playlist, which would archive it and remove it from Main with no destination.
  Reject it.

`pull` (`sync/pull.ts`, `db/playlists.ts`):

- [ ] _(confirmed)_ A sub-playlist that holds the same track twice makes
  `replacePlaylistTracks` fail with `UNIQUE constraint failed`, so every pull
  returns 500 until the duplicate is removed in Spotify. Dedupe the URIs.
- [ ] Run the whole write phase in one transaction. Today a failure part-way
  leaves the membership flags reset and only some playlists replaced. This
  also makes a large pull much faster (one commit instead of thousands).
- [ ] Last-synced baseline: store, per playlist, the membership as of the last
  successful pull/apply. This fixes the "known limit" from Phase 5c. Without it,
  after the first real apply a pull silently re-adds anything unassigned
  locally, and skipping an organized song leaves it `skipped` **and** assigned.
  With the baseline, `diff` gains a `removeFromPlaylist` operation and pull can
  tell a local removal from a Spotify-side addition. (If this is too large for
  this phase, Phase 6 must state that removals are not synced yet and the UI
  must say so.)
- [ ] Ghost tracks: a song removed from Main in Spotify and never organized
  stays in the Inbox forever (`in_main = 0`, `in_archive = 0`, no playlists),
  and assigning it would add it back on apply. Hide or prune those on pull.
- [ ] Decide and document: adopting an existing playlist marks all its songs
  `organized`, so the next apply adds all of them to Archive. Confirm with the
  human that this is wanted.

Auth and Spotify client (`spotify/auth.ts`, `spotify/client.ts`):

- [ ] Token refresh: only clear the tokens on `invalid_grant` (what the docs
  say). Today any failure, including a network blip, wipes them and forces a
  reconnect.
- [ ] Token refresh single-flight: concurrent requests share one in-flight
  refresh. Today two requests arriving after expiry both refresh, and if
  Spotify rotates the refresh token the second one disconnects the user.
- [ ] Store the Spotify user id (and the authorization date) at the callback.
  If a different user connects, refuse or warn instead of reusing the same
  local library; with Main = Liked Songs a pull would mix two libraries.
  Refresh tokens last 6 months from authorization and refreshing does not
  extend them, so show "reconnect by `<date>`" ahead of time.
- [ ] Compare the stored `spotify_scope` with `SPOTIFY_SCOPES`; if one is
  missing, answer `reconnect_required` instead of a 500 from the first 403.
- [ ] Map Spotify 401 → `reconnect_required` and 403 → a clear message in
  `pull`, `apply`, `diff` and `GET /api/playlists` (which has no error handling
  today). One shared error handler instead of the try/catch repeated per route.
- [ ] Request helper: cap `Retry-After` (fail with a message above ~60 s), add a
  fetch timeout (`AbortSignal.timeout`), retry 5xx on GETs with backoff, and
  handle a non-numeric `Retry-After`. Today a long wait or a hung request holds
  the sync lock indefinitely.
- [ ] Route `getMe` and `playTrack` through the helper, and zod-validate the
  `createPlaylist` response.
- [ ] `playTrack` is a Spotify write outside `sync/apply.ts`. Record it in
  CLAUDE.md as the one allowed exception (playback, not library data).

Server safety (`app.ts`, `routes/export.ts`, `db/export.ts`):

- [ ] _(confirmed)_ Any web page can send POSTs to the server: a request with a
  foreign `Origin` and `Host` is accepted. Add an `onRequest` hook that
  requires `Host` to be `127.0.0.1:8787` and, when `Origin` is present, to be
  the web origin. With dry-run off this otherwise exposes `apply` and
  `pull?force=true` to cross-site requests and DNS rebinding.
- [ ] _(confirmed)_ Import fails with 413 above 1 MB (Fastify's default body
  limit). Raise `bodyLimit` for `/api/import`.
- [ ] Import: check column names against the real table columns (they are
  interpolated into SQL today), validate the per-table shape, and write a
  backup snapshot before replacing anything.
- [ ] Schema migrations runner (`PRAGMA user_version`, ordered steps) replacing
  the hand-written `ALTER`. Needed by the baseline above and by Phase 5d.
- [ ] Index on `playlist_tracks(track_uri)`; wrap the bulk assign/unassign
  routes in a transaction.

Sync tab safety (`SyncPanel.tsx`):

- [ ] `GET /api/config` (or a field on an existing endpoint) exposing `dryRun`,
  and a permanent banner showing the mode. Remove the hard-coded "Until Phase
  6" text.
- [ ] Apply requires a fresh preview and a confirmation that states the counts
  ("add 12 to Road, 30 to Archive, remove 30 from Main"). Show playlist names
  (not `#12`) and let the song list be expanded.
- [ ] Confirmation before Import ("replaces all local data") and Disconnect.

Tests and docs:

- [ ] Tests for every item above; in particular the cases the 95% coverage gate
  did not catch: duplicate in a sub-playlist, Main = Archive, refresh failing
  from a network error, two concurrent refreshes, foreign-origin POST.
- [ ] Docs drift: add `user-library-read user-library-modify` to the scopes in
  CLAUDE.md; fix the comment in `spotify/liked-songs.ts` and `config.ts` that
  still says `DELETE /me/tracks`; README commands.
- [ ] Run `sync-safety-reviewer` on the whole diff.

- **Checkpoint:** human picks the same playlist for Main and Archive and is
  refused; adds a duplicate to a sub-playlist in Spotify and pull still works;
  turns the network off for a minute and is still connected afterwards; runs a
  dry-run apply of 5 chosen songs and the log lists only those. Commit.

### Phase 5f — Navigation and UI fixes (from the 2026-11-11 review)

UI only. None of this can lose data, but it is what makes the monthly flow
awkward today. Do it before Phase 7's monthly-flow test at the latest.

Navigation:

- [ ] Open on Organize when Main and Archive are already configured (today every
  reload lands on Setup). Keep the view in the URL hash so reload and Back work.
- [ ] One place for sync: move **Pull** into the Sync tab next to Preview and
  Apply, and add the top-bar **Sync** button with a pending-changes badge
  promised in §4. Today Pull lives in Setup and needs Save pressed first on
  every visit (`saved` is only kept in component state).
- [ ] Setup: explain what Main and Archive are, show pull progress and the pull
  summary (counts, skipped episodes), and add the **adopt existing playlist** UI
  (gap carried from Phase 3; Phase 4 was ticked without it). Move
  `SetupAndPull` out of `App.tsx` and onto React Query like the other views.
  Remove the "/api/health OK" debug line from the login screen.
- [ ] Empty state in Organize before the first pull, with a link to Setup/Sync.

Triage:

- [ ] "Done → next" must advance even when the song was not assigned. Today it
  returns to the first Inbox song, which is the same one.
- [ ] More than 9 playlists: the ones beyond the ninth cannot be reached. Add an
  overflow ("more…" / paging / type-to-filter).
- [ ] Offer a stable target order as an option. Sorting best-match-first means
  key `3` is a different playlist for every song.
- [ ] Handle a failed suggestions request (unhandled rejection today). Show
  tempo as BPM and loudness in dB. Use `Kbd` for the `o` hint. De-duplicate tags
  that come from two sources.
- [ ] A shortcuts help overlay (`?`).

Organize:

- [ ] Keyboard navigation in the table (`j/k`, Enter to inspect, `x` to select),
  as §4 specified.
- [ ] `aria-label` on the icon-only row actions (↺ ▶ ↗); move the destructive
  Reset away from Play. Clicking a playlist chip unassigns at once: make the
  affordance explicit (an ✕ on the chip).
- [ ] Progress card: the "Archive" figure shows the `organized` count, not what
  is in Archive. Rename it or use the real count; decide whether skipped songs
  count in the percentage.
- [ ] Bulk Skip / Reset send one request, one undo entry and one toast per song.
  Make them one bulk call and one undo entry.
- [ ] Undo of an assign (single or bulk) also removes assignments that existed
  before the action. Record only what the action actually added.
- [ ] Playlist shelf: rename, emoji and criteria note (the API already supports
  them); a better layout than horizontal scroll once there are many playlists.

Recipe editor:

- [ ] `role="dialog"`, `aria-modal`, focus trap, close on Escape, labels tied to
  their inputs.
- [ ] The text says "any match counts" but the score is the fraction of include
  tags matched. Fix the text or the scoring, and show how many songs match.

Other:

- [ ] Enrichment status in the UI (`/api/enrich/status` exists and is unused):
  progress and coverage, and refresh the lists when enrichment finishes.
- [ ] Viewer for the `operations` log (§4: "show the log").
- [ ] Replace the hard-coded `amber-700` with a token; give error and info
  toasts different styles and keep them clear of the bulk bar.

- **Checkpoint:** human reloads on Organize, runs Pull → triage → Preview →
  Apply (dry-run) without visiting Setup, and triages a song with ten or more
  playlists using only the keyboard. Commit.

### Phase 5d — Multiple Spotify accounts

Today the app assumes one Spotify user: one token set, one Main/Archive pair,
one library. Goal: connect several accounts and organize each one's Main into
its own playlists, switching between them in the UI. Do this **before Phase 6**:
changing the schema is much cheaper before the first real `apply`.

Decisions to confirm with the human before coding (record the answers here):

- Whose accounts? (the same person's several accounts vs. other people's) — it
  decides whether a song's classification is ever shared across accounts.
- Does anything cross accounts? Default proposal: only the **track metadata,
  audio features and tags** are shared (one cache keyed by URI); statuses,
  playlists, assignments and recipes are strictly per account.
- Check Spotify's current rules for apps in development mode (allow-listed
  users, Premium requirement per user) against the live docs, per CLAUDE.md,
  before promising that N accounts can connect.

Review notes (2026-11-11) — read before starting, and settle them with the human:

- **Ordering is an open decision.** The review recommends 5e → 5f → 6 → 7 first
  and this phase afterwards: it is the largest refactor in the plan, its three
  questions above are still unanswered, and it delays going live. The original
  argument for doing it first (schema changes are cheaper before the first real
  apply) still holds; the human decides.
- **Verified against the live docs (2026-11-11):** a development-mode app allows
  up to **5** authenticated users, each added to the app's allowlist by hand; a
  user who is not on it can log in but every API call returns 403. Only the app
  owner needs Premium.
- **Gap in the data-model step below:** `tracks` has `uri` as its primary key
  and stays global, so `status`, `in_main` and `in_archive` cannot simply "move
  under an `account_id`". They need a new per-account table (for example
  `account_tracks(account_id, track_uri, status, in_main, in_archive)`), and
  every query that reads them changes.
- **Cheaper alternative to evaluate first:** one database file per account
  (`data/<spotify_user_id>/app.db`), chosen from the active-account header.
  Isolation holds by construction, there is no schema migration, and export /
  import stay as they are. The cost is that the enrichment cache is no longer
  shared (re-fetch it, or keep it in a separate shared database), and `db` stops
  being a module-level singleton.
- Prerequisites now in Phase 5e: the migrations runner, and storing the Spotify
  user id at the callback (which already blocks a second user from silently
  reusing the first one's library).

Steps:

- [ ] Data model: an `accounts` table (Spotify user id, display name, token set,
  created at). Per-account state moves under an `account_id`: Main/Archive
  settings, playlists, `playlist_tracks`, track status and `in_main` /
  `in_archive`, the `operations` log and the recipes. Track metadata, features,
  tags and enrichment status stay global.
- [ ] Migration of the existing single-account database: the current rows are
  assigned to the account created on the next login; a backup snapshot is
  written first; the migration is idempotent and tested on a copy of a populated
  DB. Snapshot export/import gets a new version that carries the accounts
  (never the tokens).
- [ ] Auth: "Add account" starts the PKCE flow again without dropping the
  existing ones; the callback maps the returned Spotify user to an account row;
  disconnecting removes one account's tokens only; token refresh and the
  "Reconnect" error are per account.
- [ ] Active account: the web app sends it explicitly with every `/api/*`
  request (a header), so two tabs/browsers can work on different accounts at
  once; the server never falls back to an implicit global "current" account.
  Header shows an account switcher and "Connected as …" for the active one.
- [ ] Sync engine takes an explicit account: `pull(accountId)`,
  `diff`/`apply(accountId)`. **Safety invariant:** `apply` only ever uses that
  account's token on that account's playlists; add tests that two accounts with
  overlapping songs never read or write each other's rows. The 5c lock becomes
  per account (a long apply on one must not block the other), and the revision
  / SSE stream carries the account so a change in one account doesn't refresh
  or clear undo for another.
- [ ] Setup, Organize, Triage and Sync all follow the active account; switching
  accounts resets the view state (selection, focused song, undo history).
- [ ] Tests: migration, isolation between accounts, per-account lock and
  revision, auth callback for a new and an already-known user, account switcher.
  Run `sync-safety-reviewer` on the whole diff.

- **Checkpoint:** human connects a second account, organizes a few songs in each,
  runs a dry-run Apply for both and checks the logs touch only their own
  playlists. Commit.

### Phase 6 — Go live, carefully

Requires Phase 5e complete. Review notes (2026-11-11): as first written this
phase could not be carried out — `apply()` had no way to apply only 5 songs, a
Liked Songs Main cannot be duplicated as a playlist, and there was no rollback
or post-apply step. The steps below replace the original three.

- [ ] Safety copy of Main. If Main is a playlist: duplicate it in Spotify. If
  Main is **Liked Songs**: it cannot be duplicated, so export the JSON backup
  and copy Liked Songs into a temporary playlist (select all → add to playlist
  in the desktop app).
- [ ] Write the rollback procedure here before flipping the flag: how to put
  songs back into Main from the pre-apply snapshot. Note that re-adding to Liked
  Songs resets their "date added".
- [ ] `DRY_RUN=false` and restart; the Sync tab banner must show "live".
- [ ] Scoped apply of **5 chosen songs** (needs the scoped apply from 5e).
  Verify in Spotify: in sub-playlists ✔ in Archive ✔ gone from Main ✔. Include
  one song that is in two sub-playlists and, if possible, one that appears
  twice in Main, to see how Spotify removes duplicates (the docs do not say
  whether every occurrence is removed).
- [ ] Pull afterwards and check the local counts match Spotify and the diff is
  empty for those 5 songs.
- [ ] If the last-synced baseline was deferred in 5e: removals (unassign, skip,
  delete playlist) are **not** synced yet and a pull re-adds them. Say so in the
  UI and do not rely on them until Phase 7.
- [ ] Then full apply, then pull again.

- **Checkpoint:** Main contains only un-triaged and skipped songs (skipped songs
  stay in Main by design). Commit + tag `v1.0`.

### Phase 7 — Re-organize & monthly flow

- [ ] "Pool" view = Archive + Main: create a new playlist with new criteria
  from already-organized songs; remove a song from a sub-playlist;
  rename/delete playlists (delete = unfollow, behind a confirm).
- [ ] Monthly flow test: add songs to Main in Spotify → Sync → they land in
  Inbox → triage → Apply.
- [ ] Drift handling: if a sub-playlist was edited in the Spotify app, Pull
  shows the difference and asks "keep Spotify's" or "keep local".

Review notes (2026-11-11):

- Drift handling and "remove a song from a sub-playlist" both depend on the
  last-synced baseline and the `removeFromPlaylist` diff operation scheduled in
  Phase 5e. If they were deferred there, they are the first step here.
- New diff operations needed: `removeFromPlaylist`, `renamePlaylist`,
  `unfollowPlaylist`. Check each endpoint against the live docs first. In
  particular "delete = unfollow": the scopes listed for `DELETE /me/library`
  (`playlist-modify-*`, `user-follow-modify`) suggest playlists are now removed
  through that endpoint, but this was **not** confirmed.
- Define the status of a song that is in Archive but in no sub-playlist
  ("orphan"): today unassigning an applied song sends it back to `inbox` even
  though it is no longer in Main. The Pool view needs that state to be explicit.
- The monthly-flow test assumes Pull is reachable from the Sync tab (Phase 5f).

- **Checkpoint:** human runs a full monthly cycle. Commit + tag `v1.1`.

### Phase 8 — Optional

- [ ] One-click launcher (`start.cmd`) that runs the server and opens the browser.
- [ ] Tauri wrapper for a desktop icon.
- [ ] Stats: songs per playlist, orphans (in Archive but no sub-playlist).

Review notes (2026-11-11):

- The launcher would start Vite's dev server. First make Fastify serve the built
  web app (`apps/web/dist`) so the whole app is one process on one port; that
  also makes the Host/Origin check from Phase 5e simpler.

### Backlog (2026-11-11 review, not blocking, no phase yet)

Suggestion quality (`enrich/score.ts`):

- [ ] _(confirmed)_ "Learn from examples" can never produce a suggestion by
  itself: with no recipe the final score is `(0 + example) / 2`, at most 50,
  below the threshold of 60. Use the example score alone when the recipe is
  empty.
- [ ] _(confirmed)_ Cosine similarity over all-positive 0–1 features does not
  discriminate: a song identical to the playlist profile scores 50 and an
  opposite one 49. Use a distance on centered values (or per-feature z-scores).
- [ ] The tag-profile score averages over all of the song's tags, so songs with
  many tags are penalised. The "based on similar songs" reason is shown even
  when the playlist has fewer than 10 examples.

Performance (fine at ~500 songs, not at thousands):

- [ ] The web app loads up to 5000 tracks in three queries and refetches all of
  them after every change, twice (its own invalidation plus the SSE one).
  Paginate or patch the cache.
- [ ] `listTracksForReview` runs four queries per track and prepares the
  statements inside the loop. Use joins and prepare once. Add an index on
  `tracks(status)`.
- [ ] ReccoBeats accepts several ids per call; the provider sends one per song.

Revision / SSE (`revision.ts`, `serverEvents.ts`):

- [ ] Play, `enrich/run` and a dry-run apply bump the revision, which clears the
  undo history in other tabs although no data changed.
- [ ] Enrichment finishing does not bump it, so open tabs do not refresh.
- [ ] The counter restarts at 0 when the server restarts while clients keep the
  old maximum, so external changes go undetected for a while. Send a boot id.

Enrichment:

- [ ] `catch {}` in the queue hides the error; log it.
- [ ] `not_found` is never retried, though new releases get data later. Retry
  after some days.
- [ ] Artists are stored joined by commas and split again for Last.fm, which
  breaks names such as "Tyler, The Creator". Store them as a JSON array.
- [ ] Last.fm: strip "- Remastered …" / "(feat. …)" from titles and use
  `autocorrect=1`; give artist-level fallback tags a lower weight.
- [ ] The queue is not under the sync lock and can run during an import.

Other:

- [ ] Search does not escape `%` and `_`, and does not search the album.
- [ ] `createPlaylist` could create a duplicate if the process dies between the
  Spotify call and saving the id; names are not unique on Spotify.
- [ ] Tokens are stored in plain text in `data/app.db` (accepted for a local
  app; they are excluded from exports). Revisit if the app is ever packaged.

---

## 6. Rules for Claude Code

1. One phase per session; stop at the checkpoint and summarize what to test.
2. Check the live Spotify reference before writing any endpoint call.
3. All Spotify writes go through `sync/apply.ts`. Nothing else may mutate Spotify.
4. Never remove from Main what is not verified in Archive.
5. Tests never hit the live API. Secrets never leave `.env`.
6. Small commits, conventional messages. Update the checkboxes in this file.
