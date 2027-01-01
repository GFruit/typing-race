# Typing Race: Architecture & Decisions

> Living design doc. Read this first. Update the **Status log** at the bottom
> whenever you make a decision or finish a step, so a fresh session (human or AI)
> can pick up without re-deriving context.

## What this is
A room-based multiplayer typing-race website. Players connect to a shared room,
spectate, and can join upcoming races. The server is authoritative: it owns all
race state and stats; clients only send *intents* (e.g. "I want to race",
"here's my typing progress") which the server validates.

## Stack
- **Server:** Colyseus 0.17 (Node.js). Authoritative multiplayer framework.
  Chosen for built-in rooms, automatic state sync (server mutates state → deltas
  auto-broadcast to clients), and matchmaking. Docs: https://docs.colyseus.io
- **Client:** Plain HTML + JS via the `@colyseus/sdk` browser build (our own copy in
  `client/`, no build step) for now. Deliberately framework-free so the game logic stays the focus.
  Can migrate to SvelteKit/React later; the SDK is framework-agnostic.
- **Transport:** WebSockets (Colyseus default). Server listens on port `2567`.

## Layout
```
/                      project root (created by `npm create colyseus-app`)
├─ src/
│  ├─ app.config.ts    server config: registers rooms (see "Registering rooms")
│  ├─ index.ts         entry point (generated; usually untouched)
│  └─ rooms/
│     ├─ RaceRoom.ts   the room logic (join/leave, message handlers)
│     ├─ raceGroup.ts  which racers each player sees in a race of more than 10
│     └─ schema/
│        └─ RaceState.ts   the SYNCHRONIZED state (players, phase)
└─ client/
   ├─ index.html       the whole client for now (HTML + CSS + JS in one file)
   ├─ preview.png      the picture shown with a shared link
   └─ colyseus-sdk-<version>.js   the Colyseus client library, unchanged from npm
```

## Core model
- **One lobby**, registered under the name `race_room`, with no racer limit.
  Opened at server start (`index.ts`), kept open while empty, and
  `RaceRoom.onCreate` refuses a second, so `joinOrCreate` always puts everyone
  together.
- **Private rooms**: the same `RaceRoom` class registered as `private_room`, one
  per code, reached at `/r/<code>`. Joining a code opens the room if nobody is in
  it, and it closes when empty, so links never go dead. Everyone is in the race:
  arriving opts you in and finishing keeps you in; only Spectate takes you out,
  until you press Play. Going AFK only costs you the current race.
  - Only the host (`RaceState.hostId`) starts races (`"startRace"`), and results
    stay up until they do. The host is whoever created the room: `POST /rooms`
    hands out a secret key plus the code derived from it, so the server can
    recognize them without storing anything. The client keeps the key in
    `localStorage` (`typingRace.hostKey.<code>`). While they're away, whoever has
    been in the room longest stands in.
  - Only the creator, not a stand-in, can kick (`"kick"`) or ban (`"ban"`) players and turn chat off
    for everyone else (`"setChat"`, `RaceState.chatOff`).
- **RaceState** (the synchronized state, in `schema/RaceState.ts`):
  - `phase: string`, room lifecycle: `"waiting" | "countdown" | "racing" | "finished"`.
  - `countdown: number`, reused for different waits: seconds until the race starts
    while `phase === "countdown"`, seconds until the next race while
    `phase === "finished"`, and an estimate of that while `phase === "racing"` (in a
    private room: until the race ends). 0 otherwise.
  - `quote: string`, the text for the *upcoming* race. Always populated: picked
    on room creation and again every time the room settles back to `"waiting"`,
    so it's previewable well before anyone queues, and carried unchanged
    through `"countdown"` into `"racing"`.
  - `quoteId: number`, increments every time a new quote is picked. The quote
    pool is small enough that consecutive races can land on identical text, so
    clients must detect "a new race started" via this counter, not by
    comparing `quote` itself.
  - `players: Map<sessionId, Player>`, everyone currently connected.
  - `chat: ChatMessage[]`, recent chat history, capped at CHAT_HISTORY_LIMIT
    (50; oldest dropped first). Synced like everything else, so a fresh
    joiner gets the backlog for free. Each `ChatMessage` has `sessionId`
    (for "is this me" styling), `name`, `text`, `sentAt`. Sanitized the same
    way as player names (trim, cap at 200 chars, empty ignored). Always
    available regardless of `phase`; it's cosmetic, not part of the race.
  - `grouped: boolean`, true from the start of a race with more than 10 racers
    until the room is `"waiting"` again. The server then sends each client a small
    `"group"` message 5 times a second: which racers to list and which rivals get
    a live caret (`raceGroup.ts`), with their numbers.
  - `bigRace: boolean`, the same above 100 racers. `Player.progress`/`wpm` are then
    only synced once a racer is done, so live ones only come with `"group"`.
- **Player**:
  - `name: string`. Set on join from the client-supplied name (see
    `joinOrCreate` options), and changeable any time via the `"setName"`
    message; sanitized server-side either way (trim, cap at 20 chars, empty
    falls back to `"guest"`). Client persists its own name in
    `localStorage` so it survives reloads.
  - `emoji: string`, the racer's avatar that rides along its progress bar
    (purely cosmetic personality). Assigned a random one from a fixed pool
    (`EMOJIS` in RaceRoom) on join, changeable any time via the `"setEmoji"`
    message; restricted server-side to that same pool so a client can't
    inject arbitrary text. Client persists its own choice (including a first
    server-assigned random one, captured from synced state) in `localStorage`
    and sends it back as a join option, so an avatar stays stable across
    reloads.
  - `status: string`: `"watching"`, `"racing"` (in the race being set up or run)
    or `"queued"` (in the race AFTER this one). Opting in gives `"racing"` while
    `acceptsNewRacers()` holds (`"waiting"` or `"countdown"`) and `"queued"` otherwise; queued players become
    `"racing"` when the room next settles back to `"waiting"`. Backing out to
    `"watching"` is always allowed, even mid-race.
  - `playAgain: boolean`, a finished racer asked for another race. They stay
    `"racing"` (and in the results) until this one is over.
  - `progress: number`, 0..1 fraction of the quote typed correctly so far.
  - `wpm: number`, live words-per-minute, server-computed.
  - `finished: boolean`, true once `progress` reaches 1. A race has no time
    limit: it ends once everyone still in it has finished.
  - `place: number`, final standing (1 = first, ...), 0 until ranked. Assigned
    in finish order.
  - `wins: number`, races won in this room since the tab opened. Racing alone doesn't
    count. Kept on the server by `publicId`, so a refresh doesn't reset it.
  - `slotOrder: number`, a per-room counter stamped on opting in; 0 = never
    has. Deliberately NOT cleared on the way back to `"watching"`, so an AFK
    dropout's leaderboard row keeps its position. Clients order both the sidebar
    racer list and the race tracks by it.
  - `afk: boolean`, true if the server took this player out of the race for
    going idle, to `"watching"` or, in a private room, `"queued"` (no `"typeProgress"` for INACTIVITY_TIMEOUT_MS).
    Reset false at the start of every race. Lets clients keep their
    leaderboard row in place (tagged "AFK") instead of it vanishing and
    reshuffling the rest of the list.
  - Server never trusts a client's own progress/wpm/finished/place claim: it
    recomputes `progress`/`wpm` itself from the raw input string sent via the
    `"typeProgress"` message, and only it assigns `place` (see RaceRoom).
    (Later: `connected`, ...)

## Golden rule: the server is authoritative
Clients NEVER set their own stats. They send messages describing intent; the
server decides what happens and mutates `this.state`. This is what makes stats
trustworthy and the anti-cheat story simple. When adding a feature, ask:
"could a malicious client lie about this?" If yes, the server must compute/verify it.

## How state sync works (mental model)
1. Server mutates `this.state` (e.g. `player.status = "racing"`).
2. Colyseus encodes only the *change* and pushes it to every client (~20fps).
3. On each client, `room.onStateChange(state => ...)` fires with the latest state.
   Step 1 just re-renders the player lists from scratch on every change. Simple
   and fine for small state. Later we can switch to fine-grained callbacks
   (`Callbacks.get(room).onAdd/onRemove/listen`) if re-rendering gets expensive.

## Registering rooms
In `src/app.config.ts`, the room must be registered under the name `race_room`.
With the 0.17 `defineServer` API it looks like:
```ts
import { defineServer, defineRoom } from "colyseus";
import { RaceRoom } from "./rooms/RaceRoom";

export const server = defineServer({
  rooms: {
    race_room: defineRoom(RaceRoom),
    private_room: defineRoom(RaceRoom).filterBy(["code"]),
  },
});
```
The scaffold may instead generate the older `@colyseus/tools` style with
`gameServer.define("my_room", MyRoom)`. Either is fine; just register
`RaceRoom` under the name `"race_room"` wherever the example room is registered.

## Conventions
- Small, independently testable steps. Test by opening 2+ browser tabs.
- Keep the synchronized state minimal; only what clients must see. Ephemeral
  server-only data (timers, buffers) lives on the room instance, not in state.
- Update the Status log below after each step.

## Roadmap
- [x] **Step 1: Presence.** One room, auto-spectate on visit, live player list,
      Join/Spectate toggle that syncs to everyone.
- [x] **Step 2: Race lifecycle.** Countdown + phases + a quote to type.
- [x] **Step 3: Typing + progress.** Client reports progress; server validates
      and computes WPM; progress bars.
- [x] **Step 4: Results & auto next race.**
- [x] **Step 5: Chat, reconnection, then multiple rooms.** All sub-steps
      done (see Status log); match-making.md's matchmaking overhaul is
      complete pending real-world feedback from actually using it.
  - [x] Racer cap (5/room, spectators uncapped) + fullest-room-first
        matchmaking placement + the 5-second countdown lock rule.
  - [x] Solo instant-start.
  - [x] Post-race room merging (the "Anchor Host" illusion's backbone).
  - [x] Instant leave on tab close (was riding the reconnection grace
        window; then a split-grace by close code; finally a pagehide HTTP
        beacon so it also works behind a WS proxy like Render - see Status log).
  - **Descoped per user decision (2026-07-23):** match-making.md's "kick
        idle spectators to global idle after a whole round untouched" -
        not wanted, spectating with no action taken isn't something that
        should get you removed. Only a real disconnect (see above) removes
        someone now.
  - [x] Switch Lobby (generalized beyond just full-room spectators per user
        request - see Status log).
  - [x] Queue for the next race (a third player status, `"queued"`) - the
        other half of match-making.md's "Full Room Spectators" pair of
        buttons, generalized the same way Switch Lobby was: opting in is no
        longer refused for *timing* reasons anywhere, it just reserves you a
        slot in the next race instead. See Status log.
  - [x] Remaining Anchor Host UX polish (join framing, timer bump banner;
        chat history through a merge needed no new work, already unbroken).
        A quote-update toast was tried and then deliberately dropped per
        user feedback - see Status log.
- [x] **One lobby** (replaces Step 5's multiple rooms).
  - [x] Server and buttons: a single uncapped lobby; merging, Switch Lobby, seat
        holds and the race queue removed.
  - [x] Layout for a crowded lobby: a scrolling racer list, checked with 10-20
        bots on desktop and phone.
- [x] **Private rooms** (for streamers and friend groups).
  - [x] Create and join by link, with everyone automatically in the race.
  - [x] Host: only they start the race; keeps the role through a refresh.
  - [x] Load test with hundreds of real connections; a racer list that works at
        that size.
  - [x] Stop sharing `clientId` with everyone: joining with someone else's kicked
        them out.
  - [x] Moderation: kick players, turn chat off.
- [x] **Step 6: Mobile.** A compact layout for phones (client-only, no server
      or schema changes). The wide layout is deliberately untouched - see the
      Status log entry for the breakpoint and what it rearranges.
- [x] **Auto-join (opt-in back-to-back racing).** Finishing a race now
      returns you to spectating by default (re-opt-in per race, no pressure);
      an opt-in "Auto-join" switch in Settings keeps power users
      in for seamless back-to-back races. See Status log.

## Status log
- 2026-07-21: Project bootstrapped. Chose Colyseus 0.17 + plain HTML/JS client.
  Step 1 (presence) implemented: RaceState + RaceRoom + client/index.html.
- 2026-07-21: Scaffolded the actual runnable project (package.json, tsconfig,
  src/app.config.ts registering `race_room`, src/index.ts) since only the three
  source files existed with no build setup. Verified Step 1 end-to-end
  (Checkpoint B, two tabs); confirmed working.
- 2026-07-21: Step 2 (race lifecycle) implemented: RaceState gained
  `countdown`/`quote`; RaceRoom starts a 5s countdown once someone queues to
  race, cancels it if all racers leave before it ends, and on 0 picks a random
  quote and moves to `"racing"`. `setStatus` is now ignored once `phase` is
  `"racing"`/`"finished"` (roster locks for the live race). Client shows a
  phase banner and the quote text (read-only; typing input is Step 3).
  Verified with a scripted Colyseus client (waiting → countdown ticking 5→1 →
  racing with quote populated).
- 2026-07-21: Step 2 fixes from manual testing: (1) countdown now requires
  `MIN_RACERS = 2`, not 1; (2) `setStatus` asymmetry: joining a live race is
  still blocked, but bailing out to spectate mid-race is now always allowed
  (and if that drops racers to 0, the room resets to "waiting"); (3) client
  status line now recomputes every render instead of freezing at the initial
  "spectating" text from connect; (4) client redesigned to a Twitch-style
  layout: quote/phase banner always visible in a large left "arena" panel,
  join/spectate button + Racing/Watching panels in a fixed right sidebar.
  Re-verified the roster rules with a 2-client scripted test.
- 2026-07-21: Step 3 (typing + progress) implemented: Player gained
  `progress`/`wpm`/`finished`. Clients send their raw current input via a new
  `"typeProgress"` message; RaceRoom never trusts it; it recomputes the
  longest matching prefix against `state.quote` itself and derives
  progress/WPM from that (a client sending garbage or claiming "finished"
  without matching text is simply ignored). `startRace()` resets these fields
  for every racer at the start of each race. Client adds a live-highlighted
  typing input (green/red per character, cosmetic only) and per-racer
  progress bars + WPM in the sidebar. Also reworked `.layout` so the sidebar
  hugs the right edge of the screen (dropped the centered max-width). Verified
  with a scripted 2-client test: correct full-quote input -> progress 1 /
  finished true; garbage input -> progress 0 / finished false.
- 2026-07-21: Step 3 UI fixes from feedback: (1) moved progress bars/WPM out
  of the sidebar's Racing panel; that panel is now a plain name list like
  Watching, and a new `#leaderboard` (progress bars + WPM) sits above the
  quote in the arena instead; (2) `#quote`/`#typeInput` are now centered as a
  block within the arena (`max-width` + flex `align-items: center` on
  `.arena`) while text inside stays left-aligned (ragged right), not
  center-aligned per line; (3) RaceRoom now runs a 500ms `wpmTicker`
  (`this.clock.setInterval`) that recomputes every non-finished racer's wpm
  from their last-known correct-char count, so wpm keeps updating (and decays
  if someone stops typing) instead of only refreshing on keystrokes. Verified
  with a scripted test: wpm sampled every 700ms while idle after one keystroke
  burst decreased steadily (116 -> 60 -> 47 -> 40 -> 30) instead of freezing.
- 2026-07-21: Two more client-only fixes: (1) the typing cursor's
  `border-left` added real width to whichever character span it was on, so
  when the cursor landed on the first character of a wrapped line, that whole
  line shifted ~1px right relative to the others; switched to `box-shadow`
  (paints without affecting layout) so the text never moves. (2)
  `fillLeaderboard` wiped and rebuilt every `.racer-fill` div on every render,
  so there was never a persisting element for the CSS width transition to
  animate from; every progress-bar update was an instant jump. Reworked it
  to keep one DOM row per sessionId across renders (map keyed by sessionId,
  update in place, only add/remove rows when the racer set changes), and
  bumped the transition to `.25s ease-out`.
- 2026-07-21: Step 4 (results & auto next race) implemented: Player gained
  `place`. RaceRoom ends the race (`phase -> "finished"`) once every racer's
  `finished` flips true, or after RACE_TIMEOUT_MS (60s), whichever comes
  first; stragglers still racing at that point are ranked afterward by
  progress (marked DNF, not "finished"). `state.countdown` is reused during
  `"finished"` to count down RESULTS_SECONDS (8s) before the room resets to
  `"waiting"` and immediately re-checks `onRosterChanged()`; anyone still
  queued as "racing" rolls straight into the next countdown with no re-join
  needed. Client reuses the leaderboard for a results view: sorted by
  `place`, ranked "#N name" labels, "(DNF)" tag for non-finishers, and the
  phase banner shows "Results: next race in Ns…". Verified with two scripted
  tests: (1) both racers finish -> places assigned in finish order (1, 2),
  results countdown ticks 8->5, then auto-continues straight into a new
  countdown since both stayed queued; (2) one racer finishes and the other
  goes silent -> after the race timeout (temporarily shortened to 3s for the
  test, then reverted to 60s) the finisher is place 1, the straggler is place
  2 with `finished: false` and partial progress preserved.
- 2026-07-21: Step 4 fixes from feedback:
  1. Stale wpm/progress after a race: `resetToWaiting()` now zeroes every
     player's `progress`/`wpm`/`finished`/`place` immediately (not just at the
     next `startRace()`), so the leaderboard reads 0 through the whole
     "waiting"/"countdown" gap between races instead of showing the last
     race's numbers until the new one actually starts.
  2. Laggy mistype feedback: the colored quote overlay was only repainted from
     `room.onStateChange`, i.e. after a full round-trip to the server. Correct
     keystrokes usually change server-side progress (visible fast); a mistype
     usually doesn't (the matching-prefix score can't move past an error), so
     there was often no state change to redraw from until an incidental
     update arrived. Client now repaints the overlay synchronously from local
     input the instant you type, in addition to sending the message:
     `sendProgress()` in client/index.html.
  3. Word-locked typing: added client-side word commit. `committed` holds
     everything already locked in (always a verified-correct prefix, ending
     after a space), the input box only ever holds the current word. Space is
     intercepted (`keydown`, `preventDefault`); it only commits (appends to
     `committed`, clears the box) when the box exactly matches the expected
     word, otherwise it's a no-op, so a wrong word blocks progress instead of
     silently committing, and once a word is locked you can't backspace back
     into it. The server protocol didn't need to change: the client still
     sends `committed + box` as one string to `typeProgress`, so RaceRoom's
     existing longest-matching-prefix scoring works unmodified.
     **Superseded 2026-07-25 (see the last entry):** blocking the space key
     turned out to be a bug. Space is now an ordinary character and the commit
     is driven by `absorbCorrectWords()` off the resulting text instead; the
     `committed`/box invariant and the wire protocol are unchanged.
  4. Added a subtle race-timeout clock: RaceRoom's existing 500ms ticker
     (renamed `tickRace`) now also writes `state.countdown` down from
     RACE_TIMEOUT_MS during `"racing"` (reusing the same field yet again,
     alongside its pre-race-countdown and results-countdown uses, mutually
     exclusive phases, no conflict). Client shows it as "m:ss" in the arena's
     top-right corner (`#raceTimer`, `position: absolute` on `.arena`),
     separate from the phase banner which still just reads "Race in
     progress". Verified server-side with a scripted test: `state.countdown`
     reads 60 right as a race starts, and every player's stats read back
     zeroed during the post-results "countdown" phase, well before the next
     race's `startRace()` runs.
- 2026-07-21: More feedback fixes: (1) the input's native `placeholder`
  attribute ("Start typing once the race begins…") was showing every time the
  box got cleared after a word, even mid-race; removed it entirely since the
  colored quote + cursor indicator above already convey what to type.
  (2) Removed em dashes site-wide (UI copy and code comments) per user
  preference; rewrote the affected sentences with commas/periods/colons
  instead. (3) Added a subtle selection highlight: the input box's own text
  selection (Ctrl+A, drag, shift+arrows) is now mirrored onto the
  corresponding characters of the race text above it via a new `.selected`
  span class, so the two stay visually in sync. Selection range is tracked
  with `typeInput.selectionStart`/`selectionEnd`, offset by `committed.length`
  since the box only ever holds the current word.
- 2026-07-21: Quote preview during the countdown. `startCountdown()` now
  picks `state.quote` immediately (instead of `startRace()` picking it when
  the countdown ends), so it's visible to everyone, spectators and queued
  racers alike, from the moment the countdown begins; `startRace()` just
  keeps the same quote. `typeProgress` still only takes effect during
  `"racing"` (unchanged guard), so previewing has no effect on scoring even
  if someone tried to type early. Client shows the plain (uncolored) quote
  during `"countdown"` for everyone, and displays the typing input box (but
  `disabled`) to queued racers during the countdown too, so it's visible but
  inert until the race actually starts; the box's own `disabled` attribute
  is what blocks all interaction, no extra JS guard needed. The
  clear-the-input-box moment moved from race start to countdown start, since
  that's now when the box first appears. Verified with a scripted test: the
  quote is already non-empty and identical for both a pure spectator and a
  queued racer partway through the countdown; typing during the countdown
  leaves progress at 0; the same quote string carries through once "racing"
  begins.
- 2026-07-21: Quote preview extended all the way back to "waiting". Moved
  quote-picking off `startCountdown()` and onto `onCreate()` (initial pick)
  and `resetToWaiting()` (a fresh pick every time the room settles back to
  waiting), so `state.quote` is populated even with zero racers queued, not
  just once someone queues and the countdown begins; `startCountdown()` no
  longer needs to pick one at all, it just keeps whatever's already there.
  Factored the random pick into a `pickQuote()` helper. Client merged the
  "waiting" and "countdown" quote-display branches (both just show the plain
  preview text now) and extended `showInputBox` to cover "waiting" too, so a
  queued racer sees the disabled input box from the moment they queue, not
  only once a countdown starts. The input-clear trigger changed from
  "entering countdown" to "the quote itself changed" (tracked via
  `lastQuote`), which is more robust now that the quote can already be
  showing well before any phase transition. Verified with a scripted test: a
  lone spectator with nobody queued already sees a non-empty quote; it stays
  identical while a single racer waits below MIN_RACERS; and it carries
  unchanged once a second racer joins and the countdown begins.
- 2026-07-21: Fixed a stale-input bug reported after playing several races
  back to back: with only 4 quotes in `QUOTES`, about 1 in 4 races landed on
  the exact same text as the previous one, and the client's "clear the input"
  logic was keyed on `state.quote` changing, i.e. the string value, so it
  silently failed to fire on those repeats. The leftover `committed` +
  `typeInput.value` from the finished race then carried straight into the new
  one, looking like the last word (and everything before it) was already
  typed. Added `RaceState.quoteId`, an integer bumped every time
  `assignNewQuote()` runs (room creation and `resetToWaiting()`), which is
  guaranteed unique per race regardless of text repeats; client now keys its
  input-clear on `quoteId` instead of `quote`. Verified with an event-driven
  scripted test (logging on every `onStateChange`, not fixed sleeps) across
  three consecutive races: quoteId went 5 -> 6 -> 7, strictly incrementing
  every time.
- 2026-07-21: Several client-only polish fixes to the results screen and the
  typing cursor:
  1. Removed the "Results are in..." filler sentence from the results
     screen (leaderboard + phase banner already say enough), then, per
     follow-up feedback, kept the just-raced quote itself visible in its
     place (plain text) until the next quote loads, rather than leaving the
     area blank.
  2. Hid the cursor indicator entirely for anyone not actually able to type
     right now (spectating, or viewing during "waiting"/"countdown") via a
     new `showCursor` param on `renderQuote`; previously `input=""` always
     put it on index 0, showing a caret at the very start of the text for
     every non-typing viewer.
  3. Kept a finished racer's fully-colored (green) text visible through the
     results screen too (extended the same "is this me, actively typing or
     just finished" branch to cover `phase === "finished"`, not just
     `"racing"`), instead of it reverting to plain.
  4. Fixed a real vanishing-cursor bug: normal CSS whitespace collapses a
     space to zero width when it lands at a wrapped line's end, which hid
     the box-shadow cursor there. First attempt skipped the cursor past
     spaces entirely, but that desynced it from the actual typing position
     (reported as a follow-up bug) since it also skipped spaces that weren't
     at a line boundary and would have rendered fine. Fixed properly instead
     via `white-space: pre-wrap` on `#quote`, which stops the browser from
     collapsing trailing spaces at all, so the cursor can stay at the exact
     real position (no skipping logic needed).
  5. Added a blinking-caret animation (`@keyframes caret-blink`, 1s
     step-end) matching a native input caret. It animates the box-shadow
     itself rather than the span's opacity, so the character underneath
     stays fully readable throughout the blink; since `renderQuote` rebuilds
     the cursor span fresh on every keystroke, the animation restarts at
     solid/visible each time you type, only blinking during pauses.
- 2026-07-21: Editable username. Persisted in `localStorage`
  (`typingRace.username`) so it survives reloads: first visit generates a
  random guest name and keeps reusing it, rather than regenerating on every
  reload as before. Click (or Enter/Space while focused, for keyboard
  accessibility) the name in the header's top-right corner to edit inline;
  Enter or clicking away saves (trimmed, capped at 20 chars, empty falls
  back silently to the unchanged existing name), Escape reverts without
  saving. Added a `setName` message handler to RaceRoom (mirrors the
  `onJoin` name sanitization: trim, cap at 20 chars, empty -> "guest") so a
  rename takes effect immediately, live, without needing to reconnect —
  consistent with the project's server-authoritative model even though a
  display name has no gameplay stakes. Verified with a scripted test:
  rename propagates to another connected client instantly; leading/trailing
  whitespace is trimmed; a blank name falls back to "guest"; an over-length
  name truncates to 20 characters.
- 2026-07-21: Reworked the username editor per feedback: clicking the name no
  longer edits inline in the header (that caused layout shift issues, fixed
  once but the UX itself wasn't right); it now opens a centered modal dialog
  with a dimmed backdrop instead. Header goes back to being plain, fixed-size
  text. Enter or the Save button commits, Escape/Cancel/clicking the backdrop
  discards. Also guarded the typing input's auto-focus (in `render()`) to
  skip while the modal is open, so it can't yank focus away from the dialog
  during a race.
- 2026-07-21: Added inactivity auto-spectate: a racer who sends no
  "typeProgress" at all for INACTIVITY_TIMEOUT_MS (10s), measured from race
  start or their last keystroke, is auto-moved to "watching" by RaceRoom's
  existing 500ms `tickRace()` ticker (added a `lastActivityBySession` map,
  updated on every `typeProgress`, cleared alongside `correctCharsBySession`
  at each race boundary). Same effect as clicking Spectate themselves: just a
  status change, no stat wipe. Reuses existing roster-change consequences
  (idling out to 0 racers resets to "waiting"; idling out the last unfinished
  holdout while everyone else already finished ends the race) rather than
  duplicating that logic. Verified with a scripted test: an idle racer flips
  to "watching" after ~10s while an active co-racer is unaffected and the
  race continues; once that racer also goes idle, the room resets to
  "waiting".
- 2026-07-21: Several rounds of cursor-blink polish (client-only), from
  feedback after the first attempt:
  1. The cursor blinked inconsistently (short/uneven cycles, occasional
     stray flash of visibility when it should've been off). Cause: the whole
     quote is rebuilt from scratch on every render, which fires on every
     server broadcast (not just keystrokes, e.g. the wpm tick every 500ms),
     so a fresh cursor `<span>` was created far more often than the blink's
     1s cycle, and a freshly-created element always restarts its CSS
     animation at 0%. Fixed by computing `animation-delay` from wall-clock
     time on every rebuild instead of leaving it to restart, so the blink
     phase is correct regardless of how often the element gets recreated.
  2. Per feedback, the cursor shouldn't blink while actively typing at all
     (like a native input caret) — only after a pause. Added
     `lastKeystrokeAt` (updated in `sendProgress()`) and
     `CURSOR_IDLE_BEFORE_BLINK_MS` (500ms); the `.blinking` class (and its
     animation) is only applied once idle that long, otherwise the cursor is
     just a plain solid `box-shadow`. Added a 150ms local repaint tick
     (independent of keystrokes/server broadcasts) so the solid->blinking
     switch happens promptly at the threshold rather than waiting on the
     next incidental state update.
  3. Follow-up bug: the delay before the *first* blink-off after stopping
     varied depending on what wall-clock moment you happened to stop typing
     at (a side effect of fix #1's absolute-time anchor), even though
     subsequent blinks were evenly spaced. Fixed by anchoring the delay to
     time-since-idle-started (`Date.now() - lastKeystrokeAt -
     CURSOR_IDLE_BEFORE_BLINK_MS`) instead of absolute wall-clock time —
     keeps the same rebuild-robustness as fix #1, but now the first "off"
     always lands exactly one cycle after the idle threshold, consistently.
  4. There's no API to read the real `<input>`'s native caret timing (it's
     OS/browser-controlled, not exposed to the page), so exact phase-sync
     between the two isn't possible. Set `caret-color: transparent` on
     `#typeInput` instead, so only the one custom cursor in the quote overlay
     is ever visible.
- 2026-07-21: AFK tag for idle-kicked racers, so their leaderboard row stays
  in place instead of vanishing and reshuffling everyone else's position.
  Added `Player.afk` (bool), set alongside the existing idle-kick in
  `tickRace()`, reset false at every race boundary (`startRace()`,
  `resetToWaiting()`). Client now builds a separate `leaderboardEntries` list
  for the live (non-results) leaderboard: everyone with `status === "racing"`
  plus anyone with `afk === true` (even though their status flipped to
  "watching") — the sidebar's Racing/Watching lists still reflect true
  current status unchanged. An AFK row shows "AFK" where wpm normally goes,
  its bar frozen and grayed out (`.racer-fill.afk`), and the whole row dimmed
  (`.racer-row.afk`), rather than disappearing. Results screen (phase
  "finished") deliberately still uses the plain `racing` list, not
  `leaderboardEntries`: an AFK dropout has no `place` assigned (RaceRoom only
  ranks players still `status === "racing"` when the race ends), so it
  wouldn't make sense to show them in final standings. Verified server-side
  with a scripted test: the idle racer's `status`/`afk` read
  `"watching"`/`true` while the active co-racer's read `"racing"`/`false`.
- 2026-07-21: Chat (first piece of Step 5). Added `ChatMessage` schema
  (`sessionId`, `name`, `text`, `sentAt`) and `RaceState.chat`, an
  `ArraySchema` capped at CHAT_HISTORY_LIMIT (50, oldest dropped first) by a
  new `"sendChat"` message handler; sanitized the same way as names (trim,
  cap at 200 chars, empty ignored). Always available regardless of `phase`,
  it's cosmetic, not part of the race. Being part of synced state (not a
  one-off broadcast) means a fresh joiner gets the recent backlog for free.
  Client: the sidebar's roster panel and a new chat panel now share one
  slot, toggled by a small icon button in the panel's top-right corner
  (`#viewToggleBtn`, absolutely positioned); the icon shown is whichever
  view clicking it switches *to* (chat bubble while looking at the roster,
  people icon while looking at chat), both simple hand-written SVGs (no
  icon library). Chat messages render from `state.chat` inside the existing
  `render()`, but skip rebuilding the DOM unless the message count actually
  changed (mirrors the leaderboard-row pattern) so unrelated state
  broadcasts (e.g. the wpm tick) don't thrash it or reset scroll position.
  Verified with a scripted test: a message sent by one client shows up in
  another's `state.chat` with the right `sessionId`/trimmed text; a
  blank-only message is silently ignored; an over-length message truncates
  to 200 chars; flooding past the 50-message cap correctly drops the
  oldest entries first (63 sent -> last 50 kept, verified exact contents).
- 2026-07-22: Chat/sidebar polish from feedback, several rounds. Fixed a real
  bug: the chat DOM-rebuild guard compared `state.chat.length` only, which
  stops changing at all once history hits the 50-message cap (each new
  message drops the oldest), so sent messages silently stopped rendering
  until a refresh; now keyed on length + the newest message's `sentAt`.
  Fixed scroll-to-bottom being a no-op on load: the chat panel starts
  `display:none` (roster shown first), so `scrollHeight` read 0 at that
  point; now re-applied whenever the chat view is switched to, not just on
  new messages. Sidebar now: chat is the default view (not the roster);
  zero padding throughout (button/panel flush, no gap between them); no
  border-radius (square corners); a custom thin flat scrollbar
  (`::-webkit-scrollbar` + `scrollbar-width`) that sits flush against the
  screen's right edge (panel's own right padding removed, content rows get
  their own `padding-right` instead so text still clears the scrollbar); the
  panel header (title + roster/chat toggle icons) now actually vertically
  centers together (`line-height` on the `h2` matched to the icon button's
  height) with a subtle divider line below it. The roster's separate
  "Racing"/"Watching" grouped lists were also merged into one flat
  "Players" list (same header treatment as "Chat"), since the distinction
  wasn't earning its keep visually; the arena's live leaderboard is
  unaffected, it still tracks racing/AFK status internally for its own
  progress-bar logic.
- 2026-07-22: Reconnection (second piece of Step 5). An abrupt disconnect
  (refresh, network blip, tab close) no longer removes the player
  immediately: `RaceRoom.onDrop` calls `allowReconnection` with a
  RECONNECTION_GRACE_SECONDS (20s) window; `onLeave` (the real cleanup -
  removes the Player, re-evaluates roster/phase) now only fires if that
  window elapses without the client coming back. A player who reconnects
  within the window keeps the exact same sessionId, so their Player entry
  (progress, status, chat "is this me" identity) is untouched - this also
  incidentally fixes chat messages losing their blue "me" highlight after a
  refresh, since that was keyed on sessionId staying stable. Deliberately
  orthogonal to the existing AFK idle-kick: a disconnected racer still gets
  AFK-tagged after INACTIVITY_TIMEOUT_MS (10s) same as before: reconnection
  is about not losing your seat/identity, not about pausing the race for
  you. Client: on load, a `reconnectionToken` from the room is persisted to
  `sessionStorage` (per-tab, not `localStorage` - so two tabs open with the
  same name never fight over one token) and `client.reconnect(token)` is
  tried first, falling back to a normal `joinOrCreate` if the token is
  missing, stale, or expired. Verified with a scripted test against the live
  server: forcibly closed a client's connection mid-session, confirmed the
  Player entry survived untouched, then reconnected via the saved token and
  confirmed the resumed session's `sessionId` matched the original exactly;
  a garbage/invalid token was confirmed to fail gracefully (the real client
  code falls back to joinOrCreate in that case).
- 2026-07-22: Reconnection fix from feedback: mid-race progress was visibly
  resetting to the start after a reconnect, even though the server's
  `player.progress` was (verified) untouched the whole time. Root cause was
  purely client-side: `committed`/`typeInput.value` (what's been typed so
  far) live only in page memory, so a refresh wipes them regardless of what
  the server remembers, and the existing "clear input on new quoteId" logic
  ran on every fresh page load (reconnect included), resetting `committed`
  to `""` unconditionally. Fixed by reconstructing `committed` from the
  server's authoritative `progress` fraction against `state.quote` (it maps
  back to an exact prefix, since the server only ever counts a matching
  prefix) instead of assuming 0 - a no-op for genuinely new races, where
  progress is already 0 by the time quoteId changes. Rounds down to the
  last completed word boundary first, since progress can reflect a partial
  word typed right when the connection dropped and `committed` must only
  ever hold whole words (the word-lock system's invariant); a finished
  racer reconnecting is special-cased to the full quote instead, since
  "finished" means the exact full text with no word-boundary ambiguity.
  Verified server-side with a scripted mid-race test that `progress`
  survives reconnection exactly (down to the float); the client-side resume
  logic was verified by reasoning through the exact word-boundary
  arithmetic (no browser automation available in this environment).
- 2026-07-23: Started match-making.md's matchmaking overhaul (see new
  Step 5 sub-checklist above), broken into independently-testable sub-steps
  per the working agreement rather than one large change. First sub-step
  (racer cap + fullest-room-first placement) implemented and verified;
  the rest are still to come.
  - `RaceState` gained `racerCount` (mirrors `countRacers()`, synced so
    clients can eventually show "3/5").
  - `RaceRoom`: `MAX_RACERS = 5` - `setStatus({racing:true})` is now
    silently rejected once a room already has 5 racers queued (same
    treatment as trying to join a room mid-race), while spectating stays
    uncapped. New `updateRacerCount()` helper pushes `racerCount` into both
    `state` and the room's matchmaking metadata (`setMetadata`) from every
    place the racer count can change (`onRosterChanged`, and the AFK
    idle-kick branch of `tickRace`).
  - `app.config.ts`: `race_room` is now registered with
    `.sortBy({"metadata.racerCount": -1})`, so `joinOrCreate` (used
    unchanged by the client) now places new visitors into whichever
    unlocked room instance already has the most racers, instead of always
    reusing one single shared instance - multiple concurrent room
    instances now arise naturally instead of being a single hardcoded one.
  - 5-second lock rule: `startCountdown()`'s ticker calls `this.lock()`
    once `state.countdown` drops to `LOCK_AT_COUNTDOWN_SECONDS` (5),
    pulling the room out of matchmaking placement (existing connections
    are unaffected) so a brand-new visitor can't land seconds before a
    race starts; `startRace()` unlocks again (a live race is a fine
    spectating destination), and `resetToWaiting()` unlocks defensively
    (covers the countdown being cancelled while locked).
  - Verified with a scripted multi-client test against the live server
    (temporary `@colyseus/sdk` dev install, not committed to
    package.json): two racers queuing land in the same room and a third
    fresh visitor is placed into that same (fullest) room rather than a
    new one; queuing 5 racers hits the cap and a 6th racer request is
    silently ignored (`racerCount` stays at 5, the 6th player's status
    stays `"watching"`); once the countdown ticks into its last 5 seconds
    (room now locked), a brand-new visitor is placed into a *different*,
    freshly-created room instead of the locked one.
  - Added a `#roomInfo` line to the client header ("Room `<id>` · X/5
    racing") purely so this behavior is visible/testable by eye in a
    browser, not just via scripted tests or server logs.
  - Fix from manual testing: `COUNTDOWN_SECONDS` was also 5, same as
    `LOCK_AT_COUNTDOWN_SECONDS`, so the room was locked for the *entire*
    countdown instead of just the last stretch of it. Bumped
    `COUNTDOWN_SECONDS` to 10, giving a real ~5 second open window before
    the lock kicks in.
- 2026-07-23: Solo instant-start (second matchmaking sub-step). A lone
  racer with literally nobody else in the room (`state.players.size === 1`,
  not just `countRacers() === 1`) now gets the normal countdown immediately
  instead of sitting in `"waiting"` for a second racer that may never show
  up; per user decision, still runs the full countdown rather than jumping
  straight to `"racing"`. `onRosterChanged()`'s start condition became
  `racerCount >= MIN_RACERS || soloEligible`. This meant the existing
  cancel-countdown condition (`racerCount < MIN_RACERS`) would immediately
  cancel a solo countdown the moment *anything* re-triggered
  `onRosterChanged()` while still alone, e.g. an unrelated spectator
  wandering into the room mid-countdown - so cancellation now uses a
  dynamic `cancelThreshold` (1 during a solo countdown, MIN_RACERS
  otherwise), tracked via a new ephemeral `isSoloCountdown` flag set in
  `startCountdown(solo)` and cleared in `resetToWaiting()` (the single
  reset point reached by both the normal post-results reset and
  `cancelCountdown()`). Verified with a scripted test against the live
  server: a lone racer queuing immediately entered `"countdown"` at
  `racerCount: 1` without waiting; a spectator joining the same room
  mid-countdown did not cancel it; the countdown ran to completion into
  `"racing"` as normal.
- 2026-07-23: Two bug fixes from manual testing of solo instant-start, plus
  a tuning request:
  1. `RESULTS_SECONDS` 8 -> 3 (the post-race "next race in Ns…" pause felt
     too long).
  2. A solo racer sharing the room with a spectator (not another racer)
     didn't start: the previous "solo" fix only kicked in when
     `state.players.size === 1`, i.e. truly nobody else present, so landing
     in a room with even one spectator (very likely once fullest-room-first
     placement is doing its job) fell back to waiting for a second *racer*
     that would never come.
  3. Related stall: after a countdown/race with 2+ racers, if one racer
     left, `onRosterChanged()` cancelled the whole countdown (old
     `racerCount < MIN_RACERS` rule) and reset to `"waiting"` - but nothing
     re-evaluated whether the *remaining* racer alone should immediately
     start a new countdown, so they sat stalled in "waiting" until some
     unrelated later event happened to call `onRosterChanged()` again.
     Root cause for both 2 and 3 was the same MIN_RACERS=2 threshold, so
     fixing it fixed both at once: deleted `MIN_RACERS` (and the
     now-unnecessary `isSoloCountdown` flag/dynamic cancel-threshold from
     the previous fix) entirely. The rule is now simply: a room starts its
     countdown the moment racerCount reaches 1 (regardless of spectator
     count), and only cancels/resets back to `"waiting"` if racerCount drops
     all the way to 0. Losing some but not all racers (2 queued, one
     leaves) now just continues uninterrupted with whoever's left, instead
     of cancelling and stranding the rest. Verified with a scripted test
     against the live server: a lone racer with a spectator present started
     the countdown immediately (`racerCount: 1`); with 2 racers queued, one
     leaving mid-countdown left the countdown running uninterrupted for the
     other (`phase` stayed `"countdown"`, timer kept ticking) instead of
     cancelling.
- 2026-07-23: Post-race room merging (fourth matchmaking sub-step, and the
  hard one). When the post-race results countdown hits 0, the room now
  tries `attemptMerge()` before falling back to its old `resetToWaiting()`
  behavior:
  - Colyseus can't transplant a live WebSocket from one Room instance to
    another, so a merge is really "tell every client which room to jump to,
    then disconnect them here." Added a `RaceRoom.instances` static
    registry (populated in `onCreate`/removed in `onDispose`) so a room can
    reach another live instance directly - this only works within a single
    process, which matches every other single-process assumption already
    in this codebase; a multi-process deployment would need this to go
    through `matchMaker`/presence queries instead.
  - `findMergeTarget()` picks, among every other room currently `"waiting"`
    with enough free racer slots for this room's racers, whichever already
    has the most racers (same fullest-first philosophy as new-visitor
    placement). `attemptMerge()` then calls the target's new
    `mergeChatFrom()` (copies the dying room's chat history over, capped at
    CHAT_HISTORY_LIMIT same as normal growth), sends every connected client
    a `"redirect"` message (target roomId + whether they were racing), and
    calls `this.disconnect()`, which disconnects everyone and lets
    Colyseus's normal autoDispose finish the room off.
  - `onJoin` gained a `resumeRacing` option (only meaningful for a redirect
    arrival): starts the incoming player as `"racing"` instead of the
    default `"watching"`, but only if the target room still actually has a
    free racer slot by the time they arrive (its roster can shift in the
    gap between the merge decision and this join, e.g. an unrelated new
    visitor queuing up in the meantime) - otherwise they land as a
    spectator instead of silently blowing past MAX_RACERS. Also now calls
    `onRosterChanged()` when a join starts as `"racing"`, since ordinary
    joins never used to (everyone always started `"watching"` before this).
  - Client (`client/index.html`): refactored the room-attachment logic
    (token persistence, `onStateChange`, `onLeave`) out of `connect()` into
    a reusable `attachRoom()`, since it's now needed in two places. Added a
    `room.onMessage("redirect", ...)` handler that calls
    `client.joinById(...)` on the target room and re-attaches to it, rather
    than letting the resulting disconnect show as "Disconnected" - a
    `redirecting` flag (set synchronously before the `await`, safe because
    WebSocket message delivery is ordered before the connection's own close
    event) tells the existing `onLeave` handler to stay quiet when the drop
    was actually a merge redirect.
  - Bug found and fixed during testing: `mergeChatFrom()` originally
    re-sorted the combined chat by `sentAt` after pushing the incoming
    messages in, so two interleaved histories would read chronologically -
    but calling `.sort()` on an `ArraySchema<ChatMessage>` (Schema-typed
    elements) corrupted the encoder's refId bookkeeping, producing a
    client-side "refId not found... please report this issue to the
    developers" decode warning (state itself still ended up correct, but
    not worth shipping a warning like that). Not worth chasing further for
    what's a cosmetic ordering nicety on a rare event, so merged messages
    are now just appended in arrival order instead (no re-sort).
  - Verified with a scripted end-to-end test against the live server: a
    solo racer (room X) raced alone, finished, and was redirected into a
    separate pre-existing room (Y, holding one spectator) exactly as
    `findMergeTarget()` should pick it; following that redirect landed in a
    room with both players present (X now `"racing"` again, Y's spectator
    still `"watching"`), which had already auto-started a fresh countdown
    off the merged roster; chat sent in both source rooms before the merge
    was present in the merged room's `state.chat` afterward, with no decode
    warnings after the sort fix.
- 2026-07-23: Merge-target gap found via manual testing: `findMergeTarget()`
  only considered rooms in phase `"waiting"`, so a room whose countdown had
  already started (even if not yet locked, i.e. still a perfectly valid
  destination for an ordinary new visitor per the existing 5-second lock
  rule) was never picked as a merge target - a room that just finished
  racing would sit alone even when another nearby room was mid-countdown
  with plenty of open time left. Fixed to match ordinary new-visitor
  placement eligibility exactly: any room that's `"waiting"` OR `"countdown"`
  and not `locked` is now eligible. This surfaces match-making.md's
  "Adjusting Timers" rule for the first time: landing racers into an
  already-ticking countdown can leave them very little time to get their
  bearings, so `onRosterChanged()` now bumps `state.countdown` up to a new
  `MERGE_TIMER_FLOOR_SECONDS` (8) whenever racerCount increases during
  `"countdown"` and the clock was already below that floor - covers both a
  merge redirect landing with `resumeRacing` and a spectator clicking "Join
  Next Race" mid-countdown, the two ways racerCount can grow while a
  countdown is already running. Only ever raises the timer, never lowers
  it. Verified with a scripted test: deliberately timed a second room's
  fresh countdown so it had ~7 seconds left (unlocked, but under the new
  floor) right as a solo racer's results screen ended; the solo racer was
  redirected into that room (not just idle "waiting" rooms), and its
  countdown read exactly 8 immediately after the merge landed.
- 2026-07-23: Two pieces of feedback after trying the merge behavior live:
  1. Descoped match-making.md's "kick idle spectators to global idle after
     a whole round untouched" - the user doesn't want spectating-without-
     acting to get anyone removed, full stop. Not implemented, and now
     explicitly crossed off the roadmap rather than left ambiguous (see
     roadmap above).
  2. Closing a tab left the player's row sitting in the roster for a few
     seconds instead of disappearing right away. This was
     RECONNECTION_GRACE_SECONDS (20s) working as designed for its actual
     purpose (a refresh/network blip shouldn't lose your seat), but a tab
     close is indistinguishable from a network blip at the raw transport
     level - the server has no way to tell them apart on its own. Fixed
     client-side instead: a new `pagehide` listener (chosen over
     `beforeunload`, which disables the back/forward cache and isn't
     reliable on mobile) calls `room.leave()` when the page is actually
     going away. That sends Colyseus's consented-leave message before the
     connection closes, which the server (see `onDrop`'s doc comment:
     "called when a client leaves the room without consent") treats as a
     real leave and skips the reconnection grace window entirely, going
     straight to `onLeave`'s real cleanup - refreshing still goes through
     the normal `onDrop` grace window as before, only a genuine close
     changed.
- 2026-07-23: Switch Lobby (Step 4). Per user request, generalized well
  beyond match-making.md's original "spectator hits a full room" framing:
  always available regardless of current phase or the player's own
  racing/spectating status, and always targets a room with at least one
  free racer slot (checked at selection time only - the target could fill
  up between selection and the client actually arriving, which is fine and
  matches how merge targets already work).
  - Server: new `"switchLobby"` message handler reuses the exact same
    `"redirect"` mechanism post-race merging already built
    (`findMergeTarget(this, 1)` - "1" because a single switching player
    only ever needs one free slot, unlike a merge which needs room for a
    whole group), just for one client instead of the whole room, and via
    `client.leave()` instead of `this.disconnect()` so the rest of the room
    is undisturbed. No phase gate on the source room at all, unlike
    `setStatus`'s racing transition - leaving mid-race to go elsewhere is
    the player's call.
  - Client: `room.onMessage("redirect", ...)` (in `attachRoom()`) now
    handles a null `roomId` too (only possible via switchLobby - a merge
    target is always found before a merge is even attempted) by calling
    `client.create(...)` for a guaranteed-fresh room instead of giving up
    when no existing room has a free slot.
  - UI: redesigned the sidebar panel's header into a shared 3-column grid
    (`.panel-header`: title / Switch Lobby button / roster↔chat toggle
    icon) instead of a separate `<h2>` per view with the icon absolutely
    positioned on top - the middle button now stays genuinely centered
    regardless of the title text's width ("Chat" vs "Players") or the
    icon's, and both the button and a shared `#panelTitle` (swapped between
    "Chat"/"Players" in `updateSidebarView()`) are visible/consistent
    across both views instead of being duplicated per view.
  - Verified with two scripted tests against the live server: (1) a racer
    alone in a room, with one candidate room full (5/5, correctly skipped)
    and another holding 2 racers (correctly chosen), was redirected to the
    room with free slots and arrived there still `"racing"`; (2) a pure
    spectator (never sent `setStatus`) switching lobby arrived in the new
    room still `"watching"` (`resumeRacing: false`).
  - Also discovered mid-session that both dev servers (game server + the
    static client server) had stopped running entirely (no node processes
    at all) - not caused by anything in this session's changes as far as
    could be told; just restarted both.
- 2026-07-23: Bug fix (found via manual testing): switching lobby while
  mid-race made the client flicker between "racing" and "spectating" every
  second in the new room until the old room's race finished. Root cause
  traced with a scripted repro logging `onStateChange` from both rooms
  side by side: `switchLobby`'s `client.leave()` used the default close
  code (a plain 1000), and Colyseus's own `_onLeave` picks `onLeave`
  (real, final cleanup) vs `onDrop` (this room's `onDrop` unconditionally
  calls `allowReconnection`) purely by close code - `CloseCode.CONSENTED`
  (4000) goes straight to `onLeave`; anything else goes through `onDrop`.
  So the switched-away-from room kept offering a reconnection window, and
  the client-side SDK's own *automatic* reconnection (a separate mechanism
  from this codebase's own reconnect-token logic; see
  `@colyseus/sdk`'s `Room.reconnection`, triggered on specific close
  codes) silently took it up on that a moment later, resurrecting the old
  room's connection and `onStateChange` listener right alongside the new
  room's - both firing independently caused the flicker, which stopped
  once the old race ended (nothing left to keep reconnecting to). Fixed by
  passing `CloseCode.CONSENTED` explicitly to `switchLobby`'s
  `client.leave()`, so that leave is unambiguously final, same as a
  player-initiated leave. (The merge path's `this.disconnect()` was
  already unaffected: it defaults to `CloseCode.CONSENTED` on its own.)
  Also added client-side defense in depth: `attachRoom()`'s `"redirect"`
  handler now calls `removeAllListeners()` on the just-abandoned room
  object right after successfully attaching to the new one, so even an
  unrelated stray old-room event in the future can't render against the
  wrong room. Verified by re-running the exact repro: the old room no
  longer auto-reconnects, and the new room's countdown/status now stay
  clean and uninterrupted the whole way through.
- 2026-07-23: Step 5 (Anchor Host UX polish), the last matchmaking
  sub-step. All three remaining pieces from match-making.md's "Pulling Off
  the 'Anchor Host' Illusion" section:
  1. **"X joined the lobby" chat framing.** `ChatMessage` gained a
     `system` boolean. New `RaceRoom.postSystemMessage()` (and a shared
     `pushChatMessage()` helper factored out of `sendChat`/`mergeChatFrom`
     to avoid duplicating the push+cap-at-CHAT_HISTORY_LIMIT logic) posts
     "`<name>` joined the lobby." from `onJoin` - for every join, with no
     distinction between a brand new visitor and someone arriving via a
     merge/Switch Lobby redirect, per "Always Frame Joins the Same Way".
     Client renders `system` messages without a name prefix, styled
     italic/muted (`.chat-msg-system`) instead of the normal
     name-plus-bubble treatment.
  2. **Quote-update toast.** New `#toast` pill in the arena. A
     `justSwitchedRooms` flag is set right when `attachRoom()`'s
     `"redirect"` handler lands in a new room, then consumed by the next
     `render()` that notices `state.quoteId` changed - shows "New
     challengers joined! Updating quote…" only for *that* transition, not
     for an ordinary same-room between-races quote change.
  3. **"+Ns added for new challengers!" banner.** The countdown-bump logic
     itself was already implemented (see the earlier merge-target Status
     log entry); this just makes it visible. `state.countdown` only ever
     ticks down by 1 during `"countdown"`, so the client tracks it
     (`lastCountdownDuringCountdown`, reset outside `"countdown"`) and any
     *increase* unambiguously means the server just bumped it - shown via
     the same `#toast`, computed as an actual delta rather than a hardcoded
     "+2s". Applies to everyone in the room, not just whoever triggered it.
  Chat continuity through a merge needed no new work - `mergeChatFrom()`
  already copied full history (now including the `system` flag) into the
  target room, and a fresh room join always syncs the complete existing
  state, backlog included.
  Verified server-side with a scripted test: a join posts a `system:true`
  "X joined the lobby." message; a normal `sendChat` message still posts
  correctly (`system:false`) right alongside it. The two toast triggers
  are client-only (DOM feedback), verified by code reading through the
  render() logic rather than browser automation (none available in this
  environment) - the countdown-bump *data* itself was already
  scripted-test-verified in the earlier merge-target Status log entry, so
  this only added the client-side surfacing of an already-correct number.
  Also discovered mid-session, again, that both dev servers had stopped
  running entirely (no node processes) - seems to keep happening in this
  environment independent of anything in this session's changes; restarted
  both again.
- 2026-07-23: Removed the quote-update toast entirely, per user feedback
  after trying it live. Two problems: (1) it always read "New challengers
  joined! Updating quote..." even for a self-initiated Switch Lobby, which
  is backwards - the switcher obviously knows *they're* the one who moved,
  not that others joined them; (2) more fundamentally, the quote already
  changes on every single race regardless of merging (a fresh one is
  picked every time a room returns to "waiting" - see `assignNewQuote()`),
  so a merge's quote change is completely indistinguishable from perfectly
  ordinary between-races cycling. There was never anything unusual here
  that needed calling out - the toast was manufacturing a discontinuity
  that doesn't actually exist from the player's perspective, working
  against the "seamless" goal rather than for it. Deleted the
  `justSwitchedRooms` tracking flag and its trigger in `render()`'s
  quoteId-change block entirely, rather than just fixing the wording for
  the switch-lobby case. The `#toast` element/mechanism itself stays - the
  countdown-bump banner (a real, otherwise-unexplained discontinuity: the
  timer visibly ticking back UP is not routine behavior the way a new
  quote is) is unaffected and still uses it.
- 2026-07-25: Cosmetic polish (user request): taller progress bars + per-racer
  emoji avatars. `.racer-track` grew from 6px to 14px (leaderboard row gap
  bumped 10px->16px to breathe). Added `Player.emoji`, assigned a random one
  from a fixed `EMOJIS` pool on join and changeable via a new `"setEmoji"`
  message (server validates against the pool, so it can never hold arbitrary
  text). The avatar rides the leading edge of each racer's fill (a
  `.racer-emoji` absolutely positioned in a new `.racer-track-wrap`, sitting
  a touch taller than the bar and inset by its half-width so it stays on the
  track at 0%/100%); the always-present name row between tracks plus the row
  gap keep one avatar's slight vertical overhang clear of the neighbouring
  track's, so stacked bars never collide. Header gained an emoji button
  (left of the username, carrying the `margin-left:auto` that used to be on
  the username box) that opens an 8-col grid popover to pick from the same
  pool. Client persists the choice - including a first server-assigned random
  one captured from synced state - in localStorage and sends it back as a
  join option, so an avatar stays stable across reloads. Server typechecks
  clean; couldn't screenshot (a dev server was already holding :2567, and no
  browser automation in this environment), but the Colyseus process loaded
  the new schema/room without error before the expected EADDRINUSE.
- 2026-07-25: EXPERIMENTAL (user trying it out, may be reverted): "show other
  racers' live carets on your own text" - each other racer gets a thin caret
  at their position in the quote with their emoji as a lollipop above it, so
  you can see the pack move through the text. Deliberately built as a pure,
  fully self-contained CLIENT-ONLY view: it reads the already-synced
  `Player.progress` (caret index ≈ progress × quote.length), so there is NO
  new server/schema state and nothing to desync. Rendered into its own
  overlay layer (`#ghostLayer`, a sibling of `#quote` inside a new
  `#quoteWrap`) so it never touches the quote's per-keystroke render; the
  overlay is recomputed on state change + resize from the char spans'
  geometry. Toggleable via a `#ghostToggle` header button (persisted in
  localStorage, default ON so it gets tried); the wider line-height that makes
  room for the lollipops only applies while it's on (`#quote[data-ghosts=1]`),
  so turning it off restores the exact original layout. Everything is tagged
  "EXPERIMENTAL" in the source (CSS block, markup, refs, JS block) for a clean
  one-shot revert if it doesn't feel good in practice. Client syntax-checks
  clean; not yet play-tested by feel (the whole point of shipping it behind a
  toggle). Follow-ups from live feel-testing: (a) tightened the ghost
  line-height 2.4 -> 2.0 and shrank the lollipop 16 -> 15px (the gaps felt too
  large); (b) reorganized the header - added a settings gear (top-right, next
  to the emoji picker) opening a small popover that now holds BOTH the username
  field (replacing the old centered #usernameModal, which was deleted) and the
  "show racers on text" toggle (now a slider switch instead of the old header
  pill). Username saves on Enter / on panel close via `setName` (no Save
  button); the name still shows in the status line. Emoji picker left where it
  was, per user request. Later: put the username back as a read-only header
  label (between the emoji and the gear) since the user still wanted it
  visible; clicking it opens Settings focused on the name field.
- 2026-07-25: Faster leave on tab close (user: the roster row lingered a few
  seconds after closing a tab). Root cause is unchanged and unavoidable: a tab
  close and a page refresh are indistinguishable at close time, so the server
  must wait a reconnect grace before declaring a close final, or every refresh
  flickers the player out/in. Improvement: `onDrop` now branches on the raw
  WebSocket close code. A clean close (1001 "going away"/1000 - what a browser
  sends on both close AND refresh) gets a short UNLOAD_GRACE_SECONDS (1.5, user
  choice); an abnormal close (1006 / ping-timeout terminate = a genuine network
  blip, no clean frame) keeps the longer RECONNECTION_GRACE_SECONDS (3). So a
  real close disappears in ~1.5s while network blips keep full seat resilience.
  Not truly instant - a refresh is a clean close too, so UNLOAD_GRACE can't drop
  below what a refresh needs to reconnect without bringing back the join/leave
  churn. Verified via a temporary close-code log that a real browser tab close
  hits the clean-close (fast) path, then removed the log; an unexpected code
  falls back to the 3s path harmlessly regardless.
- 2026-07-25: Switch-Lobby duplicate spawn, robust server-side backstop. The
  client `switching` flag + redirect reentrancy guard reduced it (3x -> at most
  a rare 1 duplicate) but couldn't fully close the race. Added a hard guarantee
  in onJoin: one browser tab (its persistent clientId) can never appear twice in
  a room - on join, any OTHER session in the room with the same clientId is
  kicked (CloseCode.CONSENTED). Only runs when a real clientId was sent (the
  sessionId fallback is unique, so no false-match across different tabs), and
  the kicked session's "left the lobby" is suppressed (dedupKicking Set) since
  the tab isn't leaving, just shedding a stale duplicate. Verified with real
  Chrome: two sessions forced to share a clientId land in one room -> the older
  is kicked instantly, roster shows one. Reconnects (same sessionId) don't
  re-trigger onJoin so they're unaffected; distinct clients never match. Later
  made the dedup delete the duplicate from synced state SYNCHRONOUSLY (not just
  the async connection close) so no transient duplicate lingers during a
  Switch-Lobby spam. Accepted the incognito/abrupt-close leave delay as a Render
  proxy limitation (it holds+answers the dead connection until its own ~12s
  timeout; the faster ping-timeout config IS applied, it just can't beat the
  proxy). Only an app-level heartbeat could, deemed not worth it for an edge
  case - real users on normal tabs leave in ~1.5s.
- 2026-07-25: Removed the temporary diagnostics now everything's confirmed live:
  the [config]/[leave-route]/[beacon] server logs and the client console build
  marker. The beacon endpoint, dedup, faster ping-timeout and grace tuning stay.
- 2026-07-25: KEY INSIGHT (user): the slow ~14s "left" happened when closing an
  INCOGNITO tab; a normal tab left fast. Corrected diagnosis (verified by
  driving real Chrome, puppeteer): a graceful close (normal tab, browser process
  survives) fires BOTH the WS close frame AND the pagehide beacon -> fast (~1.5s).
  An abrupt teardown (closing an incognito window kills the process) fires
  NEITHER - no clean close, and the beacon can't flush before the process dies -
  so the ONLY way the server notices is its ping/pong health check. So the
  earlier "Render drops WS close frames" theory was only half-right: normal tabs
  were always fine; only abrupt closes were slow, and behind Render's proxy
  (which holds the dead upstream socket) they wait out the full ping-timeout.
  Real fix: cut Colyseus's ping-timeout from the default (pingInterval 3s x
  pingMaxRetries 2 ≈ 9-12s) to 1s x 2 ≈ 3-4s via a custom WebSocketTransport in
  app.config.ts, and RECONNECTION_GRACE 3s -> 2s. So an abrupt/incognito close
  now clears in ~5-6s instead of ~14s; a graceful close stays ~1.5s (beacon/WS
  close). Can't do better for abrupt closes - no client-side signal fires at
  all, as the test confirmed. Safe: a healthy browser auto-pongs at the protocol
  level, so a live client must go ~2-3s fully silent to be dropped. The beacon
  is kept as the fast path for graceful closes.
- 2026-07-25: The pagehide beacon still showed ~14s live. Two follow-ups: (1)
  the beacon reached the server but `client.leave(1001)` starts a WS closing
  handshake that HANGS when the proxy's upstream socket is a dead-but-held
  connection (no close-ack ever comes), so the ~9-12s ping-timeout won the race
  anyway. Switched handleLeaveBeacon to `client.ref.terminate()` (destroys the
  socket immediately, synchronously fires 'close' -> onDrop), with a
  `beaconLeaving` Set so onDrop still gives the terminate's abnormal-1006 close
  the SHORT unload grace. Added temporary `[beacon]` server logs to confirm on
  Render whether the beacon arrives/matches. (2) Switch-Lobby double/triple
  spawn: rapid clicks fire several `switchLobby` sends before the client's
  `room` is reassigned, so the server replies with several "redirect" messages
  and each ran its own joinById() = multiple sessions in the target lobby.
  Fixed with a reentrancy guard (`if (redirecting) return;`) in the client's
  redirect handler so only the first redirect per room is honored, PLUS a
  `switching` flag on the button that swallows rapid repeat clicks so the
  duplicate `switchLobby` sends never go out in the first place (cleared in
  attachRoom on landing; 8s safety timeout).
- 2026-07-25: Drove the real Chrome (puppeteer-core against the existing
  install, no browser download) to verify these end-to-end on localhost, since
  the earlier fixes were shipped un-play-tested: (a) a tab close fires the
  beacon, the server receives it and the reconnection TOKEN MATCHES
  (`[beacon] OK ... -> terminate`), and the player is removed at ~1523ms (the
  1.5s unload grace) - confirming both the token-format matching and that
  terminate() removes promptly (it's server-local, so it'll fire on Render too
  where the WS close frame never arrives; the localhost proxy-less case can't
  reproduce the ~14s itself); (b) two players in separate rooms, one
  rapid-clicking Switch Lobby x3, lands exactly ONE session in the target
  roster. The `[beacon]` server logs are kept for one live Render confirmation,
  then to be removed.
- 2026-07-25: The close-code split above worked on a direct connection but NOT
  live on Render (user: ~14s to leave). Root cause: Render sits behind a
  WebSocket proxy that doesn't forward the browser's WS close frame, so the
  server never sees the clean 1001 - it only notices via its ping-timeout
  (default pingInterval 3s x pingMaxRetries 2 ≈ 9-12s) and THEN adds the grace
  ≈ ~14s. Fix (user chose it): a pagehide HTTP beacon. On pagehide the client
  `navigator.sendBeacon()`s POST /leave?roomId&sessionId&token (plain HTTP,
  which the proxy forwards promptly); `RaceRoom.handleLeaveBeacon` authenticates
  via the per-session reconnection token (a secret not in synced state, so
  nobody can beacon another player out - matched as any ":"-delimited segment to
  be robust to the "roomId:token" client format) and calls `client.leave(1001)`,
  routing through onDrop's SHORT (1.5s) grace. Crucially this is NOT the old
  reverted consented-leave-on-pagehide: it uses a grace, so a refresh (which
  fires pagehide too) still reconnects within the window and never churns. A
  real network blip fires no pagehide, so it keeps the ping-timeout + longer
  grace fallback. No regression risk: if the beacon never arrives (blocked/hard
  crash), behavior is exactly the previous ping-timeout path.
- 2026-07-25: Replaced the "Race in progress" phase banner with a large live
  WPM readout (`#wpmDisplay`, your own server-computed `wpm`), shown only while
  you're actually racing. Toggleable in Settings (`#wpmToggle`, "Large WPM
  display"), default ON. Client-only view over the already-synced `Player.wpm`
  - no server change. The banner is now hidden during "racing" (other phases
  keep theirs); with the toggle off, racing simply shows no banner.
- 2026-07-23: Found and fixed a real exploit in the countdown-bump feature
  (reported by the user from live testing): `onRosterChanged()` bumped the
  timer back up whenever racerCount increased during `"countdown"`, with
  no way to tell a genuine merge/Switch Lobby arrival apart from a player
  just spamming their own spectate-then-rejoin toggle - so repeatedly
  toggling could keep the timer perpetually bumped and stall a race
  forever. Fixed exactly as the user suggested: removed the bump
  mechanism entirely (deleted `MERGE_TIMER_FLOOR_SECONDS` and the
  `onRosterChanged()` branch that used it, along with the now-dead client-
  side `#toast`/`showToast` mechanism and countdown-bump-detection code
  that had nothing left to trigger it - the earlier quote-update toast had
  already been removed, so nothing used `#toast` anymore either), and
  added a new hard join-lock instead: `JOIN_LOCK_AT_COUNTDOWN_SECONDS` (3)
  rejects `setStatus({racing:true})` once the countdown drops to 3 or
  below, same silent-ignore treatment as the existing live-race and
  MAX_RACERS gates. Also applied the same cutoff to a merge/Switch Lobby
  redirect's `resumeRacing` arrival (`onJoin`'s `canResumeRacing`), so a
  racer can't land in a room's race past that same cutoff via that path
  either - relevant because `findMergeTarget`'s own 5-second lock check
  happens at *selection* time, and the target's countdown can keep ticking
  during the async gap before the client actually joins. Client:
  `joinBtn.disabled` now also greys out in the last 3 seconds (mirrors the
  live-race/results disable already there), so clicking it during the
  lockout isn't a silent no-op. Verified with two scripted tests against
  the live server: continuously spamming spectate/rejoin for a racer
  throughout an entire countdown no longer stalls it (countdown ticked
  cleanly down to 1 and the race started on schedule, where it previously
  would have stayed perpetually bumped); a join attempt sent once the
  countdown reached exactly 3 was correctly rejected (status stayed
  `"watching"`).
- 2026-07-23: Refined the previous fix per user feedback: the new
  `JOIN_LOCK_AT_COUNTDOWN_SECONDS` gate on `setStatus` was more
  restrictive than necessary - it blocked someone *already in the room*
  from queuing up in the final seconds, when the actual exploit (spamming
  spectate/rejoin to keep the timer bumped) was already fully closed by
  removing the bump mechanism itself. There's no "surprise" to protect an
  existing member from; they've been watching the same countdown the
  whole time. Reverted that gate entirely - `setStatus`'s "Join Next Race"
  is unrestricted again up until the race actually starts, exactly like
  before either fix.
  The real, still-needed protection is for *new arrivals* who haven't been
  watching: a first-time visitor, a merge target, or a Switch Lobby
  target. That was already unified under one mechanism before this
  session even started - the countdown lock rule from the very first
  matchmaking sub-step (`this.lock()` at low countdown, which
  `findMergeTarget()` already respected via `candidate.locked`, and which
  Colyseus's own `joinOrCreate` already respects automatically) - the user
  asked "how does merge eligibility work?" and the honest answer was "it
  already reuses the new-visitor lock, you don't need a separate concept."
  So rather than inventing a second, disconnected constant, just lowered
  the existing `LOCK_AT_COUNTDOWN_SECONDS` from 5 to 3 (the number the
  user proposed) and deleted `JOIN_LOCK_AT_COUNTDOWN_SECONDS` outright,
  repurposing `onJoin`'s arrival-time re-check (`canResumeRacing`, for the
  narrow async-gap race condition between a merge/switch target being
  *selected* and the client actually *arriving*) to read the same unified
  constant instead of its own copy. One number now governs, uniformly:
  pulling a room out of matchmaking, merge/Switch Lobby target
  eligibility, and the redirect arrival re-check - never whether someone
  already present can click "Join Next Race".
  Directly answered the user's question about merge eligibility while
  making this change: a room in `"racing"` is never a merge target
  (`findMergeTarget()` only considers `"waiting"`/unlocked-`"countdown"`),
  so two simultaneously-racing rooms can't merge into each other - one has
  to finish and return to `"waiting"`/`"countdown"` before it becomes
  eligible, possibly on a later cycle.
  Verified with a scripted test covering all three angles at once: an
  existing racer who bailed and rejoined right at countdown<=1 still
  landed back as `"racing"` (no longer blocked); the spam-toggle exploit
  from the previous fix remains closed (a full countdown of continuous
  spam still ended in `"racing"`, never stuck); and a fresh
  `joinOrCreate` visitor was still correctly routed to a *different* room
  than one whose countdown had reached the lock threshold.
- 2026-07-23: Two more bugs found via manual testing:
  1. **Repeated "X joined the lobby" on every refresh.** Root cause: the
     "instant leave on tab close" fix from earlier this session
     (`pagehide` -> `room.leave()`, a consented leave) also fires on an
     ordinary page refresh - `pagehide` can't tell the two apart, there's
     no such signal available to client JS. A consented leave skips the
     reconnection grace window entirely (see `_onLeave`'s close-code
     branching, covered earlier), so every refresh's saved reconnection
     token had nothing valid left to resume; `connect()`'s fallback to
     `joinOrCreate` then created a brand new session (and posted its own
     join message) every single time. Reverted the `pagehide` handler
     entirely - there is no client-side fix that gets both "instant on
     close" and "seamless on refresh" simultaneously, since the browser
     genuinely doesn't expose which one is happening. Compromise instead:
     `RECONNECTION_GRACE_SECONDS` 20 -> 3. Long enough that a normal
     refresh's reconnect handshake reliably lands inside the window, short
     enough that a real close doesn't leave a stale roster row for long.
  2. **A fresh joiner saw the room's entire chat history**, when the user
     wants a new visitor to only see messages sent from the moment they
     joined onward. This actually was the original, deliberate Step 5
     design (chat lives in synced state specifically so a joiner gets the
     backlog "for free"), which also happens to be exactly what
     match-making.md wants preserved through a merge/Switch Lobby
     redirect - so the fix couldn't just strip history out of synced state
     without breaking that. Colyseus always sends a newly-joining client
     the complete current state (no cheap way to give one client a
     server-side-filtered initial sync without diving into
     `@colyseus/schema`'s StateView machinery, overkill for this), so
     handled it client-side instead: a new `myJoinedAt` timestamp,
     persisted in `sessionStorage` (so it survives a refresh - a
     reconnect is still the same ongoing visit, not a new one - but a
     genuinely new tab starts with a fresh one, since sessionStorage
     doesn't carry over), and `renderChat()` now filters out any message
     timestamped before it. Merge/Switch Lobby arrivals are unaffected
     (their `myJoinedAt` was already set from whenever this tab first
     connected, well before any redirect), so they still see full
     continuity as intended.
  Verified fix 1 with a scripted test: closed a connection abruptly (same
  as what a real refresh does to the WebSocket) and reconnected with the
  saved token well within the new 3s window - resumed the exact same
  sessionId, and the chat log's message count was unchanged (no duplicate
  join message posted). Fix 2 is client-rendering-only and was verified by
  reasoning through the logic (no browser automation available in this
  environment).
- 2026-07-23: Found and fixed a chat-duplication bug via a very precise
  live user repro (three tabs, one of which used Switch Lobby before the
  other two triggered a merge into its new room). Root cause:
  `mergeChatFrom()` copied a dying room's ENTIRE chat history, including
  "X joined the lobby" system announcements - but those describe an
  arrival into THAT specific room, not the merged-into one. If a player
  had already left the dying room before it merged (e.g. via an earlier
  Switch Lobby, as in the repro), their own now-stale "joined" message
  from that old room would get copied in as a fresh array push, and
  anyone already sitting in the target room (who'd long since seen and
  dismissed that exact announcement) would see it resurface as if new -
  the `myJoinedAt` client-side filter from the previous fix couldn't catch
  this, since it only checks a message's original `sentAt`, not whether
  the viewing client has effectively already seen that content once
  before. Fixed by having `mergeChatFrom()` skip `system: true` messages
  entirely - only real chat text carries over in a merge now; every
  player actually arriving in the target room still gets their own
  correct, single "joined the lobby" from that room's own `onJoin`, no
  need to also replay a different room's arrival announcements.
  Verified with a scripted repro matching the user's exact scenario: three
  clients (two sharing a name, mirroring the user's own two-incognito-tab
  collision) in one room, one switches lobby away, the other two then
  race, finish, and merge into the switcher's new room - confirmed the
  merged room's final chat had exactly one join announcement per player
  per room actually arrived in (no stale duplicates) while the real "hey"
  message still carried over correctly.
- 2026-07-23: The previous fix turned out to be incomplete - user testing
  (screenshots of before/after a merge on the "moved" player's own tab)
  showed the chat log visibly reordering, the user's own messages losing
  their blue "me" highlight, and a fresh "G Fruit joined the lobby" about
  themselves appearing at the bottom. Root cause was more fundamental than
  the earlier fix addressed: `renderChat()` still redrew the entire log
  from whichever room happened to be attached, every time. A merge/Switch
  Lobby redirect attaches to a genuinely different room object with its
  own `state.chat` (different order, different composition - the target
  room's own prior history first, then the copied-over real messages), so
  of course the visible log looked different afterward; and since the
  redraw recomputed "is this me" by comparing each message's `sessionId`
  against the *current* room's `sessionId`, every message the player had
  sent under their *previous* room's sessionId stopped matching.
  Rebuilt chat rendering around a persistent, append-only client-side log
  (`myVisibleChat`) that survives redirects untouched and is never
  rebuilt from a room's full state - `renderChat()` only ever adds
  messages it hasn't incorporated before, computing "is this me" once at
  the moment each message is first incorporated (baked into the stored
  entry, immune to a later sessionId change) rather than recomputing it
  against whatever room is current.
  "Already incorporated" needed to become content-based (a composite
  `sessionId|sentAt|text` key, tracked in a `seenChatKeys` Set) instead of
  the previous fix's single `sentAt` cursor: a cursor doesn't work across
  a room switch, because two independently-running rooms' timestamps
  aren't comparable - the destination room's own genuinely-new-to-me
  history can easily have an *older* sentAt than messages already seen in
  the room just left, and a cursor would wrongly hide it (confirmed via a
  standalone logic simulation before touching production code - an
  earlier draft of this fix using a cursor reproduced the exact reported
  bug). The original "don't show a brand new visitor pre-existing
  history" cutoff (`chatGenesisAt`, formerly `myJoinedAt`) is kept, but
  now only for content that predates a tab's very first-ever connection -
  it marks such messages seen (so they never resurface via some future
  merge either) without displaying them, rather than gating every
  message.
  A second bug surfaced during the same investigation: even with correct
  dedup, a player's own redirect-triggered arrival posts a genuinely new,
  distinct "X joined the lobby" system message (a real, new `onJoin`) -
  no amount of deduplication can suppress that, since it isn't a repeat of
  anything. The real fix was realizing nobody should ever see an
  announcement about their *own* arrival, merge-triggered or not - from
  the mover's own perspective they never left. `ChatMessage.system`
  messages previously always posted with `sessionId: ""` (meaningless for
  a system message - nobody "sent" it); `postSystemMessage()` gained an
  `aboutSessionId` parameter repurposing that field as "who this concerns"
  instead, and the client now skips rendering (but still marks seen) any
  system message where that matches its own current sessionId. As a side
  effect, a player no longer sees their own very first "joined the lobby"
  either, not just merge-triggered repeats - judged to be a reasonable,
  more-consistent simplification (most chat apps don't show you your own
  join line either) rather than a regression worth special-casing around.
  Known accepted limitation, not fixed: a player who moves together with
  someone they were already grouped with (e.g. two racers merging
  together into a third room) still sees a redundant announcement for
  that person in the destination room, since there's no persistent
  cross-redirect identity to recognize "I already know this person from
  the room I just left" - only self-suppression is implemented. Fixing
  that fully would need each browser tab to carry a stable identity across
  a redirect (distinct from the Colyseus sessionId, which changes every
  join), a bigger change not undertaken here.
  Verified with two layers: a standalone pure-JS simulation of the exact
  client algorithm against synthetic data matching the user's reported
  scenario (both before and after this fix, showing the earlier
  cursor-based draft reproducing the bug and the final content-key +
  self-suppression version fixing it), then the same tracking logic
  re-run against a real server end-to-end (create two rooms, chat in one,
  merge them) - confirmed zero self-announcements, "me" styling preserved
  across the redirect, and no duplicate real messages.
- 2026-07-23: Generalized self-suppression into "known teammate"
  suppression, and added "X left the lobby" - both per explicit user
  request, with one precise constraint: "already known" means "was
  previously in your lobby right before the merge", not "have I ever met
  this person at any point" - someone who left and is later encountered
  again via a different merge should be re-announced.
  - `Player` gained a persistent `clientId` (client-generated, sent on
    every join including a redirect - unlike Colyseus's own sessionId,
    which changes every single join). `ChatMessage.sessionId`'s system-
    message "about" repurposing from the previous fix was replaced with a
    dedicated `aboutClientId` field (clearer than overloading one field
    with two different meanings depending on `system`), plus a new `left`
    boolean distinguishing a "joined" announcement from a "left" one.
  - Server: `postSystemMessage()` now takes `(text, aboutClientId, left)`
    explicitly. `onLeave` posts "X left the lobby" - but only when the
    room isn't in the middle of a merge's mass teardown (`isMerging`, a
    new flag set right before `attemptMerge()`'s `this.disconnect()`):
    every remaining client leaves simultaneously there as part of the SAME
    event, and per the "Anchor Host" illusion a merge should never read as
    anyone "leaving" - not gated by close code, since a Switch Lobby
    departure ALSO uses `CloseCode.CONSENTED` (same as a merge's mass
    disconnect) but explicitly SHOULD post "left the lobby" per this
    request, so the two can't be told apart that way.
  - Client: replaced the previous fix's simple "is this about me" check
    with `myKnownClientIds`, a Set representing "who's currently in my
    lobby" - seeded once from the very first room's roster (silently, no
    announcement, covers pre-existing occupants whose original join
    predates `chatGenesisAt` and would never otherwise be seen), then
    only ever updated by observed events from then on: a displayed
    "joined" adds its clientId, a "left" removes it. Deliberately NOT
    re-seeded from a room's roster on a redirect - that would silently
    absorb the DESTINATION room's own pre-existing occupants too, hiding
    exactly the announcements (like a fresh merge target's own occupants)
    that should show. Carried over untouched across a redirect instead, so
    a merge/Switch Lobby lands with "whoever I already knew right before
    this" intact, and a "joined" announcement for anyone already in that
    set (self included, seeded at declaration) is suppressed; anyone not
    in it is shown and added. A displayed "left" is always shown
    (regardless of prior familiarity) and removes that clientId, so a
    later re-encounter after they've been elsewhere is correctly treated
    as new again.
  - Verified end-to-end against the live server with a scripted test
    mirroring the exact client algorithm: (1) two racers already grouped
    together merge into a third player's room - the third player's join
    shows, the two teammates' don't; (2) one of those teammates later
    switches away - "X left the lobby" appears and they're dropped from
    the known set; (3) that same player rejoins afterward - correctly
    re-announced as joining this time, since they'd left in between.
- 2026-07-24: Fixed the other half of the illusion, reported by the user
  from live testing: when room B folds into room A, A's existing occupants
  correctly saw "B's player joined" (the server posts that on the arrival),
  but the player coming FROM B saw NO join announcements for A's two
  existing occupants - so the merge felt one-sided (as if they'd been
  teleported into a stranger's room rather than others joining theirs). Root
  cause: A's occupants predate the arrival, so there's no "joined" message
  about them in A's chat to render; the arriving client's `myKnownClientIds`
  is carried over from room B (correct - it must NOT be re-seeded from A's
  roster, or genuinely-new-to-me occupants would be silently absorbed), so
  it simply had no signal that A's occupants existed. Fix: a new
  `announceRosterOnArrival` flag, set right before a redirect attaches to
  the destination and consumed on that room's first `renderChat`, that
  synthesizes a client-side "X joined the lobby" line for each destination
  occupant not already in `myKnownClientIds` (adding them to it) - the exact
  mirror of the silent first-connect roster bootstrap, but announced instead
  of absorbed. Runs BEFORE the `state.chat` loop, so any of the room's own
  post-genesis "joined" messages about those same people are then correctly
  skipped rather than double-posted. Only fires on a Switch Lobby/merge
  redirect, never on a fresh connect or refresh (those go through the silent
  bootstrap), so a brand-new visitor still doesn't get spammed with a
  "joined" line for everyone already sitting in the room. Purely client
  rendering (the server behavior it relies on - only the arriver gets a new
  "joined" message, existing occupants get none - was already established
  and unchanged); handed back for a browser re-test of the exact reported
  three-tab scenario.
- 2026-07-24: The previous entry fixed only the arriving (moving) side; user
  testing surfaced the real, more specific bug via a precise repro: X, Y, Z
  all start together in room A; Z Switch-Lobbies to room B; then X and Y race
  in A and merge into B. After the merge, Z did NOT see "X joined"/"Y joined".
  Root cause: `myKnownClientIds` ("who's in my lobby") was carried over
  UNTOUCHED across every redirect - correct for a merge (your whole room
  moves with you, so you keep knowing your teammates and don't re-announce
  them), but WRONG for a solo Switch Lobby: Z left X and Y BEHIND in room A,
  yet kept them in its known set, so when they later merged into room B their
  server-posted joins were suppressed as "already known". Fix: distinguish the
  two redirect kinds. The server's `switchLobby` handler now tags its redirect
  `soloSwitch: true` (a whole-room `attemptMerge` redirect does not); the
  client, on a `soloSwitch` redirect, resets `myKnownClientIds` to just itself
  (everyone left behind is forgotten - they're no longer in my lobby), while a
  merge redirect still carries the set over intact. Threaded through the
  payload rather than inferred client-side from "did I click Switch Lobby"
  because the server unambiguously knows which redirect it's sending, with no
  click-vs-redirect race. Verified end-to-end against a clean server with a
  scripted replica of the full client algorithm running the exact X/Y/Z
  scenario: after the merge X and Y each see "Zoe joined", Z sees both "Xavier
  joined" and "Yara joined", nobody sees their own join, and teammates who
  moved together aren't re-announced to each other (X's one "Yara joined" is
  the original room-A arrival, not a merge duplicate). The illusion is
  inherently one-directional as the user framed it (X/Y merge INTO Z's room B)
  and now reads correctly from both sides: the movers see the one new face,
  the stayer sees the arrivals. (Restarted the dev server first - leftover
  rooms from still-open browser tabs kept getting chosen as merge targets,
  making earlier repro attempts land somewhere other than the intended room.)
- 2026-07-24: Two more issues from user testing.
  1. **Race hung until the timeout when a racer left mid-race.** If one racer
     finished while another was still typing, the race correctly kept going;
     but if that other racer then left (Switch Lobby / disconnect) or bailed
     to spectate, the finisher(s) sat stuck on "Race in progress" for up to the
     full RACE_TIMEOUT_MS (60s). `endRace()` only ever fired from the last
     finisher's own `typeProgress` (which had already passed, while the
     now-departed racer was still going) or the timeout - and `onRosterChanged`
     (which runs on every leave/bail) only checked "did racers hit ZERO?", not
     "are all the REMAINING racers already finished?". Added that second check
     to `onRosterChanged`'s "racing" branch (after the ===0 case, so racerCount
     is >0): if `allRacersFinished()`, end now. Mirrors the identical
     all-finished check `tickRace()` already does after AFK removals. Verified
     with a scripted test: X finishes, Y (still racing) Switch-Lobbies away,
     and the room flipped to "finished" ~100ms later instead of ~60s.
  2. **Chat now clears on a solo Switch Lobby, but still persists through a
     merge.** A solo switch drops you into a genuinely different group, so
     carrying the old lobby's chat across made no sense (a merge is the
     opposite - same group moving together - and rightly keeps it). Reused the
     same `soloSwitch` payload flag from the previous entry: the client's
     "redirect" handler, on a solo switch only, wipes `myVisibleChat`,
     `seenChatKeys`, and resets `chatGenesisAt` to now - i.e. treats arrival at
     the destination exactly like a fresh first connection (no old messages, and
     the destination's own pre-arrival backlog is skipped too), while the
     destination's current occupants still surface as fresh "X joined the lobby"
     lines via `announceRosterOnArrival`. A merge redirect (no `soloSwitch`)
     skips all of this, so its history carries over intact as before. Verified
     with a scripted replica: two players chat in room A, one Switch-Lobbies
     away, and their visible log is empty in the new room while the other's is
     untouched.
- 2026-07-24: Corrected part of the previous entry per user feedback: a solo
  Switch Lobby must NOT announce the destination's existing occupants as
  "X joined the lobby" either. That announcement is the Anchor Host illusion -
  "people are joining YOUR lobby" - which only makes sense for a MERGE, where
  the server relocates you unprompted and the goal is to hide that you moved.
  A Switch Lobby is a deliberate choice: the player knows they're landing
  somewhere new, so "X joined the lobby" reads backwards (X was already there;
  the switcher is the one who arrived). Fix: `announceRosterOnArrival` is now
  set ONLY on a merge redirect (the `else` branch), never on a solo switch.
  The solo-switch branch instead resets `rosterBootstrapped = false`, which
  re-runs the exact same SILENT roster bootstrap a brand-new visitor uses -
  the destination's occupants are absorbed into `myKnownClientIds` as
  "already here", with no chat line. Net effect: a solo switch is now
  indistinguishable from a fresh first connection (empty chat, silent roster
  absorb, only genuinely-new activity from arrival onward shows), while a
  merge still announces + keeps history. The X/Y/Z re-announcement fix from
  two entries ago is unaffected: forgetting the departed room's roster (known
  set reset to just me) is what makes a former co-racer merging in LATER still
  read as new; that's about the known set, not about announcing the switch
  destination. Verified with a two-part scripted replica: (1) Z solo-switches
  into a room where X is already sitting (with backlog) - Z's visible chat
  ends up completely empty, no "X joined", no old messages; (2) regression -
  a merge into a populated room still shows "Pat joined the lobby". Both pass.
- 2026-07-25: Deployment prep (free hosting decision made: Render's free web
  service tier - always WebSocket-capable, one instance, which matches this
  codebase's existing single-process assumption around `RaceRoom.instances`/
  room merging; sleeps after 15 min idle, acceptable since an idle server has
  no live race to lose anyway). Collapsed the app to a single deployable
  process/URL rather than a separate static host for the client:
  - `app.config.ts`: `defineServer`'s `express` callback now mounts
    `express.static(client/)`, so the same Colyseus server serves
    `index.html` at its root alongside the WebSocket endpoint.
  - `client/index.html`: `ENDPOINT` changed from a hardcoded
    `http://localhost:2567` to `window.location.origin`, so the client works
    unmodified both locally (dev server serves itself) and once deployed (no
    per-environment URL editing, no CORS/mixed-content setup since page and
    WebSocket share an origin).
  - Verified locally: `npm start`'s server now returns the client HTML at
    `/` (curl), and the served page reflects the same-origin `ENDPOINT`.
  - Initialized the git repo (none existed before) with a `.gitignore`
    (`node_modules/`, `.env*`) and a first commit, since Render deploys from
    a Git remote. Pushing to GitHub and creating the Render service are
    manual steps (external accounts) still to do.
- 2026-07-25: Quote pool expanded from 4 to 200 (`QUOTES`), all 50-98
  characters. Web tools couldn't actually reach reddit.com (both search and
  fetch refused the domain outright), so instead of browsing AskReddit
  directly, general web search surfaced the common *themes* real AskReddit
  threads cover (life advice, "fact that sounds fake but isn't", trivia,
  relationship/work takes, funny observations) and all 200 quotes were
  written fresh in that spirit, not copied or paraphrased from any specific
  comment, so there's nothing to attribute. Moved `QUOTES` out of
  `RaceRoom.ts` into its own `src/rooms/quotes.ts` (200 strings was too much
  to scroll past to reach the actual room logic); `RaceRoom.ts` now imports
  it. `pickQuote()`'s random-selection logic is unchanged, only the data
  source. Verified: a script confirmed exactly 200 entries, all within
  50-300 characters, no duplicates; `tsc --noEmit` passed after the move;
  the running dev server (tsx watch) hot-reloaded cleanly and kept serving.
- 2026-07-25: Quote pool rewritten again per feedback: the first 200 all read
  too similar (uniform advice-column voice, lengths clustered narrowly at
  59-98 characters), the opposite of what makes rewritten-from-social-media
  quotes actually interesting. Tried reaching X/Twitter and Threads directly
  first (per a follow-up question about other source platforms); X's web/API
  access returned 402 Payment Required and Threads renders an empty
  JS-only shell without login, both dead ends same as Reddit. What did work:
  general web search surfaced third-party compilation articles (e.g.
  pleated-jeans.com) of real tweets/posts, and one specific article rendered
  as actual prose text (fetchable normally), while most others embed each
  post as a screenshot image instead. For the image-only pages, downloaded
  the screenshots directly (curl) and read them with the Read tool's own
  image support to OCR them manually, since no other tool here does that.
  Gathered roughly 90 real, wildly varied posts this way (one-liners,
  dialogue-style jokes, rambling stories, deadpan trivia, wholesome
  anecdotes) across five source pages, skipped anything crude/dark/topical,
  then rewrote all 200 quotes: about 55 adapted from that real material
  (names/handles stripped, wording changed, nothing verbatim), the rest
  newly written to match that same variety rather than one voice. Verified:
  the same script confirms 200 entries, no duplicates, all in range, but now
  spread 58-185 characters (vs. the old 59-98 cluster) with real structural
  variety (short deadpan lines, dialogue exchanges, long run-on rants,
  trivia, hot takes); `tsc --noEmit` and the running dev server both stayed
  clean after the swap.
- 2026-07-25: Quote pool rewritten a third time per feedback: the tweet-meme
  tone itself was the problem, not just repetitiveness, the user explicitly
  wanted a mature/reflective/idea-driven voice instead, and asked whether any
  forum besides Reddit could supply that. Checked Hacker News and
  MetaFilter: MetaFilter's AskMeFi returned 403, but Hacker News is fully
  reachable, both its regular pages and, more reliably, its public Algolia
  search API (`hn.algolia.com/api/v1/search`) which returns comment text as
  structured JSON, no OCR needed, and sidesteps the rate limiting that direct
  `news.ycombinator.com` page fetches kept hitting under parallel requests
  (429s; sequential retries with a short pause didn't clear it, the API
  host wasn't affected at all). Ran ~10 topic searches (career mistakes,
  burnout, aging, startup failures, imposter syndrome, best decisions,
  counterintuitive lessons, reading/intellectual growth, parenting, salary
  negotiation, mentorship, moving abroad) and gathered real, substantive
  comment text across all of them. Rewrote all 200 quotes in that register:
  most adapted from real HN comments (usernames stripped, wording changed,
  nothing verbatim), the rest newly written to match the same reflective,
  experience-driven tone, explicitly avoiding meme/social-media humor this
  time. Verified: 200 entries, no duplicates, all in range, spread 62-203
  characters; `tsc --noEmit` and the running dev server both stayed clean.
- 2026-07-25: Quote pool extended (not replaced) with ~190 lighter quotes per
  feedback: the HN-sourced batch skewed heavily toward career/burnout/aging
  reflection, and a typing site needs room for people who just want to chill
  too. Added, in order: (1) ~156 quotes across funny/absurd work stories,
  wholesome kindness anecdotes, joyful travel/meal memories, shocking-but-fun
  trivia and coincidences, and funny kid quotes, sourced the same way as the
  previous entry (HN Algolia searches on lighter topics: funny bugs, TIL
  facts, stranger kindness, best trips/meals, kid quotes), plus originals
  matching that same warmer tone; (2) ~34 more spanning topics HN doesn't
  really have, per a follow-up question about other forums: personal
  finance/FIRE community themes (Bogleheads), UK parenting-forum themes
  (Mumsnet), gardening, and cooking. Direct fetches mostly failed here
  (403s from Bogleheads, early-retirement.org, Quora, Food52; empty
  listing-only pages from Chowhound and Straight Dope's board index; Mumsnet
  did partially work but most of what surfaced was too crude for the site),
  so this last batch leans on real themes and the handful of real lines
  (e.g. a nativity play story) that surfaced through general web search
  rather than a direct page fetch, same caveat as the very first Reddit
  attempt before HN's API was found. Pool is now 390 total, roughly a 200
  heavier / 190 lighter split. Verified: no duplicates, all 50-300 chars
  (62-203 actual spread), `tsc --noEmit` and the running dev server both
  stayed clean.
- 2026-07-25: Quote pool extended again (still not replaced) with ~120 more
  quotes from a different category of source entirely, per a follow-up
  request: news sites, educational/science sites, and idea-driven blogs,
  rather than forum posts. Checked a spread of sources: BBC, Smithsonian,
  Atlas Obscura, Big Think, and Aeon all blocked (403s, or 429 on Aeon), but
  NASA, MIT News, Quanta Magazine, The Conversation, History.com, and the
  Farnam Street blog were all reachable with real substance. Farnam Street's
  mental-models reference page in particular was unusually productive, a
  70-entry catalog of thinking tools (first principles, inversion, Occam's
  razor, feedback loops, emergence, and so on) that translated well into
  standalone one or two sentence explanations. Added five sections: (1) ~39
  mental models/thinking tools rewritten as explanatory quotes, (2) ~35
  science/space/math items from NASA, Quanta, and MIT News, (3) ~25 history
  facts inspired by History.com headlines (Berlin Wall, Carthage's war
  elephants, the Sea Peoples, Jell-O salad's brief prestige, standardized
  time zones, etc.), (4) ~10 literary/philosophical ideas (waiting versus
  living, aging into patience, Chesterton's fence, writing craft advice)
  restated generically without attribution, since the source site (The
  Marginalian) was quoting specific named authors' actual words rather than
  paraphrasing, so those specific quotes weren't reused, only the underlying
  idea, in original wording. Skipped two politically contentious Conversation
  headlines (an abortion-pill ad ban, FEMA funding legality) as out of scope
  for quote content. Pool is now 501 total. Verified: no duplicates, all
  50-300 chars (62-203 actual spread; one false-positive "13 chars" flagged
  by the length-checker script turned out to be a quoted phrase inside a
  comment, not an actual array entry, fixed by rewording the comment);
  `tsc --noEmit` and the running dev server both stayed clean.

- 2026-07-25: Typing-input fixes, both from user testing. (1) Bug: space was a
  dead key on a word you'd mistyped - the old `keydown` handler always called
  `preventDefault()` and only committed when the box exactly matched the
  expected word, so a typo left you unable to type a space at all. Space is now
  an ordinary character; the whole `keydown` handler is gone, replaced by
  `absorbCorrectWords()`, which runs from `sendProgress()` after every keystroke
  and moves any correct, space-terminated word at the front of the box into
  `committed`. That's the same word-lock rule as before (a word locks in when
  typed right and followed by a space), just applied to the resulting text
  instead of to the space keypress, so it also catches the case the old code
  couldn't: typing straight past a mistake and repairing it later still locks
  those words in, rather than leaving the rest of the race to pile up in the
  one-line input. Absorption defers while the caret is behind the word being
  locked, so an in-place repair isn't cut short by its own text vanishing.
  (2) New: a mistake can no longer be typed indefinitely past. `ERROR_TAIL_CAP`
  (15) limits how many characters may follow an uncorrected error (the mistyped
  character counts as the first); at the cap the input refuses insertions via a
  `beforeinput` handler - so a blocked keystroke never lands and the caret never
  jumps - and `#errorNotice` ("Fix errors to continue", red, right-aligned
  inside the box) appears, blinking three times before going static. Deletions
  of every kind pass through untouched and drop the count back under the cap,
  which is what clears the notice. `enforceErrorCap()` re-checks after each
  input event and trims anything that slipped past, covering input types whose
  payload `beforeinput` can't inspect (paste, drop, IME). All client-side only:
  the server still scores the raw input it's sent and is unaffected (it already
  clamps to `quote.length` and counts the matching prefix). The input is now
  wrapped in `#inputWrap`, which carries the show/hide so the notice follows it.
  Also flipped the "Show racers on text" (live ghost carets) default from on to
  off per user request; anyone who already set it keeps their choice.

- 2026-07-25: Followed up on the error-cap work above with the two dead ends it
  left at the END of the quote, both found in user testing. (1) Reaching the
  last character with a mistake still outstanding is a state with no visible
  exit: the race can't complete (the server scores a matching prefix, so an
  earlier typo means `correctChars < quoteLength` forever), there are no
  characters left to type, and `renderQuote` drew no caret there at all - the
  cursor simply vanished, which read as the page breaking. Two fixes: the
  render now emits one extra span past the last character purely as a caret
  slot (it holds a space, because the cursor is a `box-shadow` offset -2px
  behind the span's own box, so a zero-width element would paint nothing), and
  `trackEndStuck()` arms a timer when you first arrive at the end with an error
  outstanding, showing the existing #errorNotice after END_STUCK_NOTICE_MS
  (5s). The clock runs from arrival, deliberately not reset per keystroke, so
  hammering keys past the end can't hold the notice off - "went quiet" and
  "kept typing wrong" are the same dead end and get the same prompt. Hitting
  either cap still shows it immediately, so the timer only matters when you're
  under the caps. (2) Characters typed past the end of the quote rendered as
  nothing whatsoever (the loop stopped at `quote.length`), so overrunning was
  invisible. The loop now runs to `max(quote.length, input.length)` and draws
  the typed characters out there as `.bad` (red + underlined) - in-quote typos
  still show the QUOTE character reddened so the text stays readable, but past
  the end there is no quote character to show, so it shows what was actually
  typed. Overrun gets its own `OVERFLOW_CAP` (5), much tighter than
  ERROR_TAIL_CAP: whichever binds first stops the input, since a typo 2
  characters from the end would otherwise have allowed 13 characters of
  runaway overrun on the tail cap's budget. Note that overrun can only ever
  happen alongside an earlier mistake - type it all correctly and you'd have
  finished - so no server change was needed and no false finish is possible
  (`countMatchingChars` clamps to `quote.length` and counts the prefix).
  Verified by lifting the real functions out of index.html and driving them
  against a mock input + a fake clock: 41 scenarios covering both caps, the
  5s timer under both "idle" and "still typing", repair-and-complete, and the
  render output for mid-quote/at-end/overrun.

- 2026-07-25: Sound cues, per user request. Synthesized with WebAudio
  oscillators rather than audio files - four short blips don't justify assets,
  a fetch, or a loading state, and it keeps the client a single self-contained
  HTML file. Arrivals are a rising pair (C5->G5), departures the same pair
  falling, so direction alone tells them apart; the countdown is three flat low
  ticks (A4) at 3/2/1 and a higher, longer one (A5) on "go". Notes are shaped
  with a ramped gain envelope, since starting/stopping a bare oscillator cuts
  the waveform mid-cycle and clicks audibly. Wiring: join/leave hang off the
  existing announcement branches in `renderChat()` rather than off any new
  roster diffing, so they inherit every suppression rule already worked out
  there for free - silent for the roster absorbed on first connect, for
  pre-existing history before `chatGenesisAt`, and for your own arrival - and
  fire at most once per kind per patch, since a merge can land several
  arrivals at once. Countdown cues are edge-triggered in `render()` off the
  last second seen (render runs per state patch, not per second); "go" hangs
  off the phase change into "racing", because the server calls startRace() in
  the same tick it decrements to 0 and clients never observe `countdown === 0`.
  A null `lastPhase` (first patch after connecting) is excluded so landing in a
  race already underway doesn't sound like a start. Countdown cues are gated on
  `iAmRacing`: "go" means "start typing", which is meaningless to a spectator.
  Two things the autoplay policy forces: the AudioContext is created lazily on
  the first gesture (not at load) and resumed from a document-level
  pointerdown/keydown, and blip() DROPS notes whenever the context isn't
  running rather than scheduling them - a suspended context's clock is frozen,
  so anything scheduled against it stacks at one timestamp and would fire all
  at once on resume (a page left untouched while people came and went would
  greet its first click with every missed blip simultaneously; a backgrounded
  tab suspends the same way). Added a "Sound cues" Settings toggle alongside
  the existing two, on by default, persisted per browser; enabling it previews
  the arrival cue, awaiting the resume first so the very first cue a user ever
  hears isn't the one that gets dropped. Verified end-to-end with three real
  browser sessions against the dev server, AudioContext stubbed to record
  scheduled notes: own-arrival silence, join/leave in both directions, the
  full 3-2-1-go sequence for both racers, and no countdown cues for the
  spectator.

- 2026-07-25: Sharpened the sound cues per user feedback ("more crisp and
  clear"). Two changes, both to `blip()`. (1) Envelope: the attack went from
  15ms to 3ms, which is the whole difference between a note that fades in and
  one that reads as struck - 3ms is still long enough to avoid the click of
  cutting a waveform mid-cycle. (2) Timbre: each note is now a fundamental
  plus an octave and a fifth above it (PARTIALS, levels 1 / 0.4 / 0.14) rather
  than a lone sine. A bare sine carries very little information about its own
  pitch on a laptop speaker - it reads as a dull thud - and the overtones are
  what make it land as a defined, bell-like note. Partial levels are
  normalized against their own sum, so `peak` stays the true output amplitude
  regardless of what's in the table. Notes were also retimed: the join/leave
  pair is spaced 85ms (just under the first note's length) so the second lands
  while the first is still ringing and the pair reads as one gesture, ticks
  are short and dry at 95ms, and "go" got a 300ms tail so it rings past the
  ticks. Verified by rendering the page's own cue functions through an
  OfflineAudioContext and measuring the waveform: attack 3.2-4.1ms, decay to
  10% of peak in 32-90ms, overtones present at the intended 0.39-0.40 and
  0.13-0.14 ratios, true peak 0.145-0.21 (no clipping). Note that blip()'s
  "context must be running" guard also (correctly) refuses to schedule into an
  OfflineAudioContext, which reports "suspended" until rendering starts - the
  harness shadows `state` to get around it.

- 2026-07-25: Reworked the cue voice again per user feedback (didn't like the
  instrument; asked for something piano-like). Still pure WebAudio synthesis -
  no samples - but `blip()` is now a struck-string model rather than a fixed
  chord of overtones. Three things make the difference, and the previous
  version had none of them: (1) every partial gets its OWN envelope and higher
  partials decay FASTER (decay = dur / n^0.55, so the 7th dies ~3x sooner than
  the fundamental). This is the big one: a real string sheds its high harmonics
  first, so the note is bright at the strike and mellows into a warm tail,
  whereas partials sharing one envelope hold their brightness for the whole
  note, which is precisely what an organ does - and was why the old cues read
  as synthetic. (2) The partials sit slightly SHARP of exact multiples
  (f(n) = n*f*sqrt(1 + B*n^2), B = 0.0006), because real strings are stiff
  enough to stretch their own modes; the deviation is small (7th partial ~25
  cents) but its absence is a large part of "sounds like a computer".
  (3) A 2ms attack - a hammer strike has no perceptible rise time. Partial
  count is 7, levels 1/n^1.35 normalized against their own sum so `peak` stays
  the true output amplitude. Cue timings were stretched to suit: struck notes
  need room to ring or they read as clicks, so decay times are long relative to
  how short the cues actually sound (join/leave 520/620ms spaced 130ms apart,
  ticks damped to 380ms so consecutive seconds don't blur, "go" left to ring at
  1100ms). Verified by rendering the page's own cue functions through an
  OfflineAudioContext: 2ms attack; high-partial energy relative to the
  fundamental falls 0.34 -> 0.08 -> 0.006 across the first 200ms (the decaying
  brightness that IS the piano character - a flat ratio here would mean an
  organ); peaks 0.14-0.24, no clipping. The 9-assertion end-to-end cue test
  still passes (the fundamental's stretch is under half a cent, so the
  recorded frequencies are unchanged).

- 2026-07-25: Voiced the cues warmer, again from listening feedback: the notes
  themselves were right but the tone "stung" and read as a cheap, out-of-tune
  piano. Three causes, all addressed in `blip()`. (1) Too much energy in the
  upper partials: the 1/n^1.35 rolloff left partials 5-7 loud enough to pierce,
  because 2-5kHz is where hearing is most sensitive - amplitudes that look
  modest on paper are the harshest thing in the mix. Rolloff steepened to
  1/n^1.9 and the stack cut from 7 partials to 6. (2) Too much inharmonic
  stretch: B was 0.0006, putting the 7th partial 25 cents (a quarter semitone)
  sharp. That is realistic for a real string, but a real piano hides it behind
  a dense spectrum and multiple strings per note; six bare sines do not, so it
  just sounded mistuned. B lowered to 0.0002, which is ~8 cents at the 7th -
  enough to avoid sounding synthetic, not enough to sound wrong. (3) The 2ms
  attack stacked all the in-phase partials into a spike at onset; 5ms still
  reads as struck without the click. Also added a gentle lowpass (Butterworth,
  Q 0.7) tracking the pitch at 4.5x the fundamental, clamped to 1.5-5kHz: real
  instruments and every microphone that recorded one roll off up there, and
  its absence is much of why raw oscillator stacks sound cheap. Measured
  through an OfflineAudioContext: high-partial energy relative to the
  fundamental at the strike fell 0.337 -> 0.124, and the spectral centroid (the
  standard proxy for perceived sharpness) now starts at 721Hz for a 440Hz note
  and falls to 461Hz over the note, i.e. energy sits near the fundamental
  instead of up in the piercing range. Peaks 0.155-0.252, no clipping.
  Note for future edits: the sound harness stubs AudioContext, so a new node
  type used in blip() must be added to the stub or every cue silently fails -
  adding the biquad broke all 9 assertions until the stub learned
  createBiquadFilter.

- 2026-07-25: Abandoned the musical cues entirely per user feedback - however
  well voiced, a pitched note fired every 20-30 seconds became maddening. The
  diagnosis is that pitch is the problem, not timbre: a note carries musical
  intent, so it demands attention every single time and never fades into the
  background, whereas a pitchless broadband click gets filed as incidental and
  stops being attended to. So `blip()` (a stack of tuned oscillators) is gone,
  replaced by `clack()`: a mechanical-keyboard style click, made from a very
  short burst of white noise through a bandpass. A cached noise AudioBuffer is
  shared by every click (AudioBuffers are bound to a sample rate, not a
  context, so one serves the whole page), and each click starts at a RANDOM
  offset into it so repeats are never bit-identical - an exactly repeating
  sample is itself a thing that grates. Bandpass Q is a deliberately broad 1.1;
  higher would ring and start sounding pitched again, which is the whole thing
  being avoided. The low->high / high->low direction of the join/leave pairs is
  preserved, carried by the bandpass CENTRE (dull 760Hz vs bright 1750Hz)
  instead of by pitch, so the cues still mean opposite things without forming a
  melody. Centres stay low by design - the earlier round established that
  sustained energy in 2-5kHz stings. One measurement worth recording: a
  bandpass passes only a slice of the noise's energy, so output is 3-4x quieter
  than the envelope's nominal peak. The first attempt used the old peak values
  directly and measured 0.014-0.033 at the output, around 20dB below the notes
  it replaced and close to inaudible; the values in the cue functions are now
  set from measured output, not guessed. Final: true peaks 0.057 (tick) to
  0.109 ("go"), i.e. ~8-12dB below the old notes, audible 18-22ms per click
  (84-88ms for a pair, which is two clicks 70ms apart). "Loudest band share"
  of 0.10-0.15 confirms the result is genuinely broadband rather than a
  disguised tone - a pure tone would sit near 1.0. The 9-assertion end-to-end
  cue test passes unchanged apart from expecting bandpass centres in place of
  note frequencies.

- 2026-07-25: Cue tuning from listening feedback. The countdown clacks landed
  well and are unchanged. Two changes to arrivals/departures. (1) Dropped the
  departure cue entirely, per user request: someone leaving isn't news you need
  to act on, and clicking at the room for every coming AND going is twice the
  interruption for no added value. Departures are still announced in chat, just
  silently - `cueLeft` is gone along with its `heardLeave` tracking in
  renderChat(). (2) The join cue was reported as inaudible, and measurement
  agreed: it was peaking at 0.067 against the "go" click's 0.109, i.e. ~4dB
  quieter than the one cue the user could reliably hear. Roughly doubled it
  (peaks 0.25/0.22 -> 0.40/0.36) and lifted the centres slightly (760/1750 ->
  900/1800), which now measures 0.14 - level with "go". Note the measurement
  has ~10% run-to-run variance, since each click starts at a random offset into
  the noise buffer, so anything inside a decibel of a target is a match rather
  than a miss. With the falling pair gone the rising pair no longer needs to
  contrast with anything, but it stays a PAIR on purpose: the countdown is only
  ever single clicks, so the two-click rhythm is what tells arrivals apart from
  ticks, and neither has to be loud to be distinguishable. The end-to-end test
  now asserts the inverse for departures - it confirms bob's "left the lobby"
  actually reached the chat and THEN that no cue fired, so a silent departure
  can't be confused with an event that simply went missing.

- 2026-07-25: Fixed "the first cue after a quiet spell is silent, the next one
  works", reported by the user for joins. Reproduced it first, with a test that
  suspends a REAL AudioContext and counts nodes actually scheduled: the first
  cue after the sleep scheduled 0, the next scheduled 2. The cause was our own
  code, not the platform. clack() refuses to schedule into a non-running
  context (rightly - a suspended context's clock is frozen, so queued sounds
  stack at one timestamp and fire together on resume), and the cue functions
  called resumeAudio() alongside, which resolves ASYNCHRONOUSLY - so the cue
  was already discarded by the time the context woke, and only the NEXT one
  found it running. Fix: `withAudio(play)` now wraps every cue and defers the
  scheduling until after the resume resolves, rather than dropping it. At most
  one cue may wait on a given resume, which preserves the anti-pile-up
  property the original guard existed for.
  ANSWERING THE USER'S QUESTION: yes, the countdown had exactly the same bug -
  same code path, and the test confirms cueTick and cueGo each scheduled 0 when
  fired first after a sleep. Since a countdown follows the quiet "waiting"
  phase, its "3" was the tick most likely to be swallowed; hearing 2-1-go still
  reads as correct, which is why it went unnoticed.
  Also addressed the user's own hypothesis (the audio device having to wake),
  which is a real and separate effect: many systems power the output down after
  silence and clip the start of whatever wakes it, and for a ~20ms click "the
  start" is the entire sound. Every click now gets a WAKE_LEAD (120ms) silent
  run-up - the noise source starts immediately with the envelope pinned at the
  floor, and the audible part is scheduled after it - so the device is already
  awake when the click lands. Measured: onset lands at 121ms, run-up sits at
  -88 to -91 dBFS (inaudible). This half is reasoned rather than verified,
  since headless Chrome has no real audio hardware to sleep.
  Two bugs found while measuring the change, both pre-existing in spirit:
  (1) a GainNode defaults to 1.0 and that default governs all samples before
  its first scheduled event, so the second click of a pair (whose envelope
  starts later than the context clock) leaked one FULL-VOLUME sample - a sharp
  tick at -44 dBFS, 50ms ahead of the intended sound. Setting `env.gain.value`
  explicitly closes the window. (2) With playback now spanning the lead-in as
  well as the click, a random start offset into a 0.25s noise buffer could run
  past its end and truncate the click; the buffer is now 0.5s and the source
  loops, so it can never run dry.

- 2026-07-25: Root-caused "I never hear the join sound", and it was not a bug in
  the cue at all. The user's own report pinned it: sound started working the
  moment they clicked "Switch Lobby" in the LISTENING tab. That click was the
  unlock. Browsers refuse to play audio until the user has interacted with that
  specific tab, and it cannot be worked around - user activation requires a
  TRUSTED event, so a synthesized click (isTrusted false) grants nothing, and
  the usual folklore workarounds (priming with silent audio, creating the
  context in a load handler) fail for the same reason. Verified the cue itself
  was fine by tapping ctx.destination with an AnalyserNode on a real page and
  measuring actual output during a real join: peak 0.193, LOUDER than the
  countdown's 0.119. Nothing wrong with the sound; it was never allowed to play.
  This bites this app specifically because "open the lobby and wait for someone
  to turn up" is a normal way to use it and involves clicking nothing - so the
  arrival cue is exactly the one the policy eats, while the countdown cues
  always survive (you have just clicked Join). So instead of failing silently:
  a "🔇 Enable sound" pill in the header, shown only while sound is enabled AND
  the context isn't running, one click to clear, with the arrival cue played
  back as confirmation. Any click anywhere already unblocks it, so for most
  users it will vanish before it is ever read.
  Two robustness fixes found on the way. (1) The `audioWakePending` latch added
  in the previous entry could stick permanently: a browser still waiting for a
  gesture can leave resume()'s promise pending forever, after which the latch
  suppressed EVERY later cue for the life of the page. Replaced with a single
  newest-pending-cue slot plus a freshness bound (AUDIO_WAKE_GRACE_MS, 1.5s),
  which de-duplicates just as well and cannot wedge. Regression test included.
  (2) The pending cue is now flushed from the context's own `statechange`
  event rather than from whichever code path called resume(), so a wake we
  didn't initiate still delivers it - and the prompt re-appears by itself if
  the context is ever suspended again.
  The stub-AudioContext trap noted two entries ago bit again, exactly as
  predicted: adding the statechange listener made getAudioCtx() throw in the
  harness (no addEventListener on the fake), which silently failed all 10
  assertions. If the audio code touches a new Web Audio API, teach the stub.

- 2026-07-25: Replaced the header "Enable sound" pill with a chat-log line, per
  user feedback: the pill looked out of place, and clicking it made a whole
  element vanish with no trace, which read as "did that even do anything?"
  The new version is a LOCAL-ONLY line in the chat panel (never sent to or
  seen by anyone else) that behaves like every other system line ("X joined
  the lobby"): "🔇 Sound is blocked — click anywhere to enable." appears while
  playSounds is on but the AudioContext isn't running, and the SAME line
  transforms in place into "🔊 Sound enabled." plus an inline ⚙️ that opens
  Settings, rather than a second line being appended or the first one
  disappearing. Nothing vanishes; it just becomes part of the log, which is
  what fixed the "did that work?" confusion - the user can SEE it changed.
  Mechanically: `soundStatusEntry` holds the one object (if any) currently
  sitting in myVisibleChat for this; refreshSoundStatusMessage() pushes it,
  mutates it, or removes it, and `renderChatDom()` (the DOM-building tail of
  renderChat(), pulled out into its own function so this can force a repaint
  outside of a server broadcast) repaints immediately - no waiting for the
  next state patch.
  Per the user's explicit request, "off once -> quiet on future visits" is
  implemented as reading the CURRENT playSounds setting live, not a permanent
  one-way flag: turning sound off retracts the line immediately (nothing to
  prompt about if cues are off anyway), and turning it back on later brings
  the notice back if audio is still genuinely blocked. I flagged this
  interpretation choice rather than silently picking one, since "turned off
  once" could also have read as a permanent flag - the live-setting reading
  matches how playSounds already worked everywhere else in the code, so it's
  what shipped. Verified as a distinct behavior: a second tab that inherits
  sound=off from localStorage never shows the line even though ITS OWN audio
  is genuinely blocked too; flipping playSounds back to true while still
  blocked brings the line back.
  Placement note for future edits: myVisibleChat/chatMessages/renderChatDom
  are declared much later in the script than the audio block, so the initial
  refreshSoundStatusMessage() call had to move to right after
  applySoundToggleUi() (near the end of the script) rather than living next to
  getAudioCtx() where it's conceptually closer - calling it early throws (TDZ
  on `let myVisibleChat`). The statechange listener, resumeAudio, and
  withAudio all still call it directly since those only ever fire later
  (post-load, async), so they're unaffected by the ordering constraint.
  One more bug worth recording: `soundToggle.onclick` originally called
  refreshSoundStatusMessage() BEFORE ensuring the AudioContext exists. A
  context created directly inside a trusted click (as this one is) typically
  starts "running" immediately rather than transitioning up from "suspended",
  which means no statechange event ever fires to self-correct a wrongly-shown
  "blocked" line - it would have stuck on "blocked" forever despite sound
  actually working. Fixed by calling getAudioCtx()+cueJoined() first, THEN
  refreshSoundStatusMessage(), so the check sees the context in the state it
  will actually settle into.
  Verified end-to-end (9 assertions): the line appears alone while blocked;
  clicking it collapses to exactly one row (transformed, not duplicated); the
  gear opens Settings; toggling sound off removes the line; a fresh tab that
  inherited sound=off never shows it even though its own audio is blocked;
  re-enabling while still blocked brings it back.

- 2026-07-25: Three follow-ups from user feedback. (1) Removed the em dash from
  the sound-blocked chat line ("Sound is blocked, click anywhere to enable.").
  (2) Cues were reported as inaudible over background music at normal volume -
  measured true output was only 0.05-0.16 peak, genuinely quiet in absolute
  terms. Raised every cue's base `peak` argument by roughly 2x (tick 0.19->0.42,
  go 0.32->0.68, join pair 0.40/0.36->0.85/0.78); re-measured true output now
  0.15-0.27, no clipping (still well under 1.0, and clack()'s single-source-
  per-note design means no risk of multiple simultaneous partials summing the
  way the earlier piano voice could). (3) Added a volume slider: `masterGain`,
  a single GainNode created alongside audioCtx and sitting between every
  clack() and ctx.destination, so scaling is one gain change rather than
  rescaling each cue's envelope individually. `soundVolume` (0-100, default
  100 - the boosted levels above ARE the 100% point) persists to
  typingRace.soundVolume and applies live while dragging, with a tick preview
  on release (not on every `input` tick, which fires continuously mid-drag and
  would otherwise retrigger a click many times a second). New Settings row
  under Sound cues; dims and functionally disables (not just visually) while
  Sound cues itself is off, since a volume that currently controls nothing
  would be a confusing thing to let someone fiddle with.
  Test-infrastructure note for future audio changes: the offline measurement
  harness (tone.js) manually swaps `audioCtx` for an OfflineAudioContext,
  bypassing getAudioCtx() entirely - which means masterGain (only ever built
  INSIDE getAudioCtx()) was never created for it, so clack()'s new
  `.connect(masterGain)` would have connected to null. Fixed by having the
  harness build its own masterGain the same way getAudioCtx() does. Also hit,
  while trying to verify "50% is half of 100%": pinning Math.random() for a
  controlled comparison also zeroed getNoiseBuffer()'s sample-fill loop on any
  sample rate that hadn't been cached yet, turning the "noise" itself to
  silence - not an app bug, a test-harness footgun. Settled on reading
  `masterGain.gain.value` directly for the proportionality claim (deterministic,
  no rendering needed) and reserving an actual offline render for the one
  thing worth rendering: confirming 0% produces genuine digital silence in the
  output, not just a zeroed param.
  All suites re-verified after the peak/volume changes: wake (5), wedge (5,
  updated to check the chat line instead of the removed header pill), 10
  end-to-end multi-tab, 9 chat-status-message, and 8 new volume-control
  assertions - 37 total, all passing.

- 2026-07-25: "Max sound still not high enough" - pushed the cue levels
  significantly further, which required a real safety net first. Simply
  raising the `peak` arguments again turned out to be dangerous: clack()'s
  output is filtered white noise, so its peak SAMPLE is a random draw, not a
  fixed number - measuring the SAME settings repeatedly showed nearly 2x
  swing run to run (e.g. "go" ranged 0.50-0.85 across five otherwise-identical
  renders). A level that measured safely under 1.0 on one take clipped (1.02,
  1.05) on the next. Picking a number "by eye" from one measurement was
  therefore not a real safety margin, just a probability.
  First attempt: a DynamicsCompressorNode (threshold -3dB, ratio 20, attack
  1ms) after masterGain. Rejected after measurement - even a 1ms attack is
  still a ramp with real duration, and these clicks are only ~15-90ms long,
  so enough of the click can pass before the compressor is fully engaged to
  still clip.
  What actually shipped: a WaveShaperNode hard ceiling (getLimiterNode,
  LIMITER_CEILING = 0.85), applied after masterGain, before destination. A
  WaveShaper is a fixed per-SAMPLE function with no envelope/timing at all, so
  the ceiling is a mathematical guarantee rather than something that depends
  on how fast a follower reacts - every sample is independently clamped,
  including the very first one of a transient. Curve is `clamp(x, -0.85,
  0.85)` sampled into a 4097-point array; WaveShaperNode clamps any input
  outside its native domain [-1, 1] to the curve's own edge value rather than
  extrapolating, which is exactly what turns a plain clamp() into a TRUE
  ceiling regardless of how hard the input is driven. oversample: "4x" is
  necessary too - the clamp's sharp corner is a discontinuity that aliases
  into audible harshness without it.
  With the ceiling now unconditional, raised the peak args hard: tick 0.42->
  1.9, go 0.68->2.6, join pair 0.85/0.78->3.2/3.0. Stress-tested 120 renders
  (40 of each cue) rather than a handful, specifically because of the
  run-to-run variance discovered above - worst peak observed across all 120
  was 0.89, comfortably under 1.0 even accounting for the oversample-induced
  corner ripple that pushes slightly past the nominal 0.85 ceiling. True
  peaks now average ~0.49 (tick), ~0.85 (go), ~0.86 (join) - roughly 3-6x
  louder than the previous round depending on the cue, and 8-17x the
  ORIGINAL (pre-any-boost) levels.
  Test-infrastructure notes: (1) tone.js's and volcheck.js's offline-render
  harnesses build their own masterGain (bypassing getAudioCtx()) and now call
  the app's own getLimiterNode() directly rather than reimplementing the
  limiter, since it's a plain function declaration already in scope - so
  future tuning of the limiter only has to happen in one place. (2) sound.js's
  stubbed AudioContext needed createWaveShaper() added (returning a
  curve/oversample/connect stub) - getAudioCtx() now calls it on every context
  it builds, and the stub didn't have it, which would have failed silently
  the same way the createBiquadFilter gap did two entries ago. Recorded again
  because it's the third time this exact class of bug has bitten: any new Web
  Audio node type used in the real code needs a matching stub method, or the
  end-to-end suite either throws or silently stops recording cues.
  Full regression re-run after this change: sound.js (10), wake.js (5),
  wedge.js (5), statusmsg.js (9), volcheck.js (8) all still pass - none of
  them assert on absolute cue loudness, so the boost didn't need any of them
  to change, only the two offline-measurement harnesses' internal wiring.

- 2026-07-25: Fixed the "beginning of the sound is cut off after a quiet spell"
  report - the user described losing the whole "3" of the 3-2-1-go countdown
  (hearing only 2-1-go) and hearing only the second half of the join pair, and
  correctly guessed the cause: the output DEVICE powering down after silence
  and clipping whatever wakes it. For a ~20ms click, "the beginning" is the
  entire sound, which is why a cue could vanish outright rather than merely
  sound clipped.
  WAKE_LEAD (120ms of scheduled silence ahead of each click, added earlier
  specifically for this) turned out to be nowhere near enough: losing an entire
  tick means the device gap is closer to a second, and no lead-in long enough
  to cover that could also stay in sync with the countdown on screen (a
  half-second-late tick would land while the number already read "2").
  So rather than racing the wake, the sleep is now prevented: `updateKeepAlive`
  runs a permanently-looping, inaudible BufferSource straight into destination
  (bypassing masterGain and the limiter deliberately - whether the hardware
  stays awake shouldn't depend on where the user left the volume slider), so
  the output stream never goes idle and there is nothing to wake up. The level
  is the crux: KEEP_ALIVE_LEVEL = 0.0001 (-80dBFS) is non-zero because both
  the OS and the browser detect SILENCE rather than absence-of-stream, so
  literal zeros would be optimised away and the device would sleep regardless -
  but it is far below the noise floor of any real playback chain. Runs only
  while `playSounds && state === "running"`: a suspended context can't feed the
  device anyway, and holding the hardware awake for cues that are switched off
  would be pure waste. WAKE_LEAD is kept as a second layer for the window right
  after unlock, before the keep-alive has been running long.
  Note this is the one part that cannot be verified here - headless Chrome has
  no real audio hardware to fall asleep - so it is confirmed only structurally
  (9 assertions: runs when it should, stops when cues are off or the context
  suspends, restarts after resume, idempotent under repeated calls, and
  renders non-silent-but-below--70dBFS). Whether it actually cures the symptom
  needs the user's ears.
  Also moved `noiseBuffer`/`getNoiseBuffer` above getAudioCtx(). The keep-alive
  reaches for the noise buffer, and getAudioCtx() is called during the load
  sequence, so leaving the `let` declaration below its consumer left a real
  temporal-dead-zone hazard that only stayed latent because the context
  happens to come up suspended in the common case.
  Test-infrastructure notes, all from the keep-alive being a BufferSource like
  the cues are: (1) sound.js's stub threw on `src.start()` with no arguments
  (t.toFixed of undefined) - this is the FOURTH time a new Web Audio call has
  broken that stub, and as before the failure mode was silent (all cues stop
  recording). (2) The keep-alive would also have been counted AS a cue by
  sound.js, wake.js and wedge.js. Fixed everywhere by the same distinction the
  real code already implies: cue clicks are always started with an explicit
  time, the keep-alive is started with none, so `typeof args[0] === "number"`
  separates them. (3) statusmsg.js was counting every chat row, so leftover
  players from the multi-tab suite posting real "joined the lobby" lines made
  it pass or fail depending on run order - now filtered to the sound-status
  rows only. Full battery re-run: sound (10), wake (5), wedge (5), statusmsg
  (9), volcheck (8), keepalive (9), plus the 120-render clipping stress test
  (worst peak 0.889, still no clipping).
- 2026-07-26: Status-slot UI polish. (1) The pre-race countdown is no longer a
  pill banner: it now uses the same big-number treatment as the WPM readout
  (`#countdownDisplay`), with "Race starts in" as the small uppercase caption
  ABOVE a 44px amber number. It always shows during `countdown`, independent of
  the Large-WPM setting - so `#statusSlot` now reserves the tall height
  unconditionally and the `data-reserve` toggle is gone (the banner, countdown
  and WPM readouts all live in a fixed 64px slot, so no phase swap shifts the
  text below). (2) "Waiting for challengers" -> "Waiting for racers" followed
  by three dots pulsing in sequence, so an idle lobby reads as live rather than
  stuck. The banner is plain textContent everywhere except that one state; the
  waiting markup is only rebuilt when the dots aren't already present, since
  render() runs on every state patch and re-creating the nodes would restart
  the animation mid-cycle.
- 2026-07-26: Merged the countdown and WPM readouts into one element
  (`#bigReadout`), replacing `#countdownDisplay` + `#wpmDisplay`. They were two
  separate blocks with the caption on opposite sides of the number, so the
  digits jumped upward the moment countdown handed over to racing. Now there is
  a single number row with a caption row above AND below it; both caption rows
  are always laid out (fixed 13px height, toggled via `data-on` opacity, never
  `display:none`), so the number occupies the same y in every state. The
  handover is now just: "Race starts in" fades out, "WPM" fades in, and the
  number recolors amber -> green (.18s each, `data-mode` drives the color).
  Slot height is therefore fixed at 74px (13 + 2 + 44 + 2 + 13). The readout
  still hides entirely when neither applies (spectating, or racing with the
  Large-WPM setting off).
- 2026-07-26: Added a third player status, `"queued"`, so opting into a race is
  never refused for timing reasons. Previously `setStatus({racing:true})` was
  silently ignored during `"racing"`/`"finished"`, which meant the entire span
  of a race plus its results screen was dead time for the join button - you had
  to sit there and remember to click the instant it reopened. Now the button
  offers **"Queue for Next Race"** in exactly those windows (plus the
  countdown's last `LOCK_AT_COUNTDOWN_SECONDS`, see below); clicking reserves a
  racer slot immediately, sits out the current race entirely, and turns the
  button into **"Leave Queue"**. `RaceRoom.promoteQueuedRacers()` moves the
  whole queue into `"racing"` from `resetToWaiting()` - the single point where
  the room starts setting a fresh race up, and therefore the moment "the next
  race" becomes "this race". `resetToWaiting()` now ends by calling
  `onRosterChanged()` itself (which is what starts that race's countdown), so
  its callers no longer do; the one recursive-looking path is safe because
  `onRosterChanged` only reaches it while the phase is `"racing"` and the phase
  is no longer `"racing"` by the time the nested call reads it.
  - The awkward part, and the thing to be careful around when editing
    RaceRoom: there are now **two** counts, and they answer different
    questions. `countRacers()` (racing only) drives the RACE LIFECYCLE -
    start/cancel a countdown, is a live race still populated, is everyone
    finished - so a queued player can never start or sustain a race they
    aren't in. `countTakenSlots()` (racing + queued) drives CAPACITY - the
    `MAX_RACERS` cap, merge-target free slots, `state.racerCount` and the
    matchmaking metadata behind fullest-first placement - so a reserved slot is
    never handed to someone else. `state.racerCount` therefore changed meaning
    from "racers" to "slots taken"; the client's room indicator reads
    "3/5 racers" accordingly.
  - `LOCK_AT_COUNTDOWN_SECONDS` (3) now also governs the in-room opt-in, via
    the new `acceptsNewRacers()` that both `setStatus` and `onJoin` read. That
    reverses the 2026-07-2x decision to exempt people already in the room from
    the cutoff (the reasoning then: they'd been watching the countdown, so they
    couldn't be surprised by it, and refusing them would have been pure loss).
    Queueing removes that trade-off - missing the cutoff now costs you nothing
    but a race's wait - so all four "can this room take another racer"
    decisions finally read the same threshold and can't disagree.
  - It also closes two silent slot-loss edges on redirects: `resumeRacing` is
    now sent for queued players as well as racing ones (both mean "put me in a
    race over there"), and an arrival that finds the target mid-race lands
    `"queued"` rather than being demoted to spectating. The redirect's decision
    is still re-checked at arrival - only a genuinely full room costs the slot.
  - Client: the button's four states are Spectate / Leave Queue / Race Full /
    Join Race-or-Queue for Next Race, driven by `iHoldSlot` (racing OR queued,
    which is also what `data-racing` now tracks) plus a mirrored copy of
    `acceptsNewRacers`'s condition. Phase no longer disables the button at all;
    a full room is the only dead click left. The plain-join label dropped
    "Next" and is just **"Join Race"** now, since "next" is what the queue
    means. Queued players appear in the roster exactly like anyone else (no
    tag) and never appear in the leaderboard, which is strictly the CURRENT
    race's field - they have no progress or wpm in it, and a 0% row would read
    as a racer who hasn't started. A player AFK'd out of this race keeps their
    held-in-place row and its "AFK" tag even after queueing for the next one:
    the tag describes what happened in this race, and queueing doesn't undo
    it. (`afk` is cleared for everyone in `resetToWaiting()`, so no row can
    carry into a race its player wasn't in.)
  - Verified by driving a real `RaceRoom` through two full race cycles with
    stubbed Colyseus plumbing (25 assertions: late-countdown queueing, the
    queue sitting out a race, promotion on both the normal results path and a
    mid-race abort, the cap counting queued players, and leaving the queue).
- 2026-07-26: Added a search box to the emoji picker, between the tabs and the
  first group. **Answering the question it started with: emoji carry no labels
  of their own, and no browser API exposes their Unicode names** - not
  `Intl.DisplayNames`, not anything else - so there was nothing to search
  against and a name table had to ship with the app. It is GENERATED rather than
  hand-written, which matters for trust: the labels are the same ones every OS
  emoji keyboard searches, not somebody's guesses about what 🫠 should be called.
  - Source: CLDR `common/annotations/en.xml` (+ `annotationsDerived/en.xml`),
    taking `type="tts"` as the name and the plain annotation as keywords, with
    Unicode's `emoji-test.txt` names as a fallback. Emitted for exactly the
    emoji present in `EMOJI_GROUPS`, and it covered all of them - 1161/1161, no
    gaps to hand-fill. Keywords whose every word already appears in the name are
    dropped (they can't affect a substring match), which is what keeps the table
    to ~52KB; index.html went 153KB -> 211KB raw, 51KB -> 76KB gzipped.
  - Stored as `EMOJI_SEARCH_DATA`, one line per emoji: `<emoji> <name>|<keywords>`.
    Self-contained lines were a deliberate choice over a parallel array of names,
    which could silently drift out of alignment with the palette. Parsed once
    into `emojiInfo` (emoji -> {name, text}); `name` also became the cell's
    tooltip, replacing a tooltip that just repeated the emoji you were looking at.
  - Kept inline rather than lazily fetching a separate `emoji-names.txt`: the
    alternative would keep index.html lean and cache the table separately
    (index.html is `no-cache`, so it revalidates every load), but it adds an
    async load state and an offline failure mode to a picker that currently has
    neither, and CLAUDE.md's single-file client convention argues the same way.
    Worth revisiting if the client ever grows a real asset pipeline.
  - Matching is substring, per the request ("where the keyword appears in the
    name"), with all space-separated terms required, so "smiling cat" narrows.
    Substring alone ranks badly though - it makes "love" match g-**love** and
    "fast" match break-**fast** - so results are scored: exact name, whole word
    in name, whole word in keywords, starts a word in name, starts a keyword,
    then mid-word-only last. Ties break on where the term appears in the name,
    then name length, then palette order (`sort` is stable). The
    keywords-before-prefixes ordering is load-bearing: plenty of emoji are known
    by a word absent from their official name, so 🚗 is "automobile" with "car"
    as a keyword, and "car" has to reach it ahead of 🥕 carrot, 📇 card index and
    🪚 carpentry saw. Nothing is filtered out by ranking, only pushed down.
  - UI: search mode hides the themed groups via CSS and swaps in a single
    `#emojiResults` section (appended last, so `groupEls`/tab indices are
    untouched); tabs dim, and clicking one clears the search and jumps there.
    `updateActiveTab` no-ops while searching (every group is `display:none`, so
    they'd all measure as position 0). The box clears on open, so the picker
    never reopens on a stale query.
  - One non-obvious prerequisite: `render()` re-focuses the typing input on
    every state patch (several a second during a race), which would have yanked
    focus out of the search box mid-keystroke. It now stands down while the
    emoji picker is open, the same way it already did for the settings panel -
    this is why the picker could get away with having no text input before.
  - Also fixed a pre-existing palette bug the coverage check surfaced: ♨️ was
    listed in both "Travel & Places" and "Symbols & Flags", so it rendered as a
    duplicate cell. Removed from Symbols & Flags (Unicode groups it under travel).
  - Verified with two scripted suites run against the code sliced out of
    index.html itself, not reimplementations: 37 checks on the table and
    ranking (full coverage, name sanity, keyword-only hits like "happy" -> 😀,
    multi-term narrowing, case-insensitivity, the g-love/break-fast ordering),
    and 31 on the DOM wiring under a small DOM shim (build order, focus on
    open, the data-searching flags, result counts and titles, the empty state,
    clearing, picking from results, and reopening clean).
- 2026-07-26: Fixed two bugs in the local sound-status chat line (see
  `refreshSoundStatusMessage`), both found by scripted testing after a user
  asked to verify that a re-block would appear at the BOTTOM of the chat rather
  than at the top. It didn't appear at all, and could also vanish for good.
  - **Never re-shown.** The re-block path was guarded by `if (!soundStatusEntry)`,
    which is false once the line exists - including when it exists as the
    "🔊 Sound enabled." line. So audio being blocked again after having worked
    did nothing whatsoever, and the log went on claiming sound was enabled while
    it wasn't. Now an enabled -> blocked flip appends a NEW "🔇 Sound is blocked"
    line at the bottom, arriving like any other chat message. It deliberately
    does not edit the existing line in place: by then that line may be far up
    the backlog, so rewriting it would change history where the user isn't
    looking and show nothing where they are. The old "Sound enabled." stays as
    the record of what happened then - consistent with these lines being history
    like any other. The reverse flip (blocked -> enabled) still mutates in
    place, since that's where the user just clicked and it shouldn't jump.
  - **Could vanish permanently.** `myVisibleChat` is capped at
    CHAT_HISTORY_LIMIT_CLIENT and trims from the FRONT - exactly where this line
    sits after a normal page load, the log being empty when it's added - so
    ~50 messages silently shifted it out while `soundStatusEntry` still pointed
    at the orphaned object. Every later check then believed the line was on
    screen and never re-added it. A Switch Lobby hit the same desync by another
    route (`myVisibleChat = []`). `refreshSoundStatusMessage` now reconciles
    against the log rather than trusting the pointer (`indexOf === -1` clears
    it), and the Switch Lobby chat reset calls it explicitly so a fresh log
    re-states a still-blocked status instead of losing it. Being trimmed out is
    fine in itself - a notice pinned atop a 50-message backlog is one nobody
    sees; what matters is that the next cue attempt re-adds it at the bottom,
    and cues fire on every join and countdown tick (each routing through
    `withAudio` -> `refreshSoundStatusMessage`).
  - Verified with 16 checks driving the real function sliced out of index.html:
    first appearance, messages landing below it, the in-place enable, the
    re-block landing last exactly once, no duplicates on repeated refreshes,
    the settings toggle removing/re-adding it, and the cap-trim/re-add cycle.
- 2026-07-26: Sidebar redesigned into one always-visible column, and the header
  stripped back to the wordmark + identity box.
  - **Header:** the room id / "3/5 racers" readout (`#roomInfo`) is gone. It was
    dev/QA visibility for the matchmaking behavior; the count now lives where a
    player actually looks for it (the sidebar's "Racers 3 / 5" row).
  - **Sidebar, top to bottom:** Join Race (unmoved), Switch Lobby on its own row
    under it, then the roster, then chat filling the rest. The roster/chat view
    toggle is gone entirely (`#viewToggleBtn`, `#rosterView`, the `sidebarView`
    state): with both lists on screen at once there's nothing left to toggle
    between, which was the point of the request.
  - **Roster:** "Racers" (left) with the slot count (right), listing everyone
    holding a slot - `"queued"` players included, since they're part of that
    count; they carry a small "next race" tag so the list can't read as "all of
    these are in the current race". Then "Watching N", dimmed as a group, capped
    at 5 rows and scrolling past that but only as tall as its contents otherwise,
    so a quiet lobby doesn't reserve space it isn't using. Rows are the same
    avatar + tinted-name shape as a chat line (shared `fillNames`).
  - **Racer order** is server-stamped: new `Player.slotOrder` (see Core model),
    handed out by RaceRoom's `nextSlotOrder` in `setStatus` and in `onJoin` for
    a redirect arriving with a slot. Both the sidebar list and the leaderboard
    tracks sort by it, so the order you read before the race is the order of the
    tracks in it. Results mode still sorts by `place` - that's the standings,
    not the field.
  - **Chat now fills bottom-up**, even when nearly empty: rows moved into a
    `#chatMessagesInner` wrapper with `margin-top: auto` inside the scroll
    container. Deliberately not `justify-content: flex-end` on the scroller
    itself - that clips overflowing content out of scroll reach.
- 2026-07-27: Race queue (a fourth player status, `"waitlist"`), replacing the
  dead-end "Race Full" button. Opting into a full room now puts you in LINE
  instead of being silently ignored.
  - **Server:** `Player.waitlistOrder` + `promoteFromWaitlist()` (see Core
    model). A waitlisted player holds no slot and is counted by neither
    `countRacers()` nor `countTakenSlots()`, so MAX_RACERS still means what it
    says while the queue behind it is unbounded. Promotion hangs off
    `onRosterChanged()` (the choke point for Spectate/departure/switch-away)
    and the AFK sweep - deliberately not the race lifecycle, since a race
    ending frees nothing. `setStatus({racing:true})` also now ignores repeat
    opt-ins (`status !== "watching"`), which previously would have re-stamped
    an ordering key and jumped the sender to the back of their own list.
  - A redirected player (merge / Switch Lobby) who finds the target's slots
    gone now lands on its waitlist rather than being demoted to spectating -
    the intent survives the room swap either way.
  - **Button:** five states now - Spectate / Leave Next Race / Leave Race Queue
    (+ your position, right-aligned) / Join Race Queue / Join Race. It is no
    longer disabled by anything except an actual disconnect.
  - **Naming:** the pre-existing slot-holding state's labels moved off the word
    "queue" ("Queue for Next Race"/"Leave Queue" -> "Join/Leave Next Race"),
    which now belongs exclusively to the waitlist. Two different kinds of
    waiting both called "Queue" would have been unreadable; "next race" also
    matches the tag that state already carried in the roster.
  - **Sidebar:** the queue renders between the racers and the spectators
    (getting in line takes you out of "Watching"), under a divider, as the
    first 3 + "+N more"; if you're further back, your own row is pinned below
    a second divider so your position is always visible, with your "queue #N"
    label in the same cyan the UI uses for you elsewhere.
  - Verified with 27 scripted checks driving the real room (its own handlers
    and private methods, real schema state, stubbed clock/metadata): fill →
    queue → promote on Spectate/departure/AFK, leaving the queue renumbering,
    re-joining going to the back, mid-race promotion landing as `"queued"` and
    racing only in the NEXT race, duplicate opt-ins being no-ops, a slotless
    redirect arrival getting in line, and a promotion restarting a room whose
    racers all bailed.
- 2026-07-28: Seat reservations, closing the redirect gap that the race queue
  had been catching as a fallback.
  - **The gap:** choosing a merge/Switch Lobby target and the redirected client
    actually landing there are separate moments, with a reconnect handshake in
    between. `findMergeTarget`'s answer was therefore only advisory - two rooms
    whose races ended a moment apart both hunt for the fullest room with space,
    so they could pick the same target and both be told the same last seat was
    free. Whoever's handshake landed second lost it.
  - **The fix:** `reserveSlots()`, called by the SOURCE room on its chosen
    target before it redirects anyone, holds seats by `Player.clientId` - the
    only identifier that survives a redirect, since the sessionId is reissued
    on arrival. `countCommittedSlots()` (seats sat in + seats held) is what
    every capacity decision now reads: the in-room opt-in, waitlist promotion,
    a redirected arrival's re-check, and merge-target eligibility. So an
    in-room Join or a queue promotion can't take a held seat either. `onJoin`
    claims the hold, which is precisely what frees that seat for its intended
    owner and nobody else.
  - **Reserve exactly what was checked for.** A merge holds for its racers +
    queued (what `findMergeTarget` was sized against), NOT for its waitlisted
    players, who had no seat here and were never part of the eligibility check
    - they travel too and simply join the target's own queue. Switch Lobby
    holds the single seat it verified, and only when the switcher will actually
    claim one (a switching spectator needs the target to have room, per the
    existing policy, but doesn't take a seat on arrival).
  - **Lapsing is purge-on-read, not timer-driven.** SLOT_RESERVATION_MS is 5s,
    generous for a sub-second handshake. Expired holds are discarded inside
    `activeReservations()` on every read, so a hold can't outlive its window
    even if the timer never runs (room disposed, clock stopped). A leaked hold
    would be strictly worse than the race it fixes - a phantom seat, forever
    unclaimable and unfreeable - so correctness can't rest on a timer firing.
    The timer that IS set is only a nudge to re-evaluate, so a lapsed hold
    doesn't leave a waitlister stuck in line until some unrelated roster change
    wanders past.
  - `state.racerCount` includes held seats: leaving them out would show
    "4 / 5" next to a Join Race button the server then answers with a waitlist
    spot. A count briefly ahead of the visible roster beats a button that lies.
  - Verified with 27 more scripted checks (same harness style as the race
    queue's): a held seat refused to a local opt-in and then claimed by its
    owner, two rooms merging at once failing to collide, an unclaimed hold
    lapsing and feeding the waitlist, a lapsed hold ignored even with the timer
    discarded, a holder arriving having changed their mind releasing the seat,
    Switch Lobby holding for a racer but not a spectator, and a merge that
    doesn't fit being refused with nothing held. The race-queue suite was
    re-run against the change and still passes.
- 2026-07-29: Client-only polish, no server changes.
  - Bigger "Typro" wordmark (18px -> 26px, `line-height: 1`) without growing
    the header - it now matches the header's existing height (set by the
    emoji button) instead of exceeding it.
  - Inline SVG favicon: a rotated rounded square (a green diamond/emerald) in
    the site's button green, no separate asset to serve.
  - First-open lag on the emoji picker fixed: its ~1000 cells were built
    up-front but never painted while `display:none`, so the first open had to
    rasterize every color-emoji glyph at once. `warmEmojiGlyphs()` now pays
    that cost once, invisibly, during idle time after load (briefly painting
    the picker at `opacity:0`, which still rasterizes unlike `display:none`).
  - **Track display setting** (Settings panel, `#trackModeGroup`): a 3-way
    picker - "All tracks" (the original stacked per-racer rows, still
    default), "Shared track", "Hide tracks". Persisted per browser
    (`typingRace.trackMode`).
    - **Hide tracks:** the arena leaderboard disappears; the sidebar's Racers
      list gains a right-aligned wpm/AFK column (and `#rank` prefixed onto
      names once results are in) - see `augmentRacerRowsWithStats`. Only
      shown when the arena isn't already showing it inline, so the number
      never appears twice.
    - **Shared track:** one big track (`#sharedTrack`), square-edged (not
      pill-shaped, to match the caret bars riding on it). It's colored
      per-viewer, not per-racer - the fill is always MY OWN progress, tinted
      with my emoji's color; there's no single fill that could show every
      racer's progress at once without their colors fighting over the same
      pixels. Every racer, including me, also gets a caret + emoji marker on
      top (same visual language as the live ghost carets on the quote text),
      positioned by overall progress instead of by character - see
      `fillSharedTrack`. Ties (same/near progress) overlap by z-index rather
      than stacking vertically: mine is always frontmost, everyone else
      follows the race list's own join order, the same for every viewer -
      only "which racer is me" changes per screen.
    - The caret uses a punched-up, higher-saturation/lower-lightness variant
      of the same emoji hue (`getEmojiAccentColor`, reusing `getEmojiColor`'s
      sampled hue rather than resampling) so it reads clearly against the
      softer fill instead of blending into it.
    - **Racer markers** (Settings, `typingRace.sharedMarker`, only shown while
      the Shared track is chosen — see the 2026-08-02 entry): "Caret" (default)
      is the caret-bar + emoji-lollipop above; "Emoji" drops the bar and sits
      each emoji directly on the track. Pure CSS off `#sharedTrack[data-marker]`
      — `fillSharedTrack` is identical for both; the emoji rule uses `!important`
      to override the per-racer bar color it sets inline.
    - Both the fill and the caret update with NO CSS transition - they're set
      from the literal same progress value in the same code, but even a
      transition both nominally shared could let a visible gray sliver open
      between them while chasing frequent updates (fast typing). Snapping
      both instantly was the only way to guarantee they never visibly drift
      apart. (The unrelated `.racer-fill`/`.racer-emoji` pair in the default
      view keeps its smoothing - that gap is masked by the avatar's own
      bulk, since the avatar overlaps the fill edge; the shared track's thin
      caret has no such cover.)
  - Verified via automated headless-browser testing (two tabs joining a live
    race, real progress from typing against the actual quote): all three
    modes switch correctly, sidebar stats never duplicate the arena's own,
    caret and fill stay pixel-locked, zero console errors.
- 2026-07-29: Settings panel redesign (client-only; no behavior or wire-format
  changes, every control keeps its existing key, handler, and semantics). The
  panel had grown one control at a time into a flat 280px stack of mismatched
  widgets; it's now a structured popover:
  - **Grouped:** three titled sections (Profile / Race view / Sound) separated
    by hairlines, with a sticky header (title + a real close button) so both
    stay reachable if the body scrolls. The panel is `max-height:
    calc(100vh - 76px)` with internal scrolling (sharing the site's thin
    scrollbar) instead of running off the bottom of a short viewport, and
    opens with a 130ms fade/slide that's dropped under
    `prefers-reduced-motion`.
  - **One row rhythm:** every setting is label + hint on the left, control on
    the right (`.settings-row`), or a full-width `.settings-field` for the two
    controls that need the width (name, track display). Hints sit under their
    label instead of being width-capped to 180px, so nothing wraps awkwardly.
  - **Whole-row toggling:** the three switch rows (`.settings-row-toggle`,
    each pointing at its switch via `data-switch`) forward a row click to
    their switch, so the label is a valid target rather than just the 40x22
    switch. Clicks landing on the switch itself are left alone so nothing
    toggles twice, and the forward uses `.click()` inside the real click
    handler, which preserves user activation - the sound toggle depends on
    that to unblock the AudioContext.
  - **Profile field:** name and avatar as one composite control (avatar button,
    input, live `n/20` counter) that lights up as a unit on focus. The avatar
    hands off to the existing emoji picker (closing Settings first, so the two
    popovers are never stacked) rather than duplicating it.
  - **Track display** options now carry a small diagram of what they do
    (stacked bars / one bar / an empty dashed slot), which says more at a
    glance than the labels alone; the loud solid-green active state became a
    quieter raised pill with green bars.
  - **Volume** is nested under the Sound cues toggle it depends on (indent +
    left rail) instead of sitting as a sibling row, shows its value as a "35%"
    readout, and the slider is custom-drawn so the filled portion is visible
    (`--pct`, written by `applySoundVolumeUi`).
  - **A11y:** all three switches and the three segmented buttons now keep
    `aria-checked` in sync (previously `role="switch"`/`radiogroup` with no
    state exposed at all), and every control has a `:focus-visible` ring.
  - A closing "Changes save automatically" line, since there's deliberately no
    Save button anywhere in the panel.
  - Verified with a headless-browser interaction pass (17 checks, zero console
    errors): gear/close/Escape/outside-click open and close; row clicks toggle
    exactly once and switch clicks don't double-fire; segmented selection
    drives `#leaderboard`'s mode; volume readout and fill track the slider;
    turning cues off dims and disables the volume row; the name counter tracks
    input and Enter saves through to the header label; the avatar opens the
    emoji picker with Settings closed; everything survives a reload; and the
    panel stays fully on-screen at a 560px-tall viewport.
- 2026-07-29: Follow-up fix to the above: the avatar in the Settings name field
  was vertically centered but not horizontally. Cause was the button's UA
  default `padding: 1px 6px`, which left an 18px-wide content box inside the
  30px button while the emoji glyph renders ~25px wide - so the glyph spilled
  out of the box that `place-items: center` was centering, landing ~4px right
  of true center. `padding: 0` lets the glyph fit, after which it centers
  properly (measured in-browser: 2.64px of gap on both sides, exactly equal).
  Then, per follow-up feedback, dropped the avatar's resting box (background +
  border) entirely: it's now just the glyph, with the hover highlight alone
  carrying the "this is clickable" signal, the same way the header's own emoji
  button reads. Centering is unaffected (re-measured: 2.64px left/right,
  6px top/bottom).
- 2026-07-30: Live track ordering (track-ordering.md), client-only. The tracks
  could previously only be sorted into placings once a race was over; there are
  now two optional ways to show live rank DURING one. New setting
  `trackOrder: "static" | "slide" | "swap"`, default `"static"` (exactly
  today's behaviour), persisted in `localStorage` as `typingRace.trackOrder`.
  Purely a display preference: no schema fields, no room messages, nothing the
  server hears about.
  - **One setting, not two toggles.** Slide and swap are two answers to the same
    question ("how do we show live rank?"), so "both on" has no meaning; a
    single three-way choice removes that state entirely.
  - **The ordering engine** (`orderByLivePosition`) is the part neither mode
    works without, not polish. It keeps one `displayOrder` array of sessionIds
    that persists across frames and moves SLOWLY: a racer must be more than
    `STICKY_CHARS` (5) ahead to take a place, and no swap happens within
    `SWAP_COOLDOWN_MS` (600) of the last one. Because the threshold is a
    strict margin, the reverse swap needs the same margin back the other way,
    and that dead zone is what stops two racers one character apart from
    trading places many times a second. Only ADJACENT entries ever swap and
    only one per update, so a racer climbing three places does it as three
    one-step moves - which is what keeps the movement readable.
    - The sticky distance is converted to progress units as
      `STICKY_CHARS / quote.length`, deliberately: short quotes have tighter
      finishes and need a proportionally wider quiet zone.
    - Finishers are pinned to the top in `place` order and never move again -
      a finished racer must never appear to be overtaken. A racer who leaves
      drops out and everything below shifts up; a racer who goes idle needs no
      handling at all, they simply stop progressing and drift down, which is
      correct.
    - Rebuilt from scratch per race, keyed on `roomId + quoteId` (a room switch
      starts its own quoteId sequence that could coincidentally match). The
      rebuild sorts by the real standings rather than blindly by join order:
      at a race start everyone is at 0 so the two are identical, but switching
      the setting ON mid-race then seeds correctly instead of making the viewer
      sit through a dozen catch-up swaps.
  - **Mode "slide":** the tracks move. Rows keep a fixed place in the DOM (join
    order) and are positioned by their rank with a `transform: translateY`,
    260ms ease - nothing is ever reparented out from under its own animation.
    The row pitch is measured from two rows' `offsetTop` rather than assumed,
    since both the row height and #leaderboard's gap come from CSS. Under
    `prefers-reduced-motion` this falls back to `static` outright.
  - **Mode "swap":** the tracks stand still and the racers move between them.
    This is the one structural change to `fillLeaderboard`: rows are normally
    keyed by sessionId (the row IS the racer), but in swap mode they're keyed
    by SLOT INDEX (the row is a position, and its occupant changes). Switching
    keying tears the rows down and rebuilds them (`useLeaderboardKeying`).
    Painting a row is split into `paintRowLabel` (name + avatar: cross-fades
    over 150ms when a slot changes hands, because a name that teleports reads
    as a glitch rather than an overtake) and `paintRowStats` (bar, wpm,
    classes: always instant - thanks to the sticky gap two racers only trade
    places about five characters apart, so the bar barely moves). The pending
    occupant is re-read when the fade completes, so a fade started 150ms ago
    lands on whoever holds the slot NOW. Reduced motion keeps the mode and
    drops the fade.
  - Applies **only** to the "All tracks" display and **only** while
    `phase === "racing"`: before that the join order stands, and the existing
    end-of-race `place` sort is untouched.
  - **Settings UI:** a "Live positions" segmented picker (Off / Slide / Swap)
    with its own SVG diagrams, nested under Track display using the same
    indent + left-rail idiom Volume already uses under Sound cues, since it
    depends on it the same way. It shares one nested slot with the Shared
    track's "Racer markers" picker: the slot swaps to whichever control applies
    to the current Track display and shows nothing under "Hidden" — see the
    2026-08-02 entry. (This superseded the earlier behaviour where the other
    modes dimmed Live positions in place.) The hint still says so when reduced
    motion is what's holding slide back, rather than silently doing nothing.
  - Verified with three suites, all driving the real code sliced out of
    index.html: 27 checks on the engine under a fake clock (the gap, the
    hysteresis both ways, the cooldown boundary at 599/600ms, one-swap-only,
    a three-place climb taking three cooldowns, quote length scaling the gap,
    finishers pinned by place, departures, idlers, per-race reset); 28 on the
    DOM wiring under a DOM shim (static vs slide DOM order, transform maths,
    slot re-keying, the cross-fade's timing and its re-read of the current
    occupant, reduced motion, slot count, and the results screen still
    rendering "#1 … (DNF)"); and 27 in two real browser tabs racing against
    the live server (four consecutive clean runs, zero console errors) -
    sliding one row at a time, holding still while neck and neck, swapping
    labels without moving rows, a finisher pinned at 100%, a closed tab
    closing the gap, and the settings group dimming/re-enabling.
- 2026-07-31: Step 6, mobile. Entirely client-side: no schema fields, no room
  messages, no server changes at all. The constraint driving every decision was
  that the DESKTOP layout must not move a pixel, so the whole thing hangs off
  one media query and a matching `matchMedia` in JS.
  - **The breakpoint** is `(max-width: 820px), (max-height: 520px) and
    (pointer: coarse)`. The second clause is for a phone held sideways: it's
    ~844px wide, so width alone would put it on the desktop layout with 390px
    of height to fit a two-column design into. `pointer: coarse` is what keeps
    a merely SHORT desktop window out of it - a mouse is never coarse. The
    identical string lives in both the stylesheet and `compactLayout`, and
    they have to stay in step because the JS half decides where the join
    button lives.
  - **The shape:** header / arena / a bottom action bar, with the 320px
    sidebar demoted to a sheet that slides up over the arena. The sheet is
    positioned inside `.layout` rather than against the viewport, so it can
    never cover the header (Settings and the avatar picker stay reachable
    while it's open), and it's translated rather than `display:none`d, so the
    chat's scroll position survives a close/open. `visibility` flips on a
    delay matched to the slide, so the panel is properly inert once off
    screen without the animation being cut short.
  - **#joinBtn is MOVED, not duplicated.** Join/Spectate is the one action
    that must never be a sheet away, so `syncCompactLayout()` relocates the
    element between the sidebar and the bottom bar. Moving the node keeps
    every listener and every `joinBtn`/`joinBtnLabel` reference in the file
    valid, so no other code knows the layout changed. The only structural
    markup change this needed was wrapping the sidebar's remaining contents
    in `.sidebar-scroll`; on desktop that wrapper just inherits the sidebar's
    own flex column and is a pass-through (verified by measurement - see
    below).
  - **The on-screen keyboard** is the real problem on a phone: it covers the
    bottom of the VISUAL viewport without shrinking the layout viewport, so a
    full-height shell ends up with its typing box behind the keys.
    `updateKeyboardInset()` reads the covered strip off `visualViewport` and
    publishes it as `--kb-inset`; the shell is sized
    `100dvh - var(--kb-inset)`, so the whole app reflows into the space that
    is actually visible. A browser that resizes the layout viewport instead
    reports ~0 and needs nothing (dvh already shrank), and a 120px floor keeps
    a URL bar sliding in and out from being mistaken for a keyboard. The body
    is `position: fixed` on top of that, so iOS can't scroll the page out from
    under the keyboard - the arena is the only thing that scrolls.
  - **Two separate questions, deliberately not conflated.** `compactLayout`
    asks "how big is the window"; `touchInput`
    (`(hover: none) and (pointer: coarse)`) asks "what is typing on this".
    Everything about LAYOUT keys off the first, everything about FOCUS off the
    second. Conflating them was a real bug, caught by the user after the first
    pass: the auto-focus skip was keyed to the breakpoint, so a PC user who
    narrowed their window lost auto-focus and had to click into the box by hand
    every time it reappeared after a countdown, which makes the game
    unplayable. A narrow desktop window has a real keyboard and must behave
    exactly as it does at full width; only a device where focusing cannot raise
    a keyboard takes the hands-off path. Four things hang off `touchInput`: the
    auto-focus skip, the "Tap to type" hint, tap-the-arena-to-focus, and the
    emoji search's auto-focus. A touchscreen laptop reports its mouse as the
    primary pointer and so correctly reads as non-touch.
  - **Typing on a touchscreen:**
    - No auto-focus. A phone only raises its keyboard for a real tap, so
      `render()`'s focus rule would produce a focused box with no keyboard
      behind it - and would suppress the "Tap to type" hint that is the only
      thing explaining that. The whole arena is the tap target, not just the
      43px box; a drag doesn't fire `click`, so this can't fight scrolling.
      `#tapHint` lives in its own `touchInput` media block rather than in the
      compact one, so a wide touch device (a tablet in landscape) still gets
      it; its offsets come from variables the compact block overrides, since
      the wrapper is padded there and bare otherwise.
    - **One tap per session, not per race.** No browser will open the
      on-screen keyboard without a real gesture, and a race starts on a SERVER
      event, so there is genuinely no way to raise it at that moment - the
      literal "pop the keyboard up when the race starts" cannot be built. What
      can be built is never letting it close: a blur is what dismisses the
      keyboard, and both hiding and disabling an element blur it. So for a
      racer on touch the box stays MOUNTED and ENABLED right through the
      results screen and the following countdown (`keyboardParked` in
      `render`), and the keyboard opened by the one tap after joining rides
      the whole loop. RESULTS_SECONDS is 3 and COUNTDOWN_SECONDS is 10, so
      that is a ~13 second gap held open, which is well worth not having to
      re-tap. Tapping Spectate still blurs and drops it, correctly.
    - Leaving the box enabled outside a live race means `disabled` no longer
      answers "may I type now", so two flags written by `render` do:
      `raceInputLive` and `raceInputArmed`. Three places read them - the
      `beforeinput` guard (blocks EVERY input type, not just insertions,
      because pre-typing the quote during a countdown must not carry into the
      race), `sendProgress` (belt and braces: IME composition and some
      paste/drop routes fire `input` without a cancellable `beforeinput`, and
      text left in the box would otherwise be sent on the first real keystroke
      and score most of a quote in one message), and the 150ms caret repaint
      (so no caret blinks on the quote during a countdown or results). On
      desktop all three are exactly equivalent to the old
      `!typeInput.disabled`, and `disabled` there is untouched.
    - The input is `margin-top: auto` + `position: sticky; bottom: 0`, which
      between them bottom-anchor it when the quote is short and pin it when
      the quote overflows. Either way it lands directly on top of the keys.
    - `keepCaretVisible()` scrolls the arena to follow the caret down a quote
      that's several screens tall on a phone. Gated to the compact layout: on
      desktop the caret is never out of view, and this must not introduce
      scrolling there.
    - `autocorrect`/`autocapitalize`/`spellcheck` are all off on the typing
      box: predictive text rewrites whole words behind the racer's back, which
      the per-character scoring reads as a burst of mistakes.
  - **iOS focus zoom**: Safari zooms the page in whenever a focused input is
    under 16px. Every focusable input (`#typeInput`, `#chatInput`,
    `#settingsUsername`, `#emojiSearch`) is held at 16px on compact layouts.
  - Smaller pieces: chat behind a closed sheet raises an unread dot on the
    toggle (a dot, not a count - which messages you missed is what opening it
    is for); the popovers become full-width fixed panels, and the emoji picker
    gains a close button since a screen-spanning popover leaves almost no
    "outside" to tap and a phone has no Escape key; the emoji search box no
    longer steals focus on open (the keyboard would cover the grid); the two
    outside-click handlers moved from `mousedown` to `pointerdown` (same
    moment for a mouse, native for a touchscreen); `overscroll-behavior` stops
    pull-to-refresh from reloading mid-race; and hover transforms are switched
    off under `(hover: none)`, where they stick after a tap and read as the
    element having jammed.
  - Verified in real mobile-emulated Chrome against the live server, 70 checks
    across three suites, zero console errors. 61 on layout and interaction (a
    390x844 phone, an 844x390 landscape phone, a 700x900 narrow DESKTOP window
    with a mouse, and a 1440x900 desktop, all in the same run): the shell's
    height, the relocated join button, the sheet
    opening/closing by toggle, scrim and Escape, no horizontal overflow at
    either phone orientation, the 16px input floor, both popovers fitting on
    screen, the tap hint appearing exactly when typing opens and clearing on
    focus, the caret staying in view through 90 characters, and the unread dot
    appearing and clearing - plus the desktop half asserting the mobile
    elements are all `display:none`, the sidebar is still a 320px column on
    the right edge, the quote is back at 20px, the input isn't sticky, and
    desktop auto-focus still works. The narrow-window case specifically pins
    the regression above: it confirms the compact layout IS active and the
    join button HAS moved, while auto-focus still fires, no tap hint appears,
    typing lands without clicking the box first, and focus is taken back on
    the next state patch exactly as it is at 1440px. 9 more on the keyboard:
    with `--kb-inset`
    driven to 336px the shell, action bar, typing box and chat input all sit
    above it and restore afterwards, and a phone tab racing against a desktop
    spectator typed a full quote to a server-computed 100% and ranked #1.
    Finally, a targeted check that `.sidebar-scroll` is a genuine no-op on
    desktop: measured 20 elements, removed the wrapper live, re-measured, and
    all 20 boxes were identical.
  - A fourth suite (23 checks) covers the keyboard hold specifically, driving
    TWO consecutive races off a single tap: the box is enabled and prompting
    before the race, the tap focuses it, pre-typing during the countdown lands
    nothing and registers no progress, focus survives into race 1, through the
    results screen (with no pointless prompt there), and into race 2 where
    typing lands immediately - then Spectate drops the box entirely. Its
    desktop half asserts the old behaviour is intact: box `disabled` before
    the race, auto-focus when it starts, and the box still HIDDEN on results.
- 2026-07-31: Mobile chat, four fixes from using it on a phone. All compact
  layout or touch only; the desktop sidebar is untouched and asserted so.
  1. **The log was down to about three messages** once the keyboard was up,
     because the sheet was still spending its height on the roster and the
     Switch Lobby row. Neither is any use while you're typing INTO the chat, so
     both now `display: none` while the chat field has focus
     (`.sidebar[data-composing="1"]`), handing the log the whole sheet: about
     190px back, roughly three messages to eleven. They return on blur. The
     blur side is deferred ~150ms, because sending a message can blur and
     re-focus in the same breath and letting the roster spring back in between
     was a visible lurch on every message.
     - Gated on TOUCH, in both the CSS and `setComposing`, NOT on the
       breakpoint. Shipped keyed to the breakpoint first and the user caught
       it: a PC user with a narrow window had their roster vanish the moment
       they clicked the chat box. The whole point is reclaiming room from a
       keyboard that physically covers the screen, and a machine with a real
       keyboard has none to reclaim however narrow its window is. Same mistake
       as the auto-focus one further up - `compactLayout` answers "how big is
       the window", `touchInput` answers "what is typing on this", and a
       keyboard-space concern is always the second question.
  2. **Sending dropped the keyboard**, costing a tap per message. Two causes,
     both fixed: tapping Send moved focus to the button (its `pointerdown`
     default is now declined, since a button doesn't need focus to be
     activated), and submitting a form drops the soft keyboard anyway (the
     handler now re-focuses the field SYNCHRONOUSLY, which keeps the submit's
     own user activation - the only thing that lets a keyboard stay up).
     Desktop is excluded: focus there is render()'s to hand back to the typing
     box mid-race, and taking it for the chat would change how sending behaves
     while racing.
  3. **The log showed its top when the keyboard opened.** A scroll position
     measured against the old, taller container leaves the newest messages off
     the bottom once it shrinks. Rather than enumerate everything that can
     resize it (keyboard, roster standing down, sheet opening, rotation), a
     `ResizeObserver` on the scroll container re-pins to the newest message on
     any size change. Compact only, and only when the reader was already near
     the bottom, so resizing while reading back through history leaves them
     where they were. `anchorChatToBottom()` defers a frame, since scrollHeight
     read before the reflow lands is the old number.
  4. **Join Race now closes the sheet** - it's covering the race the button is
     about. Both directions: joining wants the typing box in view, backing out
     wants the race you're now watching.
  - Verified with a 33-check suite across three viewports. On a 390x844 phone
    with a simulated 336px keyboard: composing hides both blocks and buys back
    real height, the log stays pinned through the keyboard opening and through
    sends, Send and Enter both send AND keep focus, the roster doesn't flicker
    back mid-send, Join closes the sheet and drops the keyboard, and everything
    is restored on reopen. On a 700x900 narrow desktop window (mouse), pinning
    the regression above: the compact layout IS active, but focusing the chat
    box leaves `data-composing` at 0 and both the roster and the Switch Lobby
    row stay exactly where they were, through sending as well. And at 1440x900,
    that neither block ever hides, chat still sends, and the sidebar survives
    Join.
- 2026-07-31: The quote is read through a fixed WINDOW of lines on compact
  layouts, instead of the arena scrolling to chase the caret. Reported case:
  five racers on "All tracks", keyboard up, long quote - about 1.5 lines of text
  were visible, and typing on scrolled the big WPM readout and the racer tracks
  off the top of the screen. Both are exactly what you want to see mid-race.
  - `#quoteWrap` becomes the clipping window and a new `#quoteScroll` slides
    inside it, carrying `#quote` and `#ghostLayer` TOGETHER so the ghost carets
    (positioned from measured character boxes) can't drift off the text.
    `updateQuoteWindow()` translates it by whole lines so the line being typed
    is the top one, clamped to the last full window so the final lines fill it
    rather than leaving the current line alone at the top. Losing the lines
    above costs nothing: the word lock means you can never go back into text
    you've already typed.
  - **Adaptive, not a fixed two lines.** The window is `flex: 1 1000 auto` with
    a `min-height` of two lines, so it takes whatever is left over - keyboard
    down, or fewer racers, simply shows more - and never drops below two. The
    huge shrink factor is deliberate: a deficit is split between flex items in
    proportion to (shrink x base size), and a merely larger factor still
    nibbled ~9px off the leaderboard and clipped a racer's row. Reading two
    lines instead of three is a better trade than losing a racer.
  - **Desktop was untouched at first, on purpose** - it has the height to show
    the whole quote and reading ahead is worth having. That held until the "All
    tracks" + big-WPM case could overflow a desktop arena too (see the
    2026-08-02 entry below), at which point desktop got the SAME window, but only
    when it has to: `grow 0` keeps the whole quote until the arena is genuinely
    too short, and only then does JS flip `data-windowed` on to clip and slide.
    A roomy desktop still shows the full quote with no clip or transform.
  - The compact spacing was re-tuned against the measured worst case (390x844,
    five racers, keyboard up: the arena content box is 387px and every pixel is
    spoken for), which is where the tighter track gap, label margin, status slot
    and WPM number size come from.
  - **Regression, shipped and then fixed same day (user-reported).** The first
    version gave `#leaderboard` `overflow-y: auto` as graceful degradation for
    very short phones. That was wrong twice over: the racer avatar is
    absolutely positioned and deliberately OVERHANGS both ends of its track, and
    per the CSS overflow spec setting overflow on one axis forces the other from
    `visible` to `auto` - so the avatar was clipped at 0% and 100% and the box
    grew a vertical scrollbar, then a horizontal one once a racer reached the
    end. `#leaderboard` is now `flex-shrink: 0` and never scrolls; the quote
    window above absorbs the squeeze down to its two-line floor, and in the
    genuinely impossible case (tiny phone, five racers, keyboard up) the arena
    scrolls, which is survivable in a way that a clipped racer is not.
    - The lesson worth keeping: any ancestor of `.racer-emoji`, `.shared-caret`
      or the ghost carets must keep `overflow: visible` on BOTH axes. They are
      all positioned to hang outside their box on purpose.
    - Guarded by an 11-check suite (clip-check) that asserts the leaderboard's
      computed overflow stays `visible` both ways, that the avatar measurably
      overhangs the track at 0% AND at 100%, and that neither the arena nor the
      page picks up a scrollbar in either state.
  - Known and accepted: with five racers and the keyboard up the leaderboard
    ends ~3px short of its natural height, so the fifth track clips slightly.
    Chasing that last 3px means over-fitting one emulated device - real phones
    differ in keyboard height, safe areas and font metrics - so the test asserts
    the contract that actually matters (no racer row is LOST, clip well under a
    row height) rather than a pixel-perfect fit.
  - Verified with a 27-check suite: the window clips, shows 2+ lines, starts
    unscrolled, keeps the caret inside it the whole way through a quote, pins
    the current line to the top row while scrolling, never runs past the last
    full window, and - the actual bug - the arena never scrolls at all and both
    the WPM readout and the tracks stay on screen from first keystroke to last.
    Plus a budget check at 390x844 and 375x667 with exactly five racer rows and
    the typing box present, and a desktop half proving none of it applies there.
- Harness note for whoever runs the mobile suites next: a second page in the
  same headless Chrome instance loses its websocket right after connecting, so
  the suites launch a separate browser per client rather than a second tab.
  This reproduces on the committed build with none of the mobile changes
  applied, so it is the test harness, not the app; two real tabs in a normal
  browser are unaffected.
- 2026-07-31 - Ghost lollipops were being sliced off at the start of
  each line. Same root cause as the clipped racer avatars, one box over: the
  quote window used `overflow: hidden`, which clips BOTH axes, and a ghost
  caret emoji is centred on its caret - so on a line's first character, sitting
  at x=0, 9 of its ~20px hung outside the box and vanished.
  - Padding could not buy the room back the way it did vertically: box-sizing
    is border-box and #quoteWrap is width:100%, so side padding would have
    shrunk the text and reflowed it instead of growing the box.
  - The window now clips with `clip-path: inset(0 calc(-1 * var(--quote-bleed)))`
    and `overflow: visible`. clip-path clips without touching layout, takes a
    per-side inset so the sides can opt out, and - unlike any overflow value -
    cannot turn the box into a scroll container, which is the trap that caused
    the avatar regression. The 14px bleed matches the arena's own side padding,
    so the overhang lands in space the arena already owns and nothing gains a
    horizontal scrollbar.
  - The bleed is unconditional, not gated on the ghost feature: #quote is
    pre-wrap specifically so a trailing space (and the cursor drawn on it) can
    hang past the right edge, which the old clip had been eating too.
  - The suite grew to 20 checks: a lollipop on the FIRST and the LAST character
    of lines 0, 1 and 2, measured against the clip REGION rather than the box,
    with a >=2px slack margin and a no-horizontal-scrollbar assertion each.
    Confirmed as a real guard by reverting to `overflow: hidden` and watching
    exactly the reported symptom come back (emoji left edge 5px, window left
    edge 14px - 9px gone) before restoring the fix.
  - quote-window rechecks that clipping still HAPPENS now that it is spelled
    differently: the clip-path insets are asserted to be 0 top/bottom and
    negative left/right, overflow is asserted `visible` on both axes, and text
    that has slid above the window is asserted un-hit-testable.
- 2026-07-31 - Ghost carets that land on the exact same character now sit
  directly on top of one another instead of stacking into a vertical tower. In
  renderGhostCarets same-index emojis are drawn at the same spot with no offset,
  so two racers sharing an emoji read as a single marker. Client-only,
  experimental block. The local player's caret is deliberately left as the plain
  box-shadow cursor with no emoji lollipop, so it is never part of the pile.
- 2026-07-31 - Connection stability overhaul, from a user report of frequent
  disconnects and a "reconnecting" state that then hangs forever with every
  button dead until a manual reload (hit while testing on 4 tabs; another player
  reported disconnects too). Root cause was the connection being tuned far too
  twitchy on both ends, so an ordinary blip cascaded into an unrecoverable UI:
  1. Server ping (app.config.ts) was `pingInterval: 1000, pingMaxRetries: 2`,
     i.e. a client terminated after only ~2s of silence. That had been chased
     down that low purely to clear an abruptly-closed incognito tab from the
     roster fast, but it killed healthy connections constantly - Render proxy
     jitter, flaky mobile, and especially a browser FREEZING a backgrounded tab
     (which suspends even protocol-level pong replies, so 3 of 4 test tabs kept
     getting dropped). Relaxed to `pingInterval: 5000, pingMaxRetries: 3` (~15s
     tolerance). The only cost is a beacon-less abrupt close (crash/incognito)
     lingering ~15s in the roster instead of ~3s; a graceful close/refresh still
     clears fast via the existing pagehide beacon.
  2. Server reconnect grace (RaceRoom.ts RECONNECTION_GRACE_SECONDS) for an
     abnormal close was 2s - shorter than the client SDK's own auto-reconnect
     backoff, so the server destroyed the session before the SDK's second retry
     and every retry afterward hit a corpse (the SDK sitting on "reconnecting"
     against a dead session for its full ~15 retries / ~55s was the hang). Bumped
     to 20s so the SDK can actually land a reconnect through a real blip. Clean
     closes still use the short UNLOAD_GRACE (1.5s), unchanged.
  3. Client self-heal (client/index.html). Even with (1)+(2), two cases still
     dead-ended: the SDK exhausting its retries, and a tab frozen for minutes
     (its grace long expired before you look at it again). Added
     `recoverConnection()`, which tears down the dead room and re-runs
     `connect()` (which tries the reconnect token first, then falls back to a
     fresh join). It's called from `onLeave` (SDK gave up) and from a new
     `visibilitychange` listener (refocusing a dropped tab re-joins immediately
     instead of waiting on doomed retries). A `recovering`/`connected`/
     `switching` guard keeps it from firing while a connection is healthy, mid-
     recovery, or mid-Switch-Lobby. Not yet verified live on Render; server
     type-checks clean and the reasoning is walked through above.
  4. Same-room reconnect (follow-up, same day). Recovering after a LONG absence
     (a tab slept for minutes) can't resume the session - the server cleaned it
     up when the 20s grace expired - so `connect()` used to fall straight to
     `joinOrCreate`, i.e. matchmaking, which could drop the returning player
     into a DIFFERENT room. Per user requirement (a reconnect must never
     silently move you to another lobby - only an explicit Switch Lobby should),
     `connect()` is now a 3-tier flow: (1) `client.reconnect(token)` resumes the
     exact session when the grace still holds it; (2) else
     `client.joinById(savedRoomId)` rejoins THE SAME room by id as a fresh
     spectator (new `ROOM_ID_KEY` in sessionStorage, kept current by
     attachRoom); (3) else `joinOrCreate` matchmaking, only when the old room is
     genuinely gone (disposed once empty, or merged away while you were out) or
     momentarily won't take you (locked mid-countdown / full). Net effect: you
     come back to the same lobby automatically whenever it still exists, with no
     refresh, and are only ever placed elsewhere when there's literally no room
     left to return to. Note this restores your ROOM, not your racer SEAT after
     a long absence: the seat/progress is only held for the 20s grace (holding a
     racer slot for minutes would block the cap), which is moot minutes later
     since that race is long over - you rejoin the same lobby as a spectator.
- 2026-07-31: Fixed the "Join Race button dead until reload" bug (reported
  after opening the site in several tabs; hit ~2 of 4). Root cause was
  identity collision across DUPLICATED tabs: `myClientId`, the reconnect
  token, and roomId all live in sessionStorage, which is per-tab for a
  genuinely new tab but COPIED into a tab opened by duplicating another
  (Chrome "Duplicate tab", middle/Ctrl-clicking a link to the page,
  window.open). A duplicated tab thus inherited the original's clientId,
  joined the same room, and tripped RaceRoom.onJoin's clientId dedup, which
  CONSENTED-kicked the ORIGINAL session -> its onLeave disabled the Join
  button and recoverConnection rejoined with the same id, ping-ponging the
  kick between the two tabs until a reload made one the clear winner. Fix is
  client-only: `claimTabIdentity()` (runs before connect()) takes an exclusive
  Web Lock on the clientId; a duplicated tab can't get it (the original holds
  it for its lifetime), so it mints a fresh clientId and drops the inherited
  reconnect token (the original tab's session secret) before connecting -
  roomId is kept so the duplicate still lands in the same lobby. No server or
  schema change. Verified the client script still parses; the lock logic was
  reasoned through (no browser automation in this environment).
- 2026-07-31: Fixed the Join button loading into the WRONG layout container
  (reported separately from, and after, the duplicated-tab clientId fix
  above): sometimes it sat in the desktop sidebar while the phone/compact
  layout was active (so it was hidden off-screen in the sidebar sheet), or in
  the hidden bottom bar while the desktop layout was active (so it was
  invisible). The button is a single element moved between #mobileBar
  (compact) and .sidebar (desktop) by syncCompactLayout(), driven by the
  `compactLayout` media query. Root cause: syncCompactLayout()'s one-time
  init read of `matchMedia().matches` can be stale (the first synchronous
  read can predate the browser's final viewport and then self-correct WITHOUT
  firing a `change` event), so the button was placed once against a wrong
  value and never reconciled until an actual breakpoint crossing. Fix
  (client-only): extracted the reparenting into a small idempotent,
  side-effect-free `placeJoinButton()` (no sheet reset, unlike
  syncCompactLayout) and now re-run it on `resize`, `orientationchange`,
  `pageshow`, and a post-load `requestAnimationFrame`, so a stale initial
  read self-heals the instant any of those fires. No server or schema change.
- 2026-08-01: Fixed the compact-layout quote window (client-only, mobile only)
  reported broken with the tightest real case in mind (5 racers, "All tracks",
  keyboard up, live carets on). Two independent defects, both found by
  screenshotting the real client under Chrome mobile emulation via CDP:
  1. The line that just scrolled off the top of the window painted straight
     over the race tracks above it, and the window read as ~1.5 lines instead
     of two. Root cause: the window clipped VERTICALLY with
     `overflow: visible; clip-path: inset(0 ...)`, but `clip-path` does not clip
     a descendant that paints on its own compositing layer, and #quoteScroll is
     exactly that (it carries `will-change: transform` for the slide). So the
     clip silently did nothing and the whole outgoing line leaked upward. Fixed
     by switching to a real overflow clip: `overflow-x: visible; overflow-y:
     clip`. `clip` (unlike `hidden`) does NOT force the other axis to `auto`, so
     the box still lets the ghost lollipops and the pre-wrap trailing space hang
     past the sides without becoming a scroll container, AND a real overflow
     clip DOES clip composited descendants, which is the fix.
  2. Even with clipping fixed, with live carets ON a thin sliver of the
     finished line still showed at the very top: the --ghost-room band (the
     padding that reserves room for the CURRENT top line's lollipop) is inside
     the clip, so the outgoing line's top edge poked into it. Fixed by covering
     that band's text with an opaque strip (#quoteTopMask, matches the arena
     background) while keeping the lollipop visible above it. That required the
     ghost carets to move into their own scroller (#ghostScroll) translated in
     lock-step with #quoteScroll, so the mask can sit BETWEEN the text and the
     lollipops in the stacking order (a single shared scroller is its own
     stacking context via will-change, so a sibling mask can't get between its
     children). #ghostScroll shares #quote's origin, so the measured ghost-caret
     positions are unchanged. Verified by screenshot across: mobile carets-off
     (clean 2 lines, finished line gone, no track overlap), mobile carets-on
     (sliver masked), mobile carets-on with a second racer (ghost caret still
     aligns and paints over the band), and desktop with a second racer (ghost
     lollipop still lands exactly on the right character, i.e. the #ghostLayer
     move introduced no coordinate regression). No server or schema change.
- 2026-08-01: Follow-up to the quote-window fix, from playing it on a phone: an
  uncorrected mistake could scroll off the top and hide. The window anchored on
  the CARET's line, but the error-tail cap lets you type ~15 chars past a
  mistake (about half a line) before it blocks, so the caret can cross onto the
  next line while the mistake sits on the line that just scrolled away. Fixed by
  anchoring updateQuoteWindow on committed.length (the START of the still-
  editable input box) instead of the caret: everything you can still act on -
  including the mistake - lives in that box, which begins exactly there, so the
  mistake's line is always the top visible one. The editable run is only ever
  about a line and a half (the cap keeps it from growing further), so the caret
  stays in view just below. In ordinary typing committed.length is on the
  caret's own line, so the view is unchanged; it only diverges to show the
  earlier line once the box has actually spilled onto the next one, which is
  exactly when you want it. Verified by screenshot: a typo near a line end stays
  on the top line while the caret sits a line below it; normal typing is
  unchanged. Client-only. (Deferred, per user: making the 2nd line always FULLY
  visible / an adaptive 2-or-3 line window - would need reclaiming the ~22px
  lollipop band or trading track/WPM space; not done yet.)
- 2026-08-01: Right-sized the ghost-lollipop band (--ghost-room) from 22px to
  12px, reclaiming ~10px of vertical reading space on mobile when live carets
  are on. The band reserves room above the top visible line for that line's
  caret-lollipop; once #quoteTopMask started covering it (see the earlier
  entry), any excess band height was just dead space. Measured the actual need:
  a 15px lollipop protrudes only ~7px above its line box, so 12px holds it fully
  with a couple px of slack for phones that render emoji a touch larger than
  desktop Chrome (where the 7px was measured). Verified by screenshot: with a
  second racer whose ghost caret lands on the TOP visible line, the lollipop is
  fully visible, clear of the tracks above, and covers no text; the tight
  two-line view is correspondingly more compact. This is the "reclaim the band"
  half of the deferred item above; a fully adaptive 2-or-3-line window is still
  open. Client-only.
- 2026-08-01: Admin bot testing tool (dev tooling, orthogonal to the gameplay
  roadmap - no new roadmap step). Lets the site owner populate a lobby with
  simulated players to see how the layout/leaderboard/race loop behave with a
  full field, testable on the live site without recruiting real people.
  - Server-side bots (chosen over client-side extra connections so the feature
    can be genuinely gated server-side and stays true to the "server is
    authoritative" rule). Bots are ordinary synced `Player` entries, so they
    appear and behave like real players to everyone in the room; all bot
    bookkeeping (`botSessions`, `botSim`, `botTicker`, `nextBotId`) is
    ephemeral server-only state per the state-minimalism rule - NO RaceState
    schema change. See RaceRoom's `spawnBots`/`clearBots` handlers,
    `makeBotPlayer`/`registerBot`/`removeBot`, and `tickBots`.
  - Gating: `ADMIN_KEY` (env var; unset = feature off, the safe default). Every
    bot message must carry a `key` equal to it, so knowing the message names
    isn't enough. Client unlocks its hidden panel with `?admin=<key>` (stored
    in localStorage, stripped from the URL); the panel is `display:none` for
    everyone else, so a normal visitor's page is unchanged. On Render the key is
    set as a service env var; locally `$env:ADMIN_KEY="..."` (PowerShell) /
    `ADMIN_KEY=... npm start`.
  - Behavior: the panel sets racer count, spectator count, and average WPM.
    Racer bots take real racer slots via the same logic as a real opt-in
    (`acceptsNewRacers()`/`countCommittedSlots()`), so more than MAX_RACERS
    racers correctly overflow to the waitlist - surfaced back in the panel's
    ack ("5 racing, 3 waitlisted"). `tickBots` (a 200ms ticker started in
    `startRace`, cleared with the other timers) advances each racing bot's
    correct-char count purely as a function of elapsed race time and its own
    jittered target wpm, feeding progress/wpm and the same finish/place/endRace
    path `typeProgress` uses. Bots are excluded from `tickRace`'s AFK sweep
    (they have no real activity) and persist across races, so a spawned field
    keeps racing round after round until cleared. A room holding bots refuses to
    merge itself away (`attemptMerge` early-returns), since a socketless bot
    can't follow a redirect - which keeps the test field intact between races.
  - Verified with a scripted `@colyseus/sdk` client against a local server
    (temporary dev install, not committed): a wrong/missing key is rejected with
    no state change; 3 racers + 2 spectators @ 80 wpm start a countdown, race
    with smoothly advancing progress and wpm converging near target, and are NOT
    AFK-kicked over a 12s+ race; 8 racers land as 5 racing + 3 waitlisted (cap
    honored and reported); high-wpm racers finish, get placed, show results, and
    the room loops into a second race off the persisted field; clear removes
    every bot and settles back to "waiting".
- 2026-08-01: Adaptive sidebar density (client-only, desktop column). The
  roster is fixed-size in the flex column and the chat takes the leftover, so a
  crowded lobby - or the user zooming the page in, which shrinks the viewport in
  CSS pixels - could push the chat off the bottom (reported: at 125% zoom with a
  full field the chat was already gone). `syncSidebarDensity()` now measures the
  actual leftover chat height and steps the roster down through ordered tiers
  until the chat clears a floor (`CHAT_MIN_HEIGHT`, 160px): the Watching list
  shrinks 3→2 rows, then collapses to just its "Watching N" header count, then
  the queue trims 2→1 rows and finally drops out entirely (its state still reads
  off the join button - "Leave Race Queue" and the "#N" position badge). It
  picks the roomiest tier the chat can afford, so nothing hides until it must.
  Spectator caps are driven by `data-density` on `.roster` in CSS; the queue's
  visible count / drop is driven by `waitlistVisible`/`waitlistCollapsed` read
  in `fillWaitlist`. Re-fit on window resize (rAF-coalesced; zoom fires resize),
  on breakpoint change, and from `render()` guarded on the racer/queue/spectator
  headcounts so the several-per-second race patches don't reflow for no change.
  The compact sheet scrolls its own roster, so it's held at tier 0.
- 2026-08-01: Extended the adaptive density to the compact (mobile) sheet too.
  There the roster is a capped scroller (`max-height: 42%`) and the chat below
  takes the leftover, so the chat was never starved - but a crowded lobby turned
  the roster into a cramped nested scroll (the Watching list scrolling inside
  the roster scrolling inside the sheet) and the reclaimable space never reached
  the chat. `syncSidebarDensity` now runs on compact as well, with a per-layout
  stop condition (`densityFits`): desktop still measures the chat panel against
  CHAT_MIN_HEIGHT; compact instead steps the roster down until it fits its cap
  WITHOUT scrolling (`rosterEl.scrollHeight <= clientHeight`). Because the cap is
  a max and the roster is content-sized, a collapsed Watching list / trimmed
  queue both de-clutters the roster and hands the height it stops using to the
  chat (which grows past 58%). Same tier ladder and CSS (`data-density`) as
  desktop. Also re-fit from `setComposing(false)`, since the roster is
  `display:none` while the chat input is focused and can't be measured then.
- 2026-08-01: Added a centered prompt inside the typing box (`#startHint`,
  client-only). Before the race is live for a racer (box shown but inert -
  "waiting"/"countdown") it reads a calm, muted "Type the text above as soon as
  the race starts!"; once racing goes live and the racer sits idle past
  `NO_START_NOTICE_MS` (5s) with nothing typed, it swaps to an amber, blinking
  "Start typing the text above!" (reuses the `notice-blink` keyframe - flashes a
  few times, then holds static until the first keystroke). Driven by
  `refreshStartHint()`/`setStartHint()`: the 5s is armed off a timer set when
  the race goes live (an idle racer fires no input events), and the prompt
  clears from `sendProgress` on the first keystroke. It stands down whenever the
  touch "Tap to type" hint owns the box, so the two never stack in the centered
  slot. No background (the empty box has nothing to mask), so the focus outline
  stays visible through the blink; a compact-layout inset override aligns it to
  the input's center rather than the padded wrapper's, mirroring `#errorNotice`.
- 2026-08-01: Themes (client-only, cosmetic). Added an "Appearance > Theme"
  picker to the Settings modal (a two-option segmented control, same idiom as
  the track pickers) and a first alternate theme, "Bubblegum": a bright, cute,
  candy-colored light skin aimed at a younger/casual audience (vibrant pastel
  gradients, rounded/playful system type, emoji accents, pink+grape+mint
  accents). "Midnight" is the original dark look and stays the default.
  Architecture: a theme is just a `data-theme` value on `<html>`, and every
  Bubblegum rule is scoped under `html[data-theme="cute"]`, so the whole thing
  is purely additive - the default look renders from the untouched base rules
  when the attribute is absent (the "midnight = no attribute" convention). The
  choice is persisted in `localStorage` under `typingRace.theme` and applied two
  ways: the main script's `applyThemeUi()` sets/clears the attribute live when
  you pick, and a tiny inline `<head>` script re-applies the saved value before
  first paint so a reload never flashes the wrong palette. No schema fields, no
  room messages - the server never hears about it. Adding another theme is a new
  `data-theme` value + its own scoped block; nothing else needs to change.
  Verified statically (CSS braces balance; ~147 scoped rules; picker markup
  nests cleanly; JS mirrors the existing toggle conventions) - this environment
  has no working browser automation for a visual pass.
- 2026-08-01: Pivoted the alternate theme from the cute "Bubblegum" skin to a
  plain "Light" mode, per user decision: a heavy re-vibe (playful fonts,
  gradients, emoji accents, per-surface backgrounds) is far more to maintain and
  was the source of the layout bugs it hit (popover stacking via the header's
  backdrop-filter; the input-box rectangles from backgrounding the wrapper),
  whereas a color-only theme stays coherent and robust for nearly free. Light is
  now the dark theme's exact structure recolored: the slate palette flipped from
  dark-on-near-black to dark-on-near-white (all values kept in `--l-*` vars for
  legibility), the green accent left unchanged in both themes, and no new fonts,
  gradients, shadows, or decorative accents. Theme values renamed for clarity:
  default is now `dark` (still the absence of a `data-theme` attribute) and the
  alternate is `light`; the picker reads "Dark"/"Light" (🌙/☀️). Everything else
  about the mechanism is unchanged (localStorage `typingRace.theme`, the inline
  <head> anti-flash script, `applyThemeUi()` setting/clearing the attribute). A
  previously-saved "cute" value falls back to the default gracefully (not in the
  THEMES allowlist). Verified statically (braces balance; no stale
  cute/midnight/`--c-` refs remain). Adding more themes is still just a new
  `data-theme` value + scoped block - and now, ideally, a color-only one.

- 2026-08-01: Re-skinned both themes off the generic slate+green look ("De-AI"
  recolor), per user request. Two levers only - colors and a header font -
  corners/structure left untouched. Palette is now **warm paper + terracotta**:
  the dark theme's slate neutrals became a warm espresso/brown ramp (page
  `#0b1120`->`#16130d`, ink `#e2e8f0`->`#ece4d6`, lines `#1e293b`->`#33291d`,
  etc.), and the bright green brand accent `#22c55e` became terracotta
  `#e2603f` (wordmark, primary buttons, switches, progress fills, favicon
  gradient). Semantic colors were kept legible and distinct: "correct" text
  shifted green->warm sage (`#86efac`->`#a7c585`), errors stay red (`#f87171`),
  and the cool cyan "you/cursor/finished" accent (`#7dd3fc`) was retuned to a
  teal (`#5ec9c2`) that complements terracotta. Light mode's `--l-*` vars were
  rewritten to a cream/beige-on-warm-brown palette with the same terracotta
  accent and teal cursor. Font: added Space Mono (Google Fonts) as `--font-head`
  and applied it to true headers only - the wordmark, sidebar section headers,
  and the Settings panel `h3` - so the app reads as its own brand while body/UI
  text stay on the system sans stack; degrades to platform monospace offline.
  Implementation was a scoped find/replace: the light `--l-*` block was
  rewritten first to clear the five slate hexes it shared with the dark base
  (`#1e293b`/`#64748b`/`#94a3b8`/`#e2e8f0`/`#334155`), after which global
  hex swaps on the dark base were collision-free. Verified: no stale old hexes
  remain and the key surfaces resolve to the new palette.

- 2026-08-01: Compact bottom sheet gained a HEIGHT-gated two-view split.
  Reported bug: at high browser zoom (~200%+) the layout crosses the 820px
  width breakpoint into the compact sheet, which stacks the roster (capped 42%)
  above the chat and splits the sheet's height between them - and on a sheet
  only a couple hundred px tall that left the chat log with barely a line, so
  chat looked empty. Key correction over the first pass: the stacked sheet is
  RIGHT whenever it has the height (a portrait phone, or a narrow desktop window
  zoomed *out* to 67% - compact on width but tall), so the split must be gated
  on the sheet being genuinely SHORT, not on being compact. New
  `twoViewSheet` media query `(max-width:820px) and (max-height:560px),
  (max-height:520px) and (pointer:coarse)` - duplicated verbatim in CSS and JS -
  drives it. When it matches, the sheet becomes two full-height views tracked by
  `data-sheet-view` on `.sidebar`: **chat** (default) shows only the log;
  **players** shows the roster scrolling as one list with the Watching group
  collapsed to just its header count. **Switch Lobby now lives in an
  always-visible top row** (`.lobby-row`) above BOTH views, no longer buried in
  the players view. The toggle `#sheetViewToggle` is an **icon-only** button
  (labels dropped) pinned to the right of that row, anchored by
  `.lobby-row{position:relative}`; its icon names the destination (people icon
  while chat shows, chat bubble while roster shows). Below 560px sits under
  common portrait-phone heights (iPhone SE 667), so phones keep the stacked
  sheet - the split is reached in practice only via zoom or a landscape phone.
  Desktop and the tall/stacked compact sheet are untouched: the toggle is
  `display:none` outside the short-sheet query and the split rules live inside
  it. `syncSidebarDensity` short-circuits to the roomiest tier only when
  `twoViewSheet` matches (roster owns its view); the tier search still runs on
  desktop AND on the stacked compact sheet. Each fresh sheet-open, and any cross
  of the short threshold, resets to chat. Unread chat dots the toggle when the
  open short sheet is parked on players. Verified: both embedded scripts pass
  `node --check`.

- 2026-08-01: Full-screen overlay for extreme zoom (~300%+), plus a11y. At that
  zoom even the two-view sheet (which starts 30px below the header and stops
  above the bottom bar) left the chat with no room. New `fullSheet` tier
  `(max-width:820px) and (max-height:430px), (max-height:430px) and
  (pointer:coarse)` (mirrored CSS "TINY SHEET" block + JS) lifts the OPEN sheet
  to `position:fixed; top:0; bottom:var(--kb-inset,0)` at `z-index:70`, so it
  covers the header and the bottom bar and hands the whole viewport (bar the
  on-screen keyboard) to the chat/roster. Because that hides every existing
  dismiss control (bottom-bar toggle, scrim), the overlay becomes a real modal
  **dialog**: an in-sheet Close button `#sheetClose` (X, pinned opposite the
  view toggle on the always-visible top row) appears, and `syncSheetModality()`
  sets `role=dialog`/`aria-modal`/`aria-label` on `.sidebar`, moves focus in on
  open, restores it to the opener (fallback: bottom-bar toggle) on close, and a
  document-level Tab handler traps focus inside while modal. Escape already
  closed the sheet and still does. The dialog treatment is applied ONLY at the
  full-screen tier (elsewhere the sheet deliberately isn't modal - the bottom
  bar's Join/toggle stay usable), and is toggled live when zoom crosses the
  threshold with the sheet open (the `fullSheet` change listener). Grab handle
  and scrim are dropped at this tier. All new controls are `display:none`
  outside their tiers, so desktop and the taller sheets are untouched. Verified
  with headless-Chrome screenshots (full-screen chat + players, and a desktop
  no-regression pass) and `node --check`.

- 2026-08-01: Full-screen tier tightened for very narrow, heavily-zoomed
  screens. Two fixes, both scoped to the "TINY SHEET" query: (1) the centered
  "Switch Lobby" text button grew wide enough to run under the Close and
  view-toggle buttons pinned at the row's edges, so at this tier it collapses to
  the same 34px icon button (a swap/arrows glyph) - the text label lives in a
  `.switch-lobby-text` span that's hidden here, with `aria-label="Switch Lobby"`
  on the button keeping its accessible name stable. (2) The chat Send button is
  dropped (`#chatForm .btn-send{display:none}`) so the input spans full width;
  Enter still submits, and `enterkeyhint="send"` makes the on-screen keyboard's
  action key read "Send". Everything reverts above the tier (text label back,
  Send button back). Verified with headless screenshots at ~300px width (three
  evenly-spaced top-row icons, full-width input) and `node --check`.

- 2026-08-01: Race bottom bar reworked to REUSE the mobile bar for exact
  geometry. Feedback: the merged input should sit in the Join button's exact
  slot (it was a bit narrower and vertically shifted), the chat toggle should
  stay OUTSIDE next to it (only Leave inside), and the start-hint wasn't
  shrinking. Change of approach: instead of hiding #mobileBar and restyling the
  arena's #inputWrap as the bar, `placeInputBar()` now MOVES #inputWrap into
  #mobileBar (before #lobbyToggle) and hides #joinBtn, so the input literally
  takes the button's flex slot (`flex:1; max-width:460`) with the chat toggle
  beside it - identical width and position. Only #raceLeaveBtn stays inside the
  input (right-aligned, 8px in from the border); chat is the existing
  #lobbyToggle again (so its unread dot needs no mirroring - that code was
  removed, as was #raceChatBtn). Because a DOM move blurs a focused input, the
  trigger switched from the keyboard-aware visual height to a LAYOUT media query
  `shortLayout = (max-height:560px)`: it doesn't flip when the on-screen keyboard
  opens (only the visual viewport shrinks then), so the move only happens on a
  real layout change or when the racer joins - both keyboard-down. On desktop
  (no keyboard) behaviour is unchanged. The narrow tier now drops #lobbyToggle
  (chat) rather than a second in-input icon. Start-hint: dropped the width
  media-query guess for a real overflow MEASUREMENT - `setStartHint` writes the
  full line, and if `scrollWidth > clientWidth` swaps to a short one marked
  `data-fit="short"` (which left-aligns); re-measured on render and resize.
  Verified: getBoundingClientRect (input in the bar at the button's slot, Leave
  8px inside its right border, chat toggle outside), a headless test that
  `scrollWidth>clientWidth` detects overflow for centred nowrap text, and `node
  --check`. NOTE (unchanged): the on-device keyboard-focus-across-move can't be
  headless-tested - but the move is now keyboard-down by construction.

- 2026-08-01: "All tracks" auto-falls-back to the shared track on a short arena.
  The per-racer "All tracks" view needs a row of height per racer; at extreme
  zoom, or with a phone keyboard covering the arena, they don't fit and get
  squeezed off - so "All tracks doesn't make sense if you can't see the tracks
  anyway" (user). Added a SPACE OVERRIDE: `effectiveTrackMode()` returns the
  user's `trackMode` normally but downgrades `"default"` -> `"shared"` while
  `lowTrackHeight` is set (`"shared"`/`"hidden"` are already compact and are
  left alone). It is display-only - `trackMode`/localStorage are never written,
  the Settings picker still shows the real choice, and full tracks return the
  instant there's room. `tracksTooTall(count)` decides by MEASURING the live
  layout: arena `clientHeight` vs `count * perTrack + statusSlot + inputWrap +
  two quote lines`, where `perTrack` is learned from a real leaderboard render
  (`scrollHeight/count`, falling back to a per-layout constant, reset on a
  compact<->desktop cross). render() recomputes it each frame and reads the
  effective mode for the arena display AND for whether wpm/rank stats move to
  the sidebar (they do when the arena shows the shared bar); a resize/zoom/
  keyboard change with no state of its own calls `refreshTrackFit()`, which
  re-renders only if the override flipped. `applyTrackModeUi` sets
  `leaderboard.dataset.mode` from the effective mode but keeps the picker's
  active button on the raw `trackMode`. Verified by measuring the real arena at
  several heights (tall -> 5 tracks/default; short & tiny -> shared) plus
  screenshots and `node --check`.

- 2026-08-01: The typing input becomes the compact bottom bar when space is
  tight ("race bottom bar"). Before, a racer on a short/keyboard-up phone had
  TWO stacked bottom rows: the typing input (sticky at the arena bottom) AND the
  mobile action bar (Join/Spectate + chat toggle) below it. Now, when the
  racer's input is showing AND vertical space is tight, the input row IS the
  bottom bar: `#mobileBar` stands down and its jobs move into the input row as
  small icons pinned right - a chat toggle and a leave/spectate (eye) button.
  CRUCIAL constraint: the `#typeInput` element is NEVER reparented (moving a
  focused input blurs it and drops the on-screen keyboard - the whole thing the
  keyboardParked logic protects); only CSS + a `<html data-race-bar>` flag
  change, so merging/un-merging mid-race is safe. `applyBottomBar()` sets the
  flag when `compactLayout && raceInputShowing && availH <= 560`, where availH is
  the KEYBOARD-AWARE `visualViewport.height` (tight space usually IS the keyboard
  covering half the screen); it's recomputed in render() and on every viewport/
  resize/keyboard event. Icons: `#raceLeaveBtn` sends `setStatus{racing:false}`
  (same as the Join/Spectate button's back-out); `#raceChatBtn` opens the sheet
  and mirrors the unread dot (`#raceChatUnread`). A further `@media (max-width:
  380px)` tier drops the chat icon so leave/spectate alone takes the row's end -
  the one control that must survive. The input's right padding and the
  error/start notices re-inset by `--bar-actions-w` so nothing paints over the
  icons. All new bits are `display:none` off-tier, so desktop and the normal
  (untight) compact bottom bar are unchanged. Verified with screenshots (merged
  two-icon, merged narrow one-icon, and the unchanged two-row state) + `node
  --check`. NOTE: on-device keyboard behavior (the input keeping focus across a
  merge) can't be exercised headlessly - worth a real-device check.

- 2026-08-01: Race-bottom-bar polish. (1) The merged input no longer spans full
  width on wide compact screens: it's capped `max-width:460px` and centred, so
  it matches the Join button it replaces (that button was `flex:1` capped 460) -
  the wrapper bg is the arena's own `#16130d`, so only the bordered input shows.
  (2) Icon order flipped to Leave-then-Chat (Leave is the one kept when the
  narrow tier drops Chat), and the cluster is inset from the input's right border
  (`right:22px`) for padding inside the box. (3) The leave glyph is now a
  log-out/exit arrow, not an eye (which didn't read as "stop racing"); aria-label
  "Leave race". (4) The start-hint prompt overflowed a narrow box: `startHintText`
  now returns a short wording ("Get ready to type…" / "Start typing!") under a
  `(max-width:480px)` matchMedia (re-applied on its `change` since the mode is
  unchanged), and the CSS left-aligns it there instead of centring a clipped
  line. Verified with screenshots (wide centred bar + full hint; narrow one-icon
  bar + short left-aligned hint) and `node --check`.

- 2026-08-01: Touch devices now ALWAYS merge the typing input into the bottom
  bar, regardless of layout height. Reported from real-device testing: a phone
  joins a race with plenty of vertical room, so the height gate (`shortLayout`,
  `max-height:560px`) left it in the tall two-row shape - but then the on-screen
  keyboard opens and eats most of the screen. That keyboard is a VISUAL-viewport
  change and never trips the LAYOUT-height media query the merge keys off (kept as
  layout height on purpose - see below), so the phone stayed stuck with the
  separate input and almost no room. Fix is one line in `placeInputBar()`: `merged
  = compactLayout && raceInputShowing && (shortLayout.matches || touchInput.matches)`.
  Safe because the DOM-move-blurs-the-input hazard the height gate guards against
  doesn't arise on touch: `raceInputShowing` only flips on join/leave (keyboard
  down) and `touchInput` never changes, so the merged state is constant for a whole
  racing session and never moves the input mid-typing - it's actually MORE stable
  than the height gate (a phone rotation no longer toggles it). CSS needed no
  change: the `html[data-race-bar="1"]` rules already live inside the compact
  media query and gate only on the flag, not on height. `node --check` clean;
  worth a real-device confirm that the keyboard stays up across the merge.

- 2026-08-01: Very short viewports now hide the header DURING a race for an
  active racer, when the race can't otherwise fit without scrolling. Reported
  from real-device testing: on a phone the second quote line was clipped after
  the countdown until you scrolled down a little. New `refreshRaceChrome()`
  (client) sets `body[data-race-fs="1"]` (CSS: `header { display:none }`) only
  when `compactLayout` matches, the phase is `racing`/`countdown`, THIS client
  is racing, and no settings/emoji popover is open (those hang off the header).
  The fit test is deliberately "would the essential content - status readout,
  shared track, two-line quote, WPM - fit WITH the header shown", not "does it
  fit now", so it can't oscillate: hiding the header grows the arena, which
  would otherwise make it fit and demand the header back next tick. The quote
  window is the only arena block that flexes; every other is fixed. So the
  minimum content height = `arena.scrollHeight - (quoteWrap.offsetHeight -
  quoteFloor)`, a value stable across header visibility, compared against
  `arena.clientHeight - (headerHidden ? shownHeaderH : 0)`. Called from
  `render()`'s tail, `updateKeyboardInset()` (the keyboard is what crushes the
  arena), the resize rAF, and the popover open/close handlers. `shownHeaderH`
  is cached whenever the header is on screen so the compare still works once
  it's hidden. `node --check` clean; worth a real-device confirm on the phone
  that first showed the clipped second line.

- 2026-08-01: Admin Testing panel gained a "Disable AFK kick" switch. During
  testing you often want to sit in a race and watch it play out without being
  auto-moved to spectating after INACTIVITY_TIMEOUT_MS. New admin-gated
  `setAfkKick` message (RaceRoom) sets a server-only `afkKickDisabled` flag;
  `tickRace()`'s inactivity sweep early-returns per racer when it's set, so WPM
  still ticks/decays but nobody is kicked. Flag is per-room and off by default
  (safe), gated by the same `isAdmin`/ADMIN_KEY check and acked on the existing
  `botResult` channel. Client stores the preference in localStorage and, because
  a fresh room always starts with the kick enabled, `attachRoom()` re-pushes it
  after every connect / Switch Lobby / merge (`reapplyAdminAfk`). The toggle is
  inside the already-admin-only Testing group, so an ordinary visitor never sees
  it. `tsc --noEmit` clean; client scripts parse clean.

- 2026-08-01: Quote window now only ever shows WHOLE lines on the compact
  layout. `#quoteWrap` takes whatever height flex leaves it (`flex: 1 1000
  auto`), which is almost never an exact multiple of the line box, so the
  bottom line was being clipped mid-glyph by `overflow-y: clip` - a partial,
  cut-off line whose height varied with the viewport. `updateQuoteWindow()`
  already computes `visible = floor(innerH / lineH)` (the number of full lines
  that fit) for the scroll math; it now also caps `quoteWrap.style.maxHeight`
  at `visible * lineH + padY`, pushing the partial line out of the clip box
  entirely so every visible line is complete. The cap is cleared and re-read
  each call (and on the desktop / no-span early returns) so the window is
  always measured at its natural flex height before being re-snapped, and
  `updateQuoteWindow()` was added to the resize rAF so a bare height change
  (no keystroke or keyboard toggle) re-snaps too. The freed sub-line slack
  falls to the input bar's `margin-top:auto`, so the input stays pinned to the
  bottom. Client scripts parse clean; worth a real-device confirm across a few
  viewport heights.

- 2026-08-02: Fixed a transient shared-track flash at each race boundary on the
  compact layout with "All tracks" selected. `refreshRaceChrome()`'s in-race
  test now also treats `"finished"` (the results screen) as in-race, so a racer
  (status stays `"racing"` through results - see `endRace`) keeps the header
  hidden across the ~3s results instead of the header flashing back and then
  out again as the next countdown starts. Keeping the header hidden also keeps
  the arena height constant from countdown through results into the next race,
  so the fit check can't briefly demote "All tracks" to the shared track at the
  boundary. Belt-and-suspenders for the very first race (lobby header shown ->
  countdown): the fit test runs at the top of `render()`, BEFORE
  `refreshRaceChrome()` hides the header at the end, so it measured the wrong
  (header-shown) arena; the header-toggle branch now calls `refreshTrackFit()`
  after moving the header, which re-measures and re-renders only if the "All
  tracks" override flipped (can't re-toggle raceFs, so no loop). Client scripts
  parse clean; worth a real-device confirm across a couple of back-to-back races.

- 2026-08-02: On short viewports the emoji picker and Settings popover now run
  down over the bottom action bar (Next Race + chat toggle) instead of stopping
  132px short of it. The compact popover rules pin both to `top:54px` with a
  `max-height` that leaves that 132px clearance so the action bar stays reachable
  beside an open picker - correct when there's height to spare, but wasted room
  when the viewport is short (a very small phone, or the desktop zoomed way in),
  exactly where the picker is most cramped. A new media query on the short-
  compact-sheet breakpoint (`(max-width:820px) and (max-height:560px)`, or
  `(max-height:520px) and (pointer:coarse)`) drops the `max-height` cap and sets
  `bottom:var(--kb-inset)` so the popover spans from the header down to the
  keyboard/viewport bottom, covering the bar. It already stacks above the bar
  (z-index 60 > 50) and carries its own Close button (+ Escape), so hiding the
  bar behind it costs nothing. The emoji picker's scroll region (`#emojiScroll`)
  drops its 46dvh cap and flexes to fill (`flex:1 1 auto; min-height:0`) so the
  reclaimed height isn't left as a strip of bar showing through. CSS-only, scoped
  to the short breakpoint; normal-height mobile keeps the bar visible as before.
  Worth a real-device confirm at high zoom / on a small phone with the keyboard
  up.

- 2026-08-02: Follow-ups to the popover-covers-footer change, all CSS-only.
  (1) Bottom breathing gap: the short-breakpoint popover rule went from
  `bottom:var(--kb-inset)` (flush to the screen's bottom edge) to
  `bottom:calc(var(--kb-inset) + 10px)`, matching the 10px side gutters and the
  ~10px header clearance so the card floats with an even margin all round.
  (2) Shortest-tier strip-down, on the existing very-short breakpoint
  (`(max-width:820px) and (max-height:430px)`, or `(max-height:430px) and
  (pointer:coarse)`) where at extreme zoom the popovers' own chrome was eating
  the content's room: Settings' sticky title bar (`.settings-head`) collapses to
  `height:0; overflow:visible` with the title hidden - it stays sticky (the body
  scrolls well past 430px) so the Close it holds pins to the panel's top-right
  and rides over the scrolling content instead of scrolling away; the Close gets
  a resting chip fill (dark `#33291d`, plus a light-theme `--l-inset` override
  placed after the light `#settingsClose` rules so source order wins) for
  legibility over that content. The emoji picker drops its category tab row
  (`#emojiTabs`) and every section title (`.emoji-group-title`), keeping the
  search box (the most space-efficient way to reach any emoji when the grid is
  tiny) + the grid; with the tabs gone the search row inherits the overlaid
  `#emojiClose`, so `#emojiSearchWrap` gains `padding-right:44px` and
  `#emojiSearchClear` shifts to `right:50px` (same 6px-inside-the-input inset as
  before, now clear of the Close). Client scripts unchanged; worth a real-device
  confirm at very high zoom in both themes.

- 2026-08-02: Graduated the emoji-picker strip-down by zoom (was all-at-once at
  `max-height:430px`), per user feedback that the section titles were worth
  keeping at moderate zoom. Now three height tiers: taller than 430px (~200%
  zoom) keeps full chrome (tabs + sticky titles); 430px-and-under (~250%) drops
  the tabs but KEEPS the section titles, only un-sticking them
  (`.emoji-group-title { position: static }`) so they scroll away instead of
  pinning a row; 300px-and-under (~400%) drops the titles entirely
  (`display:none`) and shrinks the glyph a touch (`.emoji-cell` 22px->19px) for
  the narrow tracks. The 250% tier just swapped its old `.emoji-group-title
  {display:none}` for `{position:static}`; the 400% tier is a new
  `(max-width:820px) and (max-height:300px)` / `(max-height:300px) and
  (pointer:coarse)` block. Also killed the picker's horizontal scrollbar at high
  zoom: the grid went from `repeat(8, 1fr)` to `repeat(8, minmax(0,1fr))` so the
  8 tracks shrink to fit the box instead of forcing it wider, plus
  `overflow-x:hidden` on the compact `#emojiScroll` (safe there - the hover-pop
  that needs the horizontal room is already disabled on touch/compact) as a
  belt-and-suspenders against a last-column glyph spilling a pixel. The
  zoom->height mapping is approximate (depends on the physical screen), so the
  430/300 thresholds may want nudging after a real-device check. CSS-only.
- 2026-08-02: Added a "Smooth caret motion" setting (Settings > toggle, on by
  default, persisted as `typingRace.smoothCaret`). It flips
  `data-smooth-carets` on `<html>`; a single CSS gate under that attribute owns
  every caret/progress transition, so one switch drives all of them. What it
  now smooths (all previously either snapping or, for ghost carets, only
  *nominally* transitioned): (1) my own quote caret - the per-character
  box-shadow caret can't animate between spans (each render rebuilds them), so
  in smooth mode it's suppressed and replaced by a new persistent `#selfCaret`
  overlay that glides to the measured cursor position (positionSelfCaret, called
  from renderQuote; reflowSelfCaret keeps it aligned on resize/keyboard/window
  scroll without touching its blink phase). It lives in `#ghostScroll` as a
  sibling of `#ghostLayer` so it follows the compact-layout windowing and works
  even when "Show racers on text" is off; blink mirrors the box-shadow caret's
  wall-clock-phased delay. (2) Other racers' live carets - renderGhostCarets was
  rebuilding `#ghostLayer` every frame, so the CSS `left/top` transition never
  had a prior position to animate from; it now REUSES one element per sessionId
  (ghostCarets Map, mirroring sharedTrackCarets) and moves it. (3) Per-racer
  tracks - the `.racer-fill` width / `.racer-emoji` left transitions moved out
  of the base rules and under the gate (label-fade opacity stays unconditional),
  so turning the setting off snaps them too. (4) The shared track - added
  matching `transform`/`left` transitions to `#sharedTrackFill` and
  `.shared-caret`; they stay pixel-locked while animating because both
  interpolate linearly in progress under an identical transition (the old reason
  for snapping both was to avoid two *mismatched* transitions drifting). A
  system `prefers-reduced-motion: reduce` nulls all of these even with the
  setting on. Client-only; no server/state changes. Not device-tested yet -
  worth a two-tab check that my caret + shared fill stay locked during fast
  typing and that ghost carets glide.
- 2026-08-02: Smooth-caret follow-ups from testing. (a) Single caret / correct
  blink: the box-shadow caret is now gated at its source
  (`html:not([data-smooth-carets="1"])`, both themes) instead of being
  overridden afterwards, so the light theme's own cursor rules can't win a
  specificity tie and leave a second, dead caret. #selfCaret's blink no longer
  re-seeks its animation-delay every render (that reset the animation several
  times a second = fast flicker on a PERSISTENT element); it just toggles the
  `blinking` class on the idle<->typing edge, back to the old 1s rate. (b)
  Smoothness cadence: bots update progress every 200ms server-side, so the old
  sub-200ms transitions finished and waited (stutter). All server-driven markers
  (per-racer fill/avatar, ghost carets, shared fill+carets) are now `.2s linear`
  to bridge the gap; the own quote caret stays `.11s ease-out` (local, no
  round-trip). Per-racer fill width is now unrounded so it tracks its avatar. (c)
  "All tracks" wasn't gliding because fillLeaderboard re-appended every row every
  frame, re-inserting each node and resetting its in-flight transition; it now
  reorders the DOM only when the row order actually changed (a
  filter+compare against the current order, skipping the hidden #sharedTrack
  sibling). Ghost/shared carets likewise append only on creation. (d) Line
  changes snap instead of gliding: a caret sliding diagonally from end-of-line to
  start-of-next cut across the text. Both ghost carets and #selfCaret detect a
  `top` change and kill the transition for that one update (reflow, then restore)
  so within-line moves still glide but line breaks are instant.
- 2026-08-02: Line-wrap pause fix. Fully snapping a caret on a line change left
  it parked with no motion until the next update (~200ms for bots), reading as a
  brief pause. Both ghost carets and #selfCaret now drop onto the new line at its
  left edge instantly (x=0, since the quote is left-aligned) and then glide
  FORWARD to the real x - vertical jump instant, horizontal motion continuous, no
  backward diagonal and no dead pause.
- 2026-08-02: Ghost carets now hide with their line. The compact quote window
  clips to a whole number of lines, so a line only partly in view is pushed out
  entirely - but a ghost caret riding on it still leaked past the clip as a
  sliver at the very bottom. renderGhostCarets now measures the window
  (#quoteWrap's rect, below the masked ghost-lollipop band, down to the clip
  edge) and shows a caret only while its whole text line fits inside; off-window
  carets are still positioned (so they reappear in the right spot) but
  `display:none`. Desktop has no height cap, so nothing is hidden there.
- 2026-08-02: Spectator quote-chase (compact layout, client-only). The compact
  quote window used to anchor only on the local player's own typing position
  (`committed.length`), so a spectator - who never types - had it frozen at the
  top line, and any racer who typed past the visible lines just vanished off the
  bottom. `updateQuoteWindow()` now splits into two jobs: `typingAnchorLine()`
  keeps the old behavior for whoever is actually typing, and `spectatorFollowLine()`
  makes the window CHASE the pack for anyone who isn't (a pure spectator, or a
  racer who already finished and is now watching). It only engages when the "Show
  racers on text" overlay is on (that's what draws racers on the quote at all), a
  race is live, and the screen is too short to show the whole quote. The chase
  keeps the front runner one line UP from the bottom edge of the window (so the
  line they're about to reach stays visible below them; the margin collapses at
  the very end of the quote, where the clamp to `maxLine` reclaims it) - since
  everyone types the same text, chasers are always further UP it, so anchoring
  near the bottom keeps them visible above. While following one runner the
  window only scrolls forward.
  When the runner it's following reaches the end, it does NOT snap backward to
  the new front runner as long as an active racer is still on screen: it holds
  the current view (a persisted `followWindowLine`) so they can run it out, and
  only jumps back to the next fastest once the view has emptied - repeating down
  the field. A subtlety worth noting: a racer's TRUE line (for the bottom-anchor
  maths) is clamped to the last real line, not to the window's `maxLine`, or the
  window could never reach the foot of the quote. Ghost carets already hide with
  their line (see the entry above), so racers scrolled out of the chased window
  fade out and back in correctly with no extra work. Desktop and tall viewports
  (whole quote visible, `maxLine === 0`) are unaffected.
- 2026-08-02: The desktop (PC / sidebar) layout can now compact instead of
  scrolling. Reported case: the PC view with the sidebar, five racers on "All
  tracks" and the big WPM readout, at a window/zoom where all of it (input,
  quote, five tracks, WPM) no longer fit - the arena grew a scrollbar and the
  bottom of the content was cut off. Desktop now uses the same quote WINDOW the
  compact layout has, but only when it must, and the fallbacks fire in the order
  the user asked for.
  - `#quoteWrap` on desktop is `flex: 0 1000 auto` with a two-line `min-height`.
    `grow 0` keeps the whole quote (and the input directly beneath it) whenever
    there is room, so the roomy PC view is byte-for-byte what it was. The huge
    shrink factor means that when the arena is short the quote - not the tracks
    or the WPM readout - is what gives up height, down to a two-line floor.
  - `updateQuoteWindow()` no longer early-returns on desktop. It measures whether
    the quote can show in full; if not, it flips `#quoteWrap[data-windowed="1"]`
    on (which is what turns on `overflow-y: clip`, the ghost-lollipop band and
    its mask - all gated so a roomy desktop keeps `overflow: visible` and its
    freely-overhanging lollipops), snaps the window to whole lines and slides it
    exactly as compact does. Compact is unchanged: its `@media` rules keep the
    window on regardless, and the desktop-gated CSS just re-asserts the same
    values there.
  - When even a two-line quote won't let five tracks fit, "All tracks" falls back
    to the single shared track (the existing `tracksTooTall`/`effectiveTrackMode`
    override). That check was under-counting desktop chrome (24px arena padding
    top and bottom, plus the status-slot / tracks / input margins - ~100px that
    `clientHeight` counts as available but content can't use), so it used to
    leave the arena scrolling instead of dropping to the shared track; the
    desktop branch now counts that chrome and compares against the real content
    box. The compact branch is left exactly as it was tuned.
  - Ordering matches the ask: PC <-> mobile only ever switches on a window/zoom
    change (it is still purely the `compactLayout` media query - a join or leave
    never triggers it). A join/leave only ever changes how many quote lines show
    (min two) and, as a last resort, collapses "All tracks" to the shared track.
- 2026-08-02: Shared-track "Racer markers" setting + swapping settings sub-row.
  Client-only, no schema fields or room messages.
  - **New setting** (`typingRace.sharedMarker`, default "caret"): a two-way
    segmented picker under Track display with the same SVG-diagram idiom as Live
    positions. "Caret" is the original (caret bar + emoji lollipop above the
    track); "Emoji" drops the bar and sits each racer's emoji directly on the
    track (44px desktop / 34px compact) while the track itself shrinks in this
    mode (32px / 26px) so the glyph overhangs it top and bottom — the same
    "avatar bigger than its rail" look the per-racer "All tracks" view uses.
    Caret mode keeps the full-height track its lollipop is designed against. It's
    purely presentational — `fillSharedTrack` is untouched and runs the same for
    both markers; the whole difference is `#sharedTrack[data-marker]` CSS that
    makes the caret bar transparent (with `!important`, since the racer's bar
    color is set inline per-render), shrinks the track, and recenters/enlarges
    the emoji onto it.
  - **Swapping sub-row:** the nested slot under Track display now shows only the
    control that applies to the current mode — "Live positions" for All tracks,
    "Racer markers" for Shared, nothing for Hidden (`applySubrowVisibility`,
    toggling each field's `hidden`). This replaced the old behaviour where the
    other modes dimmed Live positions in place; `applyTrackOrderUi` lost its
    dim/disable branch and the "Only applies to…" hint accordingly.

- 2026-08-02: Rendering performance pass (client-only, no behavior or schema
  change - the UI is pixel-for-pixel the same). Two hot paths that ran on
  every server patch (~20/s during a race, plus the 500ms wpm tick) were
  doing full DOM teardown/rebuild each time:
  1. `renderQuote` cleared `#quote` and recreated one `<span>` per character
     (~200 nodes) on every call, whether or not MY colored text had actually
     changed - so another racer moving, or a wpm tick, rebuilt the whole
     quote. Now (a) memoized on a signature of quote/input/selection/
     showCursor/blink-phase, so an identical repaint is skipped outright
     (foreign progress and wpm ticks no longer touch the quote at all), and
     (b) when it does repaint, spans are updated in place (text/class/
     animation-delay only where they differ) instead of torn down and
     recreated, so a keystroke only touches the couple of characters that
     changed. The blink phase is computed once up front and baked into the
     persistent caret span, so a settled caret keeps blinking via CSS with no
     further repaints. updateQuoteWindow/positionSelfCaret still run on every
     real repaint; resize re-aims the window on its own path, so memoizing is
     safe. This addresses both the "characters on the racetrack" lag (foreign
     repaints) and the typing lag (per-keystroke rebuild).
  2. `fillNames` tore down and rebuilt the sidebar racer/spectator lists on
     every patch even when the roster was unchanged. Added an optional
     `peopleSignature` guard: identical rosters are left untouched. Passed for
     the spectator list always, and the racer list only in the default
     per-racer-track mode (the other modes rewrite the rows with live wpm via
     augmentRacerRowsWithStats each tick, so they still rebuild). Verified the
     inline script still parses (node --check).

- 2026-08-02: Fixed the "alone in a lobby churns Disconnected/Connected" bug and
  cleaned up its UX. Root cause: a lone, idle client generates no application
  traffic (no other players → no state patches; no typing → no input), so the
  socket carries only Colyseus protocol ping/pong, which a WS proxy (Render)
  doesn't count as activity and idle-closes after ~a minute. Each drop
  auto-rejoined (recoverConnection) and, still alone+idle, dropped again — a
  repeating cycle. Three changes:
  1. (C, root cause) Added an app-level keepalive: the client sends a no-op
     "keepalive" message every 25s while connected, and RaceRoom has a no-op
     "keepalive" handler. Real data on the socket keeps the proxy from
     idle-closing it, so the drops stop at the source.
  2. (A, the artifact) The "Disconnected — reload to rejoin." line was stale:
     onLeave already auto-rejoins. Removed that state; onLeave now shows
     "reconnecting…" and only a genuinely unreachable server (recovery join
     itself throwing) lands on "failed", where reload/refocus really is the way
     back.
  3. (B, log spam) setConnectionStatus now updates its single line in place
     whenever it's still the last line in the log (dropped the unused
     `transient` flag), so a whole connecting→reconnecting→reconnected cycle —
     and any repeat of it while nobody else has spoken — collapses into one
     evolving line instead of accreting a Disconnected/Connected pair each time.
     Client-only for A/B; server `tsc --noEmit` clean.
- 2026-08-02: Extended the admin Testing panel with a **custom bot** option
  alongside the existing bulk spawn (see the 2026-08-01 bot-tool entry). New
  `spawnCustomBot` handler adds ONE bot with an exact `wpm` and its own
  `variance`, placed as a racer (same cap/waitlist logic as bulk) or a spectator.
  For a single bot, `variance` means intra-race speed wobble (0 = perfectly
  steady) rather than the bulk spawn's between-bot field spread — the two
  "variance"s are each the natural meaning in their context, documented at the
  constants. The wobble is driven in `tickBots` as the integral of a sinusoidally
  modulated rate (`baseRate*(1 + variance*sin(w*t + phase))`, random per-bot
  phase), which keeps the char count a clean, monotonic function of elapsed time —
  preserving the tick self-correction and reconnect-consistency the linear model
  had. `BOT_MAX_VARIANCE = 0.9` keeps the instantaneous rate positive so progress
  never goes backwards; bulk bots pass variance 0, so their behaviour is
  unchanged. Client: a "Custom bot" sub-section (WPM, Variance %, Role dropdown,
  Add bot) under the bulk controls, sharing the existing `botResult` line; variance
  is sent as a 0..1 fraction. `tsc --noEmit` clean.
- 2026-09-04: Chat composer now hides while the race is live for you. In
  `render()`, `chatForm.dataset.hidden` tracks `iCanType` (racing this player,
  phase `"racing"`, not finished) — the same condition that auto-focuses the
  typing box on desktop — and CSS `#chatForm[data-hidden="1"] { display:none }`
  removes it. Keeps a stray keystroke from landing in chat while the typing box
  owns the keyboard; hiding a focused `#chatInput` blurs it (ending composing).
  The message log stays visible; the composer returns on results, dropping to
  spectate, or the next lobby. Chat stays available through waiting/countdown.
  Paired with it: the instant a race ends for you (`raceInputWasLive && !iCanType`,
  tracked across patches), the reappeared chat composer is auto-focused on desktop
  so you can talk straight away without clicking in - same guards as the typing
  auto-focus (never on touch, never while a settings/emoji popover owns a field).
  Extended to full type-anywhere-to-chat: a document `keydown` listener means
  that whenever you're not racing (`!raceInputLive`), a plain printable keystroke
  aimed at nothing (activeElement is the body or the idle race box) focuses
  `#chatInput` and the same keystroke lands there - so idle time behaves as if the
  chat box were always focused, without holding focus and fighting clicks. Skips
  touch, modifier combos, non-character keys (Enter/Tab/arrows keep their meaning),
  a hidden composer, and any deliberately focused field/button (settings name,
  emoji search, Join/Space-to-activate). No preventDefault/re-inject, so the char
  is neither dropped nor doubled.
  Fix: clicking the Join button used to leave it focused, and the first guard
  ("hijack only when focus is on body or the race box") treated a focused button
  as deliberate and stood down - so after joining, keystrokes fell on the button
  and never reached chat. The guard now skips only real text fields (INPUT/
  TEXTAREA/contenteditable) and preserves Space for a focused button/link (so it
  still activates); every other printable char routes to chat even when a button
  holds focus.
- 2026-09-04: Escape now backs you out of the race (keyboard counterpart to the
  Join button's Spectate/Leave state and the in-input Leave control). A
  capture-phase `keydown` on `document` sends `setStatus {racing:false}` when
  `joinBtn.dataset.racing === "1"` (any opted-in state - live race, reserved
  next-race slot, or race queue; the server allows backing out of all three,
  mid-race included). Capture phase + a guard on emoji/settings/sheet being open
  means a single Escape either closes an open popover (its own bubble-phase
  handlers) or leaves the race, never both.
- 2026-09-04: Warm-up typing (opt-in Setting, OFF by default) + clear the chat
  draft at the gun. New "Warm-up typing" toggle in Settings (`warmupToggle`,
  `typingRace.warmup`). When on, render() computes `warmupLive = warmupEnabled &&
  phase === "countdown" && inputArmed` and sets the module flag `raceInputWarmup`.
  During warm-up the race box is enabled + auto-focused on desktop, the chat
  composer hides, and the quote paints against local input - but nothing is sent:
  `beforeinput` and `sendProgress` allow typing when `raceInputWarmup` yet
  `sendProgress` returns before `room.send` (the server ignores pre-race input
  regardless), and the caret-blink interval paints during warm-up too. The box is
  wiped whenever warm-up ends (`warmupWasLive && !warmupLive`) - the gun, a
  cancelled countdown, or toggling it off - so the real attempt always starts at
  char 0 and no residue lingers; guarded so it never touches a mid-race reconnect's
  resumed `committed`. type-anywhere-to-chat also stands down during warm-up.
  Separately: when a race goes live for you (`iCanType && !raceInputWasLive`), any
  half-typed chat message is cleared so it can't resurface after the race. With
  warm-up OFF (default) the countdown behaves as before - keystrokes go to chat.
  Follow-up fix: the warm-up branch of `sendProgress` returned early, before the
  two lines the live path runs after painting - so during practice the caret
  blinked immediately (stale `lastKeystrokeAt`) and the "Type the text above as
  soon as the race starts!" line lingered until the next countdown tick. The
  branch now stamps `lastKeystrokeAt = Date.now()` (caret stays solid while typing,
  blinks only after idle, exactly like a live race) and calls `refreshStartHint()`
  (the get-ready line clears on the first practice keystroke).
- 2026-09-04: Caret vanishes on completion. `paintQuote` now passes
  `showCursor = !(full === quote)`, so once the whole quote is typed correctly
  the caret disappears (warm-up and live race alike) - matching the finished
  racer's documented "nothing left to point at". Exact match only: an earlier
  mistake or overtyping leaves `full !== quote`, so the caret stays to show the
  attempt isn't done (preserving renderQuote's park-at-end slot).
- 2026-09-04: Auto-continue (opt-in back-to-back racing). Racing used to be
  "sticky": a finished racer kept `status === "racing"` through `resetToWaiting`
  and was auto-entered into every subsequent race until they explicitly clicked
  Spectate - which meant a casual player was swept into the next countdown within
  ~5s of results, no fresh consent. Flipped the DEFAULT to opt-in-per-race: a new
  `demoteFinishedRacers()` runs once at the instant the results countdown ends
  (in `startResultsCountdown`, before the merge/reset fork so both paths see the
  same settled roster), turning just-finished racers back to `"watching"`. It
  skips bots (they exist to populate the field) and anyone with auto-continue on.
  Auto-continue is a per-player preference the CLIENT owns (localStorage
  `typingRace.autoContinue`, OFF by default) and is the source of truth: sent as
  a new `autoRace` join option on every connect/redirect (so it survives room
  swaps) AND live via a new `setAutoRace` message when toggled, cached server-side
  in an ephemeral `autoRaceSessions` set (not synced - nobody else needs to see
  it; cleared in `onLeave`). `"queued"` players are untouched (they explicitly
  asked for the next race - `promoteQueuedRacers` still promotes them). With
  everyone's auto-continue off and nobody queued, the room simply settles back to
  `"waiting"` and sits there, no countdown, until someone opts in. AFK is the
  backstop for a solo auto-continuer who walks away (mid-race idle -> `"watching"`
  breaks the loop). UI: a slim `#autoContinueBtn` switch (repeat icon + label +
  a state pip) directly under the Join CTA in the sidebar - visible, not buried
  in Settings; muted when off, a quiet terracotta echo of the CTA when on (one
  icon spin on flip, motion-safe), themed for light too, disabled with the
  connection like the Join button. `tsc --noEmit` clean; client script parses
  clean. Worth a two-tab confirm: finish a race with it off (you drop to Watching,
  Join Race pops back) vs on (you roll straight into the next race).
- 2026-09-04: Replaced generic `guest-####` default names with random two-word
  names (e.g. `SwiftFalcon`). Client picks one adjective + one noun from two
  curated wordlists (`NAME_ADJECTIVES` ~130, `NAME_NOUNS` ~150, ~19k combos) in
  `loadOrCreateUsername`; both lists are deliberately wholesome so every pairing
  is inoffensive, and short enough that PascalCase stays under the 20-char cap.
  Collisions in a single room are statistically negligible (<1% even in a busy
  lobby). Server name handling unchanged (still trims/caps/falls back to "guest").
- 2026-09-04: Added a "roll a new name" refresh icon (`#regenName`) at the right
  edge of the Settings name field, mirroring the avatar button on the left. Click
  rolls a fresh `generateRandomName()` into the input (avoids repeating the
  current value) with one motion-safe spin; it fills the field rather than saving
  immediately, so it commits like any name edit - on Enter or when Settings
  closes. Refactored the first-visit generator to share `generateRandomName()`.
- 2026-09-05: Settings/track polish (client-only, no schema changes). (1) Rolling
  a new random name no longer selects the field text - it focuses and drops the
  caret at the end instead, so the freshly rolled name isn't left highlighted.
  (2) The "Shared" track now hides its rail entirely when no one has joined
  (`leaderboard.dataset.sharedEmpty` + a `[data-shared-empty="1"]` CSS rule),
  matching "All tracks" (which just renders no rows) rather than showing a bare
  empty track. (3) Reordered the "Racer markers" toggle so Emoji (the default)
  leads and Caret follows. (4) Rebuilt `NAME_ADJECTIVES` (120) and `NAME_NOUNS`
  (130) from common, everyday words (plain colors, moods, weather, places,
  plants, familiar animals) so generated names always read as recognizable words
  - no more obscure terms like "Sonic Nautilus". Still wholesome (every pairing
  inoffensive), deduped, 15,600 combos, and every "Adjective Noun" stays under
  the 20-char cap (verified programmatically).
- 2026-09-11: Arena redesign (client-only, no schema changes). The typing area
  is now framed as a raised "stage" card (`.stage`: warm surface, hairline
  border, 18px radius, drop shadow) floating on an ambient arena background -
  the flat `#16130d` fill became "stage lighting": a soft terracotta glow from
  the top-centre, a warm wash from the bottom-right, and a faint dot grain, all
  pure-CSS gradients (no image asset). `.stage` wraps the readout, shared track,
  quote and input; `#raceTimer` stays outside it so it keeps anchoring to the
  arena corner. Crucially the frame is desktop-only: the compact `@media` flips
  `.stage` to `display:contents`, so every phone/short-viewport layout and the
  JS measurement/reparent code (updateQuoteWindow, refreshRaceChrome,
  placeInputBar) still see the children as direct arena flex items - unchanged.
  `placeInputBar`'s desktop branch now re-homes `#inputWrap` into `.stage`
  (`stageEl`) instead of the arena. Light theme restates the glow (dialled down)
  and the card as a warm-white surface.
- 2026-09-11: Frame reworked into a literal "picture on a wall" + a custom
  background-image setting (client-only). `.stage` is now a wooden picture frame
  (wood-grain `border-image`, gilt inner liner, shadow cast on the wall) around
  a themed canvas; the arena background became a lit plaster "wall" (top light
  bloom + fractal-noise grain SVG + floor vignette). The type box (`#typeInput`)
  was restyled to stand out: a recessed well with a warm hairline and a
  terracotta focus glow. NEW Settings > Background (in Appearance): upload a
  file, paste an image link, or paste/drop an image (global paste while Settings
  is open, drag-and-drop, file picker), with a live thumbnail, a Dim slider and
  a Remove button. Applied as a `.wall-img` layer BEHIND the frame (never the
  text's canvas) via `--wall-img`/`--wall-dim` + `<html data-wall="1">`; a
  pre-paint `<head>` script applies a saved one to avoid a flash. Uploaded/
  pasted images are canvas-downscaled (<=1920px longest edge) and re-encoded to
  JPEG so they fit the localStorage quota; a link is stored verbatim. Keys:
  `typingRace.bgImage`, `typingRace.bgDim`. Desktop only - the compact `@media`
  hides `.wall-img` (no frame there, so text would sit on the image). The
  hanging-wire/nail experiment was cut as too gimmicky; the frame stands alone.
- 2026-09-11: Background GIFs fixed + desktop sidebar collapse (client-only).
  (1) Animated backgrounds froze because `bgUseBlob` re-encoded every image
  through a `<canvas>` (one frame). Fix (two passes): GIF/animated-WebP/APNG now
  keep their ORIGINAL bytes, and - since a multi-MB data: URL set as the
  `--wall-img` CSS variable silently fails to paint (wall just goes dark) - they
  are DISPLAYED from a short `blob:` URL and the data URL is persisted separately
  only when under ~2.2M chars (larger ones show for the session with a notice,
  and don't persist). Static images are still canvas-downscaled + JPEG'd.
  `applyBgSrc`/`persistBg` split the visual apply from storage; `bgBlobUrl` is
  revoked when replaced. (2) NEW: collapse the whole sidebar for a
  full-width racing view. `#sidebarCollapseBtn` (right of the lobby row)
  collapses it (`.sidebar` width→0), and `#sidebarReopen` - a pull-tab floating
  at the arena's right edge, vertically centred - brings it back. State is
  `<html data-sidebar="collapsed">`, set ONLY on the desktop layout: JS gates on
  `!compactLayout.matches` and re-applies on the media change, so the compact
  bottom sheet is never touched (collapse button hidden there too). Per-device
  (`typingRace.sidebarCollapsed`) + a pre-paint `<head>` apply for no flash.
  Unread chat arriving behind a collapsed sidebar lights a dot on the tab
  (`noteChatUnread`/`clearChatUnread` extended for the desktop-collapsed case);
  expanding clears it. Trade-off accepted: Join/roster/chat are one click away
  behind the tab while collapsed, rather than always visible.
- 2026-09-12: The wooden frame and the custom `.wall-img` background now show on
  the compact (mobile / short-viewport) layout too, not just desktop
  (client-only, CSS). Previously the compact `@media` flipped `.stage` to
  `display:contents` (dropping the frame) and hid `.wall-img`. Now the compact
  block keeps the frame with a slimmed-down border (9px), padding (12/12/14) and
  margin plus a lighter shadow, and no longer hides the wall image - so a phone
  shows the same "picture on a wall" as desktop. The quote-window math already
  measures live available height, so it just windows down toward its two-line
  floor to pay for the frame's few pixels; `#raceTimer` still lives outside the
  frame and `placeInputBar` still moves `#inputWrap` in/out of `.stage`
  (now a real box on compact, still the bottom of the framed area).
- 2026-09-12: Ditched the wooden frame; the typing test now sits on a plain
  distinct "panel" instead (client-only, CSS + one setting). `.stage` lost its
  wood-grain `border-image` and heavy shadow and became a rounded surface with
  a faint fixed-alpha edge and a low shadow, set apart from the arena "wall" so
  ANY background (even a photo) sits behind it without touching the text. Same
  panel on desktop and compact (compact only trims padding/margin), so the
  earlier "frame on mobile" entry above is moot. NEW Settings > Appearance >
  Typing panel "See-through" slider (0-100%, default 0): drives `--panel-alpha`
  (= 1 - see-through/100) on the panel's rgba background gradient, so 0% is a
  solid panel (background never shows through the text) and higher values fade
  it toward transparent to reveal the wall/photo behind the text. Key
  `typingRace.panelSeeThru`; applied pre-paint in the `<head>` script (no flash)
  and wired via `applyPanelSeeThru()`/`initBgUi()`. The existing Background
  "Dim" slider (outer `--wall-dim` scrim) is unchanged and complementary. The
  Background field is no longer desktop-only or "behind the frame"; its hint/
  comments were updated accordingly.
- 2026-09-12: Full-screen "focus" typing view (client-only). NEW #focusToggle
  button pinned to the arena's top-right corner (icon swaps expand<->restore)
  toggles <html data-focus="1">, which hides the header on every layout and,
  via CSS, collapses the sidebar on desktop (the compact sidebar is a bottom
  sheet already tucked away, so the compact @media restores its width so the
  sheet stays usable). The button always stays visible, so it's the only way
  in/out - deliberately NO Escape binding, since Escape already means "leave the
  race". State is per device (`typingRace.focusMode`), applied pre-paint in the
  <head> script (no flash) and wired via applyFocusMode()/setFocusMode(); the
  toggle recomputes the quote window + ghost carets + refreshRaceChrome since
  the arena height changes. Independent of the manual sidebar collapse
  (data-sidebar), so entering/leaving focus never clobbers that preference.
  #raceTimer shifted left to clear the corner button.
- 2026-09-12: Fixed a focus-mode / sidebar-collapse overlap. If the sidebar was
  manually collapsed (data-sidebar="collapsed", so #sidebarReopen tab showing)
  before entering full-screen, the tab stayed visible in focus mode but clicking
  it couldn't reopen the sidebar (focus mode's width:0 wins) - a dead control.
  Now `html[data-focus="1"] #sidebarReopen { display: none }` suppresses the tab
  while full-screen: focus mode is a single toggle that owns header+sidebar, and
  its button is the only way back in. The manual-collapse preference is still
  preserved underneath and returns when you leave full-screen.

- 2026-09-12: Adaptive text COLOUR over a see-through panel (client-only, no
  schema changes). When the typing panel is made see-through, the wall image
  bleeds through behind the glyphs and can wreck readability. Rather than touch
  the user's Dim or See-through - or add any shadow/outline - ONLY the text
  colour changes: `recomputeInk()` estimates the luminance behind the text (the
  image, sampled to a 32×32 canvas central 60% whenever a source is applied,
  darkened by the dim scrim, with the semi-transparent panel fill composited on
  top) and sets `data-ink` on `<html>` to `light` (light text for a dark
  background) or `dark` (dark text for a bright one). CSS rules
  `html[data-ink="…"] #quote{,span.ok,span.bad,[data-placeholder]}` sit after the
  light-theme quote rules so they win in either theme; absent (the default, and
  whenever the panel is <40% see-through) each theme keeps its own colours.
  Recomputed on background/dim/see-through/theme change and on load. Cross-origin
  image links that taint the canvas fall back to a per-theme mid luminance
  (`sampleBgLuminance` resolves null). Honest limit: one colour per line can't win
  over a genuinely busy image (bright and dark under the same line), but it never
  alters the background layer and adds no effects - text-colour only, by request.
- 2026-09-12: Fixed the type box and race-track rails ignoring the panel
  see-through (client-only). `.stage`'s fill used `--panel-alpha`, but the
  fills sitting ON it - `#typeInput`'s gradient, `.racer-track` and
  `#sharedTrackBase` - were solid hex/`--l-line` in both themes, so at any
  see-through they stayed as opaque blocks over the wall. All six fills are now
  `rgba(<same colour>, var(--panel-alpha, 1))` so they fade with the panel;
  borders, inset shadows and the progress/caret fills stay at fixed alpha (they
  are outline/content, like the panel's own edge). Since the box's fill can now
  vanish, `html[data-ink="…"] #typeInput{,::placeholder}` give its text the
  same adaptive ink as `#quote`, placed after the light-theme `#typeInput` rule
  so it wins in either theme. Untouched: the compact layout's sticky
  `#inputWrap`/`#quoteTopMask` fills stay opaque on purpose - they exist to hide
  quote text scrolling under the bar, so the box just shows the bar colour there.
- 2026-09-12: Flattened the type box (client-only). It had been styled like a
  button: gradient fill, a bevel (inner gilt ring + outer 1px bottom highlight),
  and a focus drop-shadow that lifted it off the panel. Now a plain field in
  both themes - one flat `rgba(..., var(--panel-alpha))` fill, a single
  fixed-alpha hairline, a faint 1px inset, 10px radius; focus is a
  border-colour change plus a soft 2px terracotta ring, no lift. `#errorNotice`'s
  `0 9px 9px 0` inner radius now matches the box's 10px outer radius exactly.
- 2026-09-12: Type box follow-ups (client-only). (1) Dropped the terracotta
  focus state (accent border + ring); focus now just raises the hairline's
  alpha (.16→.42 dark, .28→.55 light) - still a visible focus cue, no accent.
  (2) The empty-box prompt (`#startHint`, "Type the text above as soon as the
  race starts!") was missed by the adaptive-ink pass: added
  `html[data-ink="…"] #startHint[data-mode="ready"|"go"]` after the light-theme
  rules, matching `#quote`'s placeholder ink for "ready" and an amber picked per
  ink for "go" (`#fbbf24` on dark ground, `--l-warn` on bright).
- 2026-09-12: Extended the adaptive ink to the rest of the arena's type
  (client-only): `#phaseBanner` (idle/results line + its racing green),
  `#bigReadout`'s captions, number and countdown amber, `#raceTimer`, and
  `#focusToggle`'s idle glyph (`:not(:hover)`, so the hover state - which paints
  its own background - keeps each theme's colours). Same `html[data-ink="…"]`
  block as `#quote`, same swatches per role.
- 2026-09-12: Header "rolling last-10 average WPM" chip (client-only, no server
  or schema change). Sits leftmost in `#identityBox`, immediately left of the
  avatar. Purely personal + cross-session, so it lives in `localStorage`
  (`typingRace.wpmHistory`, capped at the last 10 finished races) rather than in
  synced state - the server still owns per-race stats; this is just a private
  "how am I doing lately" readout. `render()` records `me.wpm` on the
  `→ finished` phase edge, but only when `me.finished` (a DNF/bail/kick/timeout
  doesn't count) and `lastPhase !== null` (skips the first patch after a
  reconnect onto a results screen, so it's not double-counted). On a change the
  chip pops, its number flashes the gain/loss hue, and a floating `+N`/`−N`
  badge drifts up and fades (all `prefers-reduced-motion`-gated); the delta is
  vs. the previously shown average. Resting number colour is a `--wpm-rest`
  custom prop so the flash keyframes return to the right base in both themes.
  Compact layout shrinks the chip and the name's max-width so the header cluster
  still clears itself on phones.
- 2026-09-12: `#errorNotice` ("Fix errors to continue") lost its backing
  (client-only). It had a fade-to-fill gradient (`#16130d` dark, `--l-card`
  light) matched to the old opaque box; with the see-through fill it read as a
  mismatched block. Now bare text over the input, padding trimmed to what the
  text needs.
- 2026-09-12: Background image now spans the whole viewport, not just the arena
  (client-only). `#wallImg` moved out of `.arena` to a `<body>`-level
  `position:fixed; inset:0; z-index:-1` layer, so every see-through surface over
  it reveals one continuous picture. Under `data-wall="1"` the arena drops its
  plaster fill (`background:transparent`) and, on compact, the bottom action bar
  (`#mobileBar`) drops its solid fill too - so the image continues unbroken into
  the footer behind Join/Spectate instead of ending at a flat white card.
  Gated entirely on `data-wall`, so the no-image look is untouched. Also fixed
  the "white race track" over a see-through panel: the rails now carry
  `--rail-alpha` (`--panel-alpha` squared) instead of `--panel-alpha`, so a rail
  fades faster than the panel it stacks on (identical at full opacity, near-gone
  once see-through is raised) rather than compositing to ~2x the panel's opacity
  and banding across the image as a pale bar.
- 2026-09-14: Fixed a phantom "empty race track" bar above the quote on the
  compact layout (client-only). It was `#quoteTopMask` - the 12px ghost-caret
  top band reserved when "Show racers on text" is on - painting a hardcoded
  opaque `#16130d`. That matched the old solid wall but, over the now
  see-through panel + full-viewport image, stood out as a dark bar; and the
  compact rule showed it unconditionally, so it appeared even idle with nobody
  joined (and any ghost lollipop then rode above it, reading as a second,
  detached track). The mask only ever needs to hide the outgoing line's text
  sliver while the quote is actually scrolling, so it's now driven by a
  `--quote-mask` var: transparent unless `html[data-race-live="1"]` (set in
  render for phases `racing`/`finished`), and when filled it fades with the
  panel via `--rail-alpha` like the rails - fully opaque at the solid default
  (hides text as before), melting into a see-through wall otherwise. Idle it's
  transparent, so the reserved band just shows the wall and no bar appears.
- 2026-09-14: Frosted-glass typing panel (client-only). New Settings > Typing
  panel > "Frost" slider (0-100%, default 60, `typingRace.panelFrost`) drives
  `--panel-frost` (0..1), which `.stage` turns into
  `backdrop-filter: blur(frost*20px) saturate(1+frost*.3)` - the wall image,
  its dim scrim and the plaster grain are blurred BEHIND the panel, so a
  see-through panel reads as a slab of frosted glass rather than a tint over a
  sharp photo, and the text keeps an even ground however far See-through is
  pushed. Two inset shadows (a 1px light rim + a top-edge highlight) are the
  glass "tells"; both scale with `1 - --panel-alpha`, so the solid default is
  pixel-identical to before. The effective frost is forced to 0 while
  See-through is 0 (nothing to blur, and no GPU pass paid for an invisible
  filter); the Frost row is dimmed/disabled until See-through is raised. Frost
  0 with See-through >0 is exactly the previous clear-glass look. Applied
  pre-paint by the `<head>` script like see-through, so no flash on load.
  Adaptive ink is untouched - a blurred backdrop only averages the sampled
  luminance, so it stays right.
- 2026-09-14: Glass chrome over a wall image (client-only). With a background
  image set (`html[data-wall="1"]`), the header and sidebar take the same
  frosted material as the typing panel: `backdrop-filter` blur driven by
  `--chrome-frost` (the raw Frost slider, 0..1 - NOT zeroed by a solid panel
  like `--panel-frost` is) plus a fixed tint - header a light wash (.35 dark /
  .55 light), sidebar ~82-84% opaque so the picture reads as soft colour
  behind chat/roster but never as detail under small type. Deliberately gated
  on the wall, not on See-through (that slider is about the text). The
  sidebar's opaque sub-surfaces (Auto-continue row incl. its checked tint,
  the chat `.panel`) drop to faint translucent tints so the glass shows
  through; Join/Send/inputs keep their fills. Compact: the bottom-sheet
  sidebar keeps the tint but drops the blur (a near-full-screen backdrop blur
  is the expensive case on phones); the thin header keeps it. The Frost row
  is now enabled when See-through > 0 OR a wall is set (reflectBgUi re-syncs).
  Pre-paint applied by the `<head>` script. No image = unchanged solid chrome.
  Follow-up fix: `backdrop-filter` makes the header a stacking context, which
  trapped its popovers (Settings panel, emoji picker - z-index 60 inside it)
  beneath the later-painted glass panel and sidebar, so Settings couldn't be
  used with an image set. `header` now carries `position: relative;
  z-index: 60` unconditionally, restoring the old layering (above the
  sidebar/bottom bar at 40/50, below the compact short-viewport sheet at 70).
- 2026-12-27: Join Race moved from the sidebar into the typing panel
  (client-only), after new players kept missing it. On desktop `#joinBtn` now
  lives in `#statusSlot`, replacing the idle "Waiting for racers" line (which
  told newcomers to wait when one person joining is what starts a race).
  - The slot keeps its 74px in every state, so nothing below shifts. Idle or
    watching a race: button centered. Watching a countdown: beside the number.
    Results as a spectator: under "Next race in N". Next-race slot / race queue:
    same spot, muted. Racing: a small "Spectate" in the panel's top-right
    corner, clear of the countdown/WPM and of a double click on Join.
  - Placement by state is CSS only (`data-state` on the button, `data-cta` on
    the slot); the node only moves when the layout crosses the breakpoint
    (`placeJoinButton`), so a click never costs it focus.
  - Join is now reachable with the sidebar collapsed or in full-screen view.
    Auto-continue and Switch Lobby stay in the sidebar.
  - Compact layouts keep the button in the bottom bar (thumb reach, and it turns
    into the input there); their idle line now reads "Join to start a race".
  - Also fixed: since the full-screen view shipped (2026-09-12), every compact
    layout crashed on load and never connected. `applyFocusMode()` ran before
    the `showGhosts`/`smoothCaret` declarations it reaches there; its first call
    now sits at the end of the script. Lesson: load-time calls that touch the
    quote window belong down there with `updateKeyboardInset()`.
  - Verified in headless Chrome with two desktop clients (one per theme) through
    a full race cycle, plus narrow-window, full-screen and phone passes.
- 2026-12-27: Readability pass (client-only).
  - Desktop text is larger: race text 20px -> up to 26px (scales with the
    window), typing box up to 20px, roster/chat 13px -> 15px, small labels up
    1-2px; the panel widened from 740px to 920px to keep line length. All in one
    media block that is the exact complement of the compact query, so the
    height-budgeted compact sizes are untouched.
  - The sidebar's Auto-continue shows its state with the Settings `.switch`
    instead of a dot. It's a span; the whole strip is still the button.
  - Buttons now inherit the page font (they were falling back to Arial). Three
    fonts remain, each with a role: Space Mono for headings, the system
    monospace for text you type, the system sans for everything else.
  - Fixed: `.stage` could not shrink (flex `min-height: auto`), so since the
    panel was added the quote never windowed on short viewports and the arena
    scrolled. It now has `min-height: 0`; `tracksTooTall` counts the panel's own
    padding/margins; a ResizeObserver re-fits the quote when a neighbour resizes.
  - Fixed: an exactly fitting quote could lose its last line on phones
    (sub-pixel rounding in `updateQuoteWindow`).
  - Verified in headless Chrome at 1280x720, 830x560 and 390x844 with one and
    five racers: no arena overflow, caret line always visible.
- 2026-12-27: The header above the race view shares the race view's background
  (client-only). The wall texture moved from `.arena` to `body`, with header and
  arena clear over it; `header::before` fills only the 320px above the sidebar
  and continues the sidebar's divider upward, so they read as one column. With
  the sidebar collapsed, or on compact, the race background takes the whole
  header; over a wall image those two cases keep the full glass bar for
  legibility. The logo picks a readable ink over an image via `data-wall-ink`.
  `#focusToggle` sits in the top corner of that area, left of the sidebar
  (`position: fixed`, above the header); collapsed and compact keep it below the
  header.
  Also tried and removed the same day: "Soft edges" (header, sidebar and panel
  fading into each other). The user preferred clear edges.
- 2026-12-27: The immediate-join button label is now "Play!" (was "Join Race"),
  and the compact idle line "Press Play to start a race". The other states keep
  their wording ("Join Next Race", "Join Race Queue", ...), since those clicks
  mean waiting first. Comments and older entries still say "Join Race".
- 2026-12-27: The page background is one flat color per theme (#26211a dark,
  #e9dfcb light). The plaster grain, light bloom and vignette are gone: the grain
  read as an odd pattern. The colors match how the textured wall looked overall.
- 2026-12-27: The header's average-WPM chip sits at the left edge of the sidebar
  column, in line with the text below it; avatar, name and gear stay on the right.
- 2026-12-27: Full-screen typing view keeps the logo. The header stays in the
  layout but shows only the logo, on the race background, with the restore button
  in the same row. A phone race too tight to fit still hides it.
- 2026-12-27: New look, "Keycap", replacing the warm brown/terracotta one
  (client-only): neutral greys, crimson accent, IBM Plex type, buttons that are
  keys and press down, the logo as five keycaps, a crimson key as the favicon.
  Chosen by the user from four mocked-up directions. Dark (default) and light
  work as before (`data-theme`, `typingRace.theme`).
  - Colors are named variables: `--c-*` (dark, in `:root`), `--l-*` (light), and
    `--k-*` for keys, panel, typing box and track rails, which the light theme
    re-values. A palette change should only need those two blocks.
  - One "Keys" rule draws every action button; add new ones to its selector.
  - Racer bars and names still take their color from the emoji. Light mode
    darkens the names, which were too pale on grey.
  - The quote window and carets are re-fitted when a web font arrives late,
    since that re-wraps the text.
  - It was first built as an optional style beside the old look, then folded into
    the base rules. Verified by comparing computed styles before and after the
    fold (both themes, three viewports), plus real races in headless Chrome.
- 2026-12-27: One lobby for everyone, with no racer limit (user decision: the
  site is small, and splitting visitors across rooms made it look empty).
  Removed: the 5-racer cap, fullest-room matchmaking, the countdown lock,
  post-race merging, Switch Lobby, seat holds, the race queue ("waitlist") and
  the client logic that hid room moves. Older entries about those are history.
  - The room is created at server start, stays open while empty, and refuses a
    second instance (a client could otherwise ask Colyseus for one). Since it
    outlives its visitors, admin bots and "Disable AFK kick" are cleared when the
    last real player leaves.
  - Opting in during a countdown's last 3 seconds, a race or its results still
    means "Join Next Race". `racerCount` and `waitlistOrder` left the schema.
  - "All tracks" already fell back to the shared track by measuring the arena, so
    larger fields needed no change there.
  - Auto-continue and the sidebar's icon buttons now share its top row.
  - Fixed: a tab returning as a new session showed up twice until its old session
    timed out, then announced itself as leaving. `onJoin` now also drops an old
    session that has already disconnected.
  - Verified in headless Chrome: 13 racers through a full race cycle, late
    arrivals, reconnects, an emptied lobby, and a refused second room.
- 2026-12-27: Removed the full-screen typing view (`#focusToggle`,
  `data-focus`). It did nearly the same as collapsing the sidebar, and having
  both was confusing (user feedback). The sidebar collapse stays; the race clock
  moved into the corner the button left.
- 2026-12-27: The sidebar is hidden and shown by one tab on its outer edge
  (`#sidebarTab`), at the same height either way. Before, the hide arrow was in
  the sidebar's top row and the show tab halfway down the screen.
- 2026-12-27: Crowded lobby layout (client-only). The racer list scrolls inside
  the sidebar and the chat keeps a guaranteed share (at least 40% on desktop, 58%
  of the phone sheet). "Watching" shrinks to its count before racers start to
  scroll. Your own row sticks to the edge of the list, so it is always visible.
  - Narrow phones: the header name shortens so the settings gear stays on screen;
    under 350px wide only the avatar shows.
  - Verified in headless Chrome with 16-21 racers, desktop and phone sizes, both
    themes, plus the existing race, reconnect and empty-lobby checks.
- 2026-12-27: The sidebar racer list ranks by live WPM during a race, whenever it
  is the one showing WPM (shared or hidden tracks, so also any field too big for
  "All tracks"). Client-only. You pass someone after being faster than them for 2
  seconds without a break, one row per 0.4 seconds (`orderByWpm`); rows slide.
  Next-race players stay below; results still sort by place.
- 2026-12-27: The race clock and "Next race in N" (`#raceTimer`) sit inside the
  typing panel's top-left corner on every layout, mirroring Spectate, instead of floating outside the panel's top right.
- 2026-12-27: Clicking your name in the header edits it in place (`#usernameInput`
  over `#usernameDisplay`) instead of opening Settings. Enter or clicking away
  saves, Escape cancels. The Settings name field still works too. Client-only.
- 2026-12-27: The avatar picker opens without a delay (client-only). It was
  `display: none` while closed, so all 1000+ emoji were laid out again on every
  open, and the old warm-up painted at `opacity: 0`, which browsers skip. Now it
  is rendered once the page is idle and stays rendered while closed, at
  `opacity: .001` and `inert`. Hovering the header avatar shows a pencil badge.
  Hover styles key off `<html data-pointer>` (the pointer last used), because
  `@media (hover)` is wrong on some Windows touchscreen PCs.
- 2026-12-27: "Auto-continue" is now called "Auto-join" (label and code). The saved
  setting keeps its old key, `typingRace.autoContinue`.
- 2026-12-27: The header's WPM chip shows today's average instead of the last 10
  races, where a good race could leave the number unchanged or lower because a
  better one dropped out. Client-only.
  - Clicking it opens a calendar (`#wpmCal`, a modal `<dialog>`): each day's
    average and race count, tinted by speed. Clicking the month zooms out to the
    year, clicking a month zooms back in. Month and year averages are per race,
    not per day. It closes when your race starts, since it covers the text.
  - Stored per browser in `typingRace.wpmDays` as `{day, races, sum}`, by the
    player's local date. Shown to one decimal, so small changes stay visible.
  - The old `typingRace.wpmHistory` had no dates, so it is no longer read.
- 2026-12-27: Settings > Profile has "Don't save my scores" (`typingRace.noSave`,
  off by default). While on, finished races don't count toward the daily average
  or calendar, and the header chip (the way into the calendar) is hidden. What
  counts is the setting when the race ends. Client-only.
- 2026-12-27: Tooltips have the site's own look (`#tooltip`). Set `title` as
  usual and it's picked up; a line break makes a smaller second line. Mouse only.
- 2026-12-27: The header's WPM number uses the normal text color instead of teal,
  like the big WPM readout. The calendar keeps teal for slower/faster.
- 2026-12-27: The background can be a WebM or MP4 video (`#wallVideo`, silent and
  looping), uploaded or by link. Uploaded files now live in IndexedDB (`typro`,
  up to 100 MB) in original quality; only still pictures over 3840px are scaled
  down. `typingRace.bgImage` keeps a small preview for the first paint. Before,
  pictures were cut to 1920px and large GIFs were lost on reload. Client-only.
- 2026-12-27: Private rooms, first step: create one and join by link (see Core
  model). "Create room" sits in the header, just left of the sidebar, until you join a
  race: red like Play but smaller, so a first-time visitor finds it. Compact
  layouts show only its icon, in the typing panel's top-right corner. Inside
  a room the sidebar's top row holds "Copy room link" and the way back to the lobby instead.
  Moving between the two is a normal page load.
  - The reconnect token is stored per room, so opening a room in the lobby's tab
    can't resume the lobby session.
  - Typing during a race now always reaches the typing box. On PCs that report
    themselves as touchscreens it only got focus after a mouse movement, which
    someone arriving by link may never make.
- 2026-12-27: Private rooms, second step: the host starts the races (see Core
  model). While they decide, the host sees "Start race" with the number of players
  where Play normally is, and the invite link in the typing box's place; everyone
  else sees who they're waiting for. The host can spectate and still start races;
  "Join race" then stands beside "Start race". A host who went AFK is put back in by
  starting (`RaceState.hostAfk`).
- 2026-12-27: Races with more than 10 racers, in the lobby too, no longer show
  everyone everywhere, so an average typist sees a race they can win:
  - Text: live carets only for your 5 rivals, the racers closest to your speed (the
    5 fastest if you're watching). Picked once, 4 seconds in, and kept for the whole
    race: re-picking them every second made the carets flicker.
  - Sidebar list: the top 3 plus the people around you, or the top 10 if you're
    watching. Re-ranked once a second; people near you stay for a while. "All
    tracks" still lists everyone. Before the race everyone is listed too.
  - Track: everyone. Above 100 racers only your rivals and the top 3.
  - Results: "#24 of 46, faster than 22 players" under your WPM; "faster than" is
    left out near the bottom.
- 2026-12-27: The page is sent compressed (590 KB -> 185 KB), once per version.
- 2026-12-27: Load test: one room on a desktop PC, everyone typing, no failed joins
  or drops. At 100 players everything is still synced to everyone: about 15% of one
  core, 7 KB/s per player, 60 fps. At 300 (`bigRace`) it's about 1 KB/s and 60
  fps; syncing everything there took 19 KB/s and dropped the browser to 19 fps. Not
  yet measured on Render.
- 2026-12-27: Going AFK in a private room only costs you that race: you're put in
  the next one (`"queued"`) instead of out until you press Play, so a viewer who
  looks away for a moment isn't out for the rest of the stream. Someone who is
  really gone drops out again 10 seconds into each race. The lobby is unchanged.
  This covers the AFK host too, so `RaceState.hostAfk` is gone.
- 2026-12-27: Your own row in the racer list has a light grey background.
- 2026-12-27: In races with more than 10 racers, the large WPM display also shows your
  live rank ("#3 of 26") beside the number.
- 2026-12-27: Fixed: anyone could kick another player out, in the lobby too. A
  tab's `clientId` lets it replace its own older session, but was also synced to
  everyone, so joining with a copied one threw its owner out. It now stays on the
  server; others get a hash of it, `Player.publicId` (chat announcements use it
  as `ChatMessage.aboutPlayer`).
- 2026-12-27: Private rooms, last step: the creator can kick a player by clicking
  their name (in the list or the chat; it asks first), and has a "Viewers can chat"
  switch above the chat.
  - A kick lasts until the room closes and covers the whole browser: each has a random
    id (`typingRace.browserId`), sent when joining a private room and kept on the
    server. A private window gets around it; without accounts, that can't be prevented.
  - Someone standing in for an absent host gets neither, so a viewer can't take over
    a stream's room. If chat was off when the creator left, it stays off.
- 2026-12-28: Clicking a player's name now opens a small menu (`#playerMenu`) instead
  of asking to kick. New actions go in `PLAYER_ACTIONS`; mute (host) and ignore (for
  everyone) are planned.
  - Kick: they're out but may come back. There's no rejoin button, and the link leaves
    their address bar, so they have to find it again. No confirmation.
  - Ban: what kick used to be (see above). It asks first, as it can't be undone.
  - The server says which it was (`"removed"`) before closing the connection, because
    a page that loses its connection otherwise rejoins by itself.
- 2026-12-28: Going from a private room to the public lobby asks first. Every
  question like this (`ask()`) also closes with its X or a click outside.
- 2026-12-28: The header above the sidebar slides open and closed with it (before, it
  appeared at once) and is no longer 1px wider. The WPM chip, avatar and name keep
  their places when the sidebar is collapsed. Opening it no longer flashes a page
  scrollbar, which nudged the header (`overflow-x: clip` on `.layout`).
- 2026-12-28: "Create room" is in the header on compact layouts too, left of the WPM
  chip, instead of in the typing panel's corner. Icon only up to 560px wide. To fit,
  the logo is smaller up to 420px, and up to 380px your name is hidden while the
  button shows (the avatar stays; the name can be changed in Settings).
- 2026-12-28: Fixed: pressing Play on a phone could leave the race text off screen.
  When the browser slid the page up to show the typing box, `updateKeyboardInset()`
  took that for "no keyboard" and kept the page at full height. It now measures the
  keyboard alone and moves the page along with the slide (`--kb-pan`).
- 2026-12-28: No more flicker when the phone keyboard opens. The page makes room for
  it as soon as a field gets focus, so the browser has no reason to slide the page.
  The keyboard's height is remembered per browser (`typingRace.kbHeights`); the
  first time it's a guess.
- 2026-12-28: Up to 440px wide the header has no logo, which leaves room for the full
  name (replaces the smaller logo and hidden name from earlier today).
- 2026-12-28: The same for the keyboard closing (leaving a race): the page grows back
  as soon as the field loses focus, not once the keyboard is gone. It waits up to 3
  seconds for a slow keyboard; giving up sooner made the page shrink and grow again.
- 2026-12-28: Pasting or dropping text into the typing box is blocked. Phone
  suggestions and swipe typing still work. Client-only, so it stops casual cheating,
  not a modified client. Some Android keyboards insert clipboard text as if it were
  typed, which can't be told apart from a suggestion.
- 2026-12-28: Hovering the header avatar only zooms it slightly now; the red pencil
  badge and the square background are gone (user preference).
- 2026-12-28: The WPM calendar tints faster days crimson instead of teal (user preference),
  and today's outline is the text color, so it stands out from the tint.
- 2026-12-29: On compact layouts Auto-join is in the bottom bar, between Play and the
  chat button, instead of inside the chat sheet. It's hidden only while you're typing
  in the bar, to leave the typing box its room. Client-only.
- 2026-12-29: The WPM calendar colors days from red (slowest) over orange and yellow to
  green (fastest), compared with your own other days (user preference; was crimson only).
- 2026-12-29: All race texts rewritten (502) because the old ones read as AI-written: 500 of
  501 were a single sentence, mostly general wisdom. The new ones are short scenes, jokes and
  facts, about 100 characters on average instead of 122. Some false facts were dropped. Rules
  for adding more are at the top of `quotes.ts`.
- 2026-12-30: Fixed overlapping elements on very short screens (high browser zoom), worst for a
  private room's host. The status slot no longer shrinks below its content. As height runs out
  things step aside instead: the host's screen drops tracks and text, then "Copy link" moves
  beside the Start button; a race keeps just the WPM and the text. Client-only.
- 2026-12-30: "Show racers on text" no longer widens the line spacing on short screens (430px
  high or less); the racers' emoji are smaller there instead. Removed the "Press Play to start a
  race" line: the button says it.
- 2026-12-30: Very narrow windows (half a screen at 300% zoom and up, 260px wide or less) have their own
  layout: Play is the biggest button, Auto-join moves into the top row of the chat sheet, your name is
  only in Settings, and the prompts in the typing box use shorter wording. People watching a race on a
  short screen can get a single line of text instead of a cut-off second one. Client-only.
- 2026-12-30: On very short screens (245px or less) the chat view is only messages and the input; the
  host's "Viewers can chat" is at the top of the players view there. Client-only.
- 2026-12-30: The WPM calendar fits any window without scrolling. What a day shows depends on the room
  it has (container queries on `#calBody`): average, date and races, down to just a whole number. The
  tooltip keeps the exact values. Client-only.
- 2026-12-30: On very short screens, where the host's invite button sits beside "Start race" without the
  link, it reads "Invite players" ("Invite" if narrow) and is grey and smaller. It keeps its size when it
  says "Link copied". The host's "Join race" is
  red while nobody is in the race, since Start can't be pressed then. Client-only.
- 2026-12-30: The host's Start button keeps its size when they join or leave the race. Client-only.
- 2026-12-30: Fixed: on short screens the text no longer scrolled along with the racers while you watched.
  It relied on repaints of the text, which are skipped since 2026-08-02 when only others progress. Client-only.
- 2026-12-30: Fixed: with a see-through panel, a sliver of the line that just scrolled away showed above the
  text. `#quoteClip` now cuts it off, replacing `#quoteTopMask`, which painted over it. Client-only.
- 2026-12-30: The race tracks keep a faint grey bar when the panel is see-through, instead of disappearing
  completely. The shared track still only fills with your own progress (user preference). Client-only.
- 2026-12-30: Fixed: with a background image, Settings and the avatar picker were squashed to 2px in short
  windows (560px or less). On compact layouts the header's blur is now on `header::after`. Client-only.
- 2026-12-31: On compact layouts the typing panel no longer sticks to the header: the middle of the text sits
  slightly above the middle of the screen, and stays there when racers join (the panel grows upward). With
  little height the panel starts at the top, as before. Client-only.
- 2026-12-31: Fixed: on compact layouts, once the header was hidden for a race it stayed hidden until the race
  was over, even when there was room for it again. Client-only.
- 2026-12-31: The spot of the countdown is never empty during a race: if you're watching (or have the large WPM
  display off) it shows the time left, then the time to the next race, so the tracks no longer jump when a race
  starts. The corner clock is only there while your WPM takes that spot. Client-only.
- 2026-12-31: On compact layouts the +/- badge of the WPM chip shows below the chip, since it was cut off at the
  top of the screen. Client-only.
- 2027-01-01: The host's button always says "Start race"; after a race it used to say "Start next race". Client-only.
- 2027-01-01: When "All tracks" falls back to the shared track (short screens, big races), racers are always shown as
  emoji on the track. "Racer markers: Caret" only applies if you chose the shared track yourself. Client-only.
- 2027-01-01: No explanatory text beside controls (user preference): the line under "Start race", the descriptions in
  Settings and the "Type the text above..." prompt before a race are gone. What a label can't say is in its tooltip.
  Only prompts for someone who is stuck remain ("Start typing", "Tap to type", "Fix errors"). Client-only.
- 2027-01-01: Your daily average updates as soon as you finish, not once the whole race is over. Client-only.
- 2027-01-01: Editing your name in the header no longer moves anything or hides the WPM chip; the layout only changes
  once the new name is saved. Client-only.
- 2027-01-01: The header shows your whole name whenever there's room for it, on every layout. Client-only.
- 2027-01-01: In a private room the header has "Leave room" where the lobby has "Create room" (it was a house icon in the
  sidebar). The host no longer gets "Copy room link" in the sidebar, since the typing panel has it; everyone else still
  does. Client-only.
- 2027-01-01: You can join a race until the moment it starts. Before, Play turned into "Join Next Race" for the countdown's
  last 3 seconds.
- 2027-01-01: Auto-join is now a switch in Settings (Race view) instead of a button in the main view: most people race at
  their own pace, and few want to go back to back. Beside Play was tried first. Client-only.
- 2027-01-01: In the lobby your results stay up until you press "Next race" (right of your WPM) or "Spectate", instead of
  switching away after 3 seconds (user decision, after automatic spectating). The room still moves on by itself; the
  client shows a copy of the finished race (`heldResults`). "Next race in" only shows when you're in that race. Pressing
  "Next race" skips the rest of the results, unless someone with Auto-join is still looking at theirs.
- 2027-01-01: While you watch a countdown or a race, the number is centered and the join button is right of it, as on your
  results. Client-only.
- 2027-01-01: "next race" in the racer list is right-aligned, like the WPM numbers. Client-only.
- 2027-01-01: The typing box says how to play during the countdown, in the longest wording that fits (not with
  Warm-up typing on). Client-only.
- 2027-01-01: Places are small keys instead of "#1" (`placeBadge`): gold, silver and bronze for the top three, a grey tile
  for the rest. They sit on the start of the track, or before the emoji in the sidebar, where the spot is kept free during
  the race, so names never move. Someone's place shows as soon as they finish, and yours also as a big "1st"
  key left of your WPM, mirroring "Next race", with a crown if you won. Racing alone shows none; "DNF" gets no medal. Client-only.
- 2027-01-01: If you're in the next race while another one runs, you see a greyed-out track of yours below the others ("next
  race" instead of WPM, left out if there's no room) and the typing box, switched off, saying you're in the next race. Client-only.
- 2027-01-01: Fixed: results (and the score for the daily average) could get lost if someone pressed "Next race" in the
  same instant the race ended.
- 2027-01-01: "Leave room" no longer asks first (user preference): the browser's back button returns to the room. Client-only.
- 2027-01-01: Removed "1st of 125, faster than 124 players" under your WPM on the results (user preference): the place key beside
  it and the sidebar's racer count already say it. Client-only.
- 2027-01-01: Fixed: the host's WPM no longer moves left when a private room's race ends. It stays centered, with "Start race"
  on the right and the place key on the left, as in the lobby (not on screens under 296px high). Client-only.
- 2027-01-01: Your place key left of the WPM is at its final spot from the moment you finish, instead of moving left when the
  race ends (not on screens under 296px high). Client-only.
- 2027-01-01: In a private room, someone who went AFK keeps saying "AFK" through the results, in the tracks and the sidebar,
  instead of "next race": everyone there is in the next race anyway. Client-only.
- 2027-01-01: The sidebar stays at 150% zoom on touchscreen PCs: the compact layout's height limit for touchscreens is now 450px
  (was 520), just above the largest phones held sideways. Client-only.
- 2027-01-01: Fixed: changing your emoji or name while your lobby results are up now shows on the tracks too. Client-only.
- 2027-01-01: Changing your name or emoji also updates your older chat messages and announcements ("X joined the lobby"), for
  everyone. Messages of players who left keep the last name and emoji they had.
- 2027-01-01: Races have no time limit anymore (user decision): 60 seconds cut slow typists off, and idle players are taken
  out after 10 seconds anyway. The clock and "DNF" are gone with it; people watching see "Race in progress" instead.
- 2027-01-01: The countdown is 5 seconds instead of 10 if nobody else is there.
- 2027-01-01: Short messages pop up over the race view (`#toast`, `showToast`): why you're out after going idle (the server's
  `"idle"` message), and connection trouble that lasts over 1.5 seconds. The chat no longer has status lines ("Connected.",
  "Sound is blocked..."): nothing is said while all is well (user preference).
- 2027-01-01: A lost connection is retried until it's back. Before, a page that failed to connect needed a reload. Client-only.
- 2027-01-01: "Spectate" is called "Leave race" from the countdown on. On results and while waiting for a host it's still
  "Spectate". Space or Enter after clicking Play no longer presses it again. Client-only.
- 2027-01-01: Phones held sideways show just the WPM and the text while the keyboard is up (`data-kb-tight`). Checked with a
  simulated keyboard only. Client-only.
- 2027-01-01: The chat survives a refresh (`typingRace.chatLog`, per tab and room), and stays at the newest message when a
  desktop window gets shorter. Client-only.
- 2027-01-01: On phones in a private room, your last word no longer stays in the typing box after you finish, and "Tap
  anywhere to type" waits until the host has started. "Next race in" is in the top right corner on compact layouts, as the
  winner's crown covered it. Client-only.
- 2027-01-01: Shared links have a preview (title, text and `client/preview.png`); room links say "You're invited to a typing
  race". The picture's address comes from Render's `RENDER_EXTERNAL_URL`.
- 2027-01-01: People watching a race see "Next race in ~15" instead of "Race in progress" (in a private room "Race ends in
  ~15", as the host decides when the next one starts). The server estimates it from how long the slowest racer still needs at
  their speed so far (`tickRaceEstimate`), and sends it in `countdown`.
- 2027-01-01: The Colyseus client library is served from our own server instead of unpkg.com. The site no longer breaks when
  unpkg is down or blocked, or when a new version comes out. Update the copy together with the server's Colyseus.
- 2027-01-01: Fixed: "Reconnecting…" could stay up forever. Connection attempts had no time limit, so one that hung blocked all
  later ones. Now each is given up after 3 seconds (longer after every failure) and retried at least every 5. The Colyseus
  library's own reconnecting is off; `recoverConnection` is the only one. You keep your session and typed text if you're back
  within 20 seconds. The page also pings the server every 2 seconds, as a dead connection can look open for minutes.
- 2027-01-01: The number of racers sits right after "Racers", like the one after "Watching". Client-only.
- 2027-01-01: A crown and a number after a player's name, among the racers and those watching, show how many races they've won
  this visit (`Player.wins`). Nothing for zero.
- 2027-01-01: "Start race" and "Next race" are level with your place and WPM at every window size. Below 1150px they used to sit
  12px lower, to stay clear of "Spectate". Client-only.
- 2027-01-01: In races with more than 10 racers, if the sidebar has no room for the top 3 plus the people around you, it lists just
  the top 3 and you (below the dashed line), instead of rows cut off halfway. Client-only.
- 2027-01-01: In races with more than 10 racers, the sidebar lists everyone in the results, and during the race if you're
  watching (was: the top 10), scrolling if needed. Your own row stays in view. Whenever the racer list scrolls, it shows whole
  rows only. Watchers get the full list once a second, to keep big races light.
- 2027-01-01: Your live rank is just "26th" (was "26th of 30"), left of your WPM in grey. When you finish, the place key appears
  around it. Client-only.
- 2027-01-01: The hover box around your name in the header is only as wide as the name, also for short names. Client-only.
- 2027-01-01: Less lag in races with many players: on a browser slowed down 4x, 30 racers with live carets run at 2 to 3 times the
  frame rate. Whatever moves during a race now does so by `transform`; `left` and `width` laid out the
  page on every frame. Server updates are drawn at most once per frame (`queueRender`). Client-only.
- 2027-01-01: Your live rank shows from the start of the race instead of after 4 seconds. Client-only.
- 2027-01-01: Fixed: when you were first, the racer list couldn't be scrolled to its top, so your row covered the second. Client-only.
- 2027-01-01: The field for editing your name in the header is exactly as big as the hover box. Client-only.
- 2027-01-01: "Show racers on text" shows everyone's live caret in races of up to 30 racers, from the start (was: only 5 rivals above
  10 racers). Above 30 it's still the rivals: all of them would cover the text and lag on slow devices. Client-only.
