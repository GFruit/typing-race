/**
 * RaceRoom.ts: the shared typing-race room.
 *
 * Step 1 scope (presence only):
 *   - Everyone who connects is added to state as a spectator ("watching").
 *   - A "setStatus" message lets a client join the next race / go back to
 *     spectating. The SERVER is the only place status actually changes.
 *   - When a client disconnects, they're removed from state.
 *
 * Step 2 scope (this file, added on top): phase lifecycle + a quote.
 *   - `state.quote` always has something in it: a fresh one is picked on
 *     room creation and every time the room settles back to "waiting", so
 *     the upcoming race's text is visible even before anyone has queued.
 *     That same quote then carries unchanged through "countdown" into
 *     "racing" once at least one player opts in.
 *   - Joining the race being set up ("watching" -> "racing") is only allowed
 *     during "waiting"/"countdown", no jumping into one already live (see the
 *     "Next-race" scope note below for what happens instead). Bailing out
 *     ("racing" -> "watching") is always allowed, even mid-race.
 *
 * Step 3 scope (this file, added on top): typing + progress.
 *   - Clients send their raw current input via "typeProgress"; the server
 *     never trusts it directly. It recomputes how many leading characters
 *     match `state.quote` and derives `progress`/`wpm` from that. A client
 *     can't just claim "100% done" without having actually typed it.
 *   - `wpm` also ticks on a server-side interval (not just on keystrokes), so
 *     it visibly decays if a racer stops typing instead of freezing.
 *
 * Step 4 scope (this file, added on top): results + auto next race.
 *   - The race ends (phase -> "finished") when every racer has finished. There's
 *     no time limit: slow typists get to finish, idle ones are taken out (below).
 *   - `state.countdown` is reused to count down RESULTS_SECONDS while results
 *     are shown; when it hits 0 the room returns to "waiting" and
 *     immediately re-checks whether a new race can start right away (anyone
 *     still queued stays queued, no need to re-join for back-to-back races).
 *   - A racer who sends no "typeProgress" at all for INACTIVITY_TIMEOUT_MS
 *     (measured from race start, or their last keystroke) is auto-moved to
 *     "watching", same as if they'd clicked Spectate themselves, and flagged
 *     `afk` so clients can keep their leaderboard row in place (tagged "AFK"
 *     instead of wpm) rather than have it vanish and reshuffle the rest of
 *     the list. Reset at the start of every race.
 *
 * Step 5 scope (this file, added on top): chat, then reconnection.
 *   - Chat: always available regardless of phase; it's cosmetic, not part of
 *     the race, so there's no reason to gate it. Sanitized the same way as
 *     names (trim, length cap). History lives in `state.chat` and is capped
 *     at CHAT_HISTORY_LIMIT, so new joiners get recent backlog for free via
 *     the normal state sync rather than needing a separate request.
 *   - Reconnection: an abrupt disconnect (refresh, network blip, tab close)
 *     doesn't remove the player right away. `onDrop` gives them
 *     RECONNECTION_GRACE_SECONDS to reconnect with the very same sessionId,
 *     so their Player entry (and thus race progress, and chat "is this me"
 *     identity) carries over untouched. Only if that window elapses without
 *     a reconnect does `onLeave` run the real cleanup. Note this is orthogonal
 *     to the existing AFK handling: a still-racing player who doesn't resume
 *     typing within INACTIVITY_TIMEOUT_MS still gets AFK-tagged as usual
 *     while disconnected - reconnection is about not losing your seat and
 *     identity, not about exempting you from the race's own idle handling.
 *
 * One lobby (this file, added on top):
 *   - There is exactly ONE public lobby, shared by everyone, with no racer limit.
 *     It's opened at server start (see index.ts), stays open while empty, and
 *     onCreate refuses to make a second. This replaced capped rooms with
 *     matchmaking, merging, lobby switching, seat holds and a waiting list:
 *     the site is small, and splitting its visitors up made it look empty.
 *   - A single racer is enough to start the countdown, however many people are
 *     watching. Once running, the countdown/race only resets if EVERY racer
 *     drops out; losing some just continues with whoever's left.
 *
 * Next-race scope (this file, added on top): the "queued" status.
 *   - Opting in is never refused. When you can't be added to the race being set
 *     up - during a live race or a results screen (see `acceptsNewRacers()`) -
 *     `setStatus({racing:true})` makes you "queued": you sit the current race
 *     out and `promoteQueuedRacers()` moves you into the next one when the room
 *     settles back to "waiting".
 *   - `countRacers()` counts "racing" only, so a queued player can never start
 *     or sustain a race they aren't in.
 *
 * Private rooms (this file, added on top): the same class, registered a second
 * time as "private_room" (see `isPrivate`).
 *   - Reached by link (/r/<code>). Joining a code nobody is in opens that room,
 *     and it closes when the last player leaves, so a link never goes dead.
 *   - Everyone is in the race: arriving opts you in, and finishing keeps you in.
 *     Only pressing Spectate or going AFK takes you out, until you press Play.
 *   - Races start when the host says so ("startRace"), and results stay up until
 *     then. Whoever created the room is the host, proven by a secret key (see
 *     roomCodeFor); while they're away someone else stands in (see updateHost).
 *   - Only the creator, not a stand-in, can kick or ban players and turn chat off
 *     ("kick", "ban", "setChat").
 */
import { createHash, randomBytes } from "crypto";
import { Room, Client, CloseCode, ServerError } from "colyseus";
import { Delayed } from "@colyseus/timer";
import { RaceState, Player, ChatMessage } from "./schema/RaceState";
import { Encoder } from "@colyseus/schema";
import { QUOTES } from "./quotes";
import { pickGroup, pickRivals } from "./raceGroup";

// Room for the full state of a room with hundreds of players (the default is 8 KB).
Encoder.BUFFER_SIZE = 64 * 1024;

// More racers than this: see RaceState.grouped and RaceState.bigRace.
const GROUPED_ABOVE = 10;
const BIG_RACE_ABOVE = 100;
// How far into a race everyone's rivals are picked: speeds have to settle first.
const RIVALS_AFTER_MS = 4000;
const GROUP_SEND_MS = 200;
// Ranks and groups change once per this many sends, so rows don't jump around.
const SENDS_PER_RANKING = 5;

const COUNTDOWN_SECONDS = 10;
const ALONE_COUNTDOWN_SECONDS = 5; // nobody else here to wait for
// A curated pool of racer avatars, used for two things: the random avatar
// each player gets on join (see onJoin), and the quick-pick suggestions the
// client shows in its picker. Players are NOT limited to this list - the
// "setEmoji" handler accepts any emoji (see isEmoji) - so it's just a
// pleasant starting set, not the set of allowed values.
const EMOJIS = [
  "🚀", "🏎️", "🐎", "🐆", "🐇", "🦊", "🐢", "🐌", "🦄", "🐉", "🦕", "🐬",
  "🦅", "🦉", "🐝", "🦋", "🚗", "🚴", "🏃", "⚡", "🔥", "⭐", "👾", "🤖",
  "🎮", "🐙", "🦈", "🐧", "🦁", "🐯", "🐸", "🍕",
];

function randomEmoji(): string {
  return EMOJIS[Math.floor(Math.random() * EMOJIS.length)];
}

// A pool of plausible display names for admin-spawned test bots (see the
// "spawnBots" handler). Purely so a generated field reads like a real lobby
// rather than "bot1, bot2, ..."; the admin knows they're bots because they
// spawned them. Nothing gameplay-facing keys off these.
const BOT_NAMES = [
  "Alex", "Sam", "Jordan", "Riley", "Casey", "Morgan", "Taylor", "Jamie",
  "Quinn", "Avery", "Parker", "Reese", "Rowan", "Skyler", "Emerson", "Finley",
  "Hayden", "Kai", "Nova", "Sage", "Blake", "Drew", "Elliot", "Frankie",
  "Charlie", "Dakota", "Lennon", "Micah", "Remy", "Sol", "Wren", "Zephyr",
];

function randomBotName(): string {
  return BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)];
}

/** Coerces a possibly-missing/garbage client value to an integer in [min, max]. */
function clampInt(value: unknown, min: number, max: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

/**
 * Loose "is this a single emoji, and nothing but" check, so a client can pick
 * ANY emoji for its avatar (not just the EMOJIS quick-pick pool) while still
 * being prevented from stuffing arbitrary text/markup into Player.emoji.
 * Accepts pictographic characters plus the usual emoji building blocks - ZWJ,
 * the emoji variation selector, skin-tone modifiers, regional indicators
 * (flags), and keycap sequences (0-9 # * followed by U+20E3) - and caps the
 * total code-point count so a whole run of emoji (or a sentence) can't be
 * crammed in either. Requires at least one actually-pictographic code point,
 * so bare digits/joiners on their own are rejected.
 */
function isEmoji(s: string): boolean {
  const cps = Array.from(s);
  if (cps.length === 0 || cps.length > 12) return false;
  let hasPictographic = false;
  for (const ch of cps) {
    const cp = ch.codePointAt(0)!;
    if (/\p{Extended_Pictographic}/u.test(ch)) { hasPictographic = true; continue; }
    if (cp >= 0x1f1e6 && cp <= 0x1f1ff) { hasPictographic = true; continue; } // regional indicators (flags)
    if (cp === 0x20e3) { hasPictographic = true; continue; }                  // keycap combiner (1️⃣, #️⃣): marks a keycap emoji
    if (cp === 0x200d || cp === 0xfe0f) continue;                             // ZWJ, VS16
    if (cp >= 0x1f3fb && cp <= 0x1f3ff) continue;                             // skin-tone modifiers
    if ((cp >= 0x30 && cp <= 0x39) || cp === 0x23 || cp === 0x2a) continue;   // 0-9 # * (keycap bases)
    return false;
  }
  return hasPictographic;
}
const RESULTS_SECONDS = 3;
const INACTIVITY_TIMEOUT_MS = 10_000;
// What a racer is assumed to type at until their own speed says enough (see secondsToRaceEnd).
const TYPICAL_WPM = 40;
const CHAT_HISTORY_LIMIT = 50;
const CHAT_MESSAGE_MAX_LENGTH = 200;
// Reconnection grace windows (see onDrop). A tab close and a page refresh are
// indistinguishable at close time - both send a *clean* WebSocket close (1001
// "going away") and there's no client/browser signal that says which - so a
// close can never be made truly instant: whatever window a refresh needs to
// reconnect, a close has to wait out too, or every refresh flickers the player
// out and back in (the churn behind the reverted "pagehide" fix - see
// client/index.html). What we CAN do is split by *how* the socket closed:
//   - UNLOAD_GRACE_SECONDS: a clean close (tab close OR refresh). Kept short -
//     just long enough for a normal refresh's reconnect handshake to land - so
//     a real close disappears from the roster quickly.
//   - RECONNECTION_GRACE_SECONDS: an ABNORMAL close (code 1006 / a ping-timeout
//     terminate - i.e. a genuine network blip, which never sends a clean close
//     frame). This has to be long enough for the client SDK's OWN automatic
//     reconnection to actually LAND, or reconnecting is impossible: the SDK
//     retries on an exponential backoff over tens of seconds
//     (@colyseus/sdk's Room.reconnection), so a 2s window here (the old value)
//     meant the server destroyed the session before the second retry, and
//     every retry afterward hit a session that no longer existed - the client
//     sat "reconnecting" against a corpse until the SDK exhausted all 15
//     retries (~55s), buttons frozen, with a reload the only real recovery.
//     20s comfortably covers the SDK reconnecting through a real blip. The
//     seat is held that long for a truly-dead abnormal close too, but those
//     are rarer than clean closes (which the beacon already clears fast), and
//     holding a seat 20s beats making reconnection impossible.
const UNLOAD_GRACE_SECONDS = 1.5;
const RECONNECTION_GRACE_SECONDS = 20;
// Admin testing tool (see the "spawnBots"/"clearBots" handlers and
// client/index.html's admin panel). ADMIN_KEY gates every bot action: it must
// be set in the environment (Render dashboard env var, or `$env:ADMIN_KEY=...`
// locally) for the feature to work at all - unset means the handlers no-op, so
// the safe default is "off". A request's `key` must equal it exactly.
const ADMIN_KEY = process.env.ADMIN_KEY || "";
// Guardrails on a spawn request so a stray/huge value can't wedge a room.
const BOT_MAX_TOTAL = 40;      // most bots one spawn call may add at once
const BOT_MIN_WPM = 10;
const BOT_MAX_WPM = 250;
// Each bulk-spawned bot's own speed is jittered this fraction around the
// requested average, so a spawned field doesn't move in lockstep. This is a
// one-time, between-bot spread applied at spawn; it is NOT the same as a custom
// bot's `variance` (see below).
const BOT_WPM_VARIANCE = 0.15;
// A personalised ("custom") bot carries its own `variance`: how much its speed
// wobbles OVER THE COURSE of a race, as a fraction of its target wpm (0 = types
// at a perfectly steady rate; higher = more fluctuation). Capped below 1 so the
// instantaneous rate always stays positive and progress stays monotonic (see
// tickBots' wobble integral). Bulk bots use 0 here - steady during the race,
// exactly as before.
const BOT_MAX_VARIANCE = 0.9;
// Period of that speed wobble. Each custom bot gets a random phase so no two
// wobble in lockstep; the amplitude is its `variance`.
const BOT_WOBBLE_PERIOD_MS = 4000;
// Longest random "reaction time" before a bot starts typing at race start, so
// they don't all leave the line on the same frame.
const BOT_MAX_START_DELAY_MS = 1200;

// Private room codes, as they appear in the link.
export const ROOM_CODE_PATTERN = /^[a-z0-9]{4,16}$/;
const ROOM_CODE_CHARS = "abcdefghjkmnpqrstuvwxyz23456789"; // no look-alikes (i/l/1, o/0)

/**
 * The room code that belongs to a host key. Deriving it means the server can
 * recognize a room's creator without storing anything, so they're still the host
 * after the room has closed or the server has restarted.
 */
function roomCodeFor(hostKey: string): string {
  const hash = createHash("sha256").update(hostKey).digest();
  return Array.from(hash.subarray(0, 8), (b) => ROOM_CODE_CHARS[b % ROOM_CODE_CHARS.length]).join("");
}

/** A new room's code and the key that makes its creator the host. */
export function newRoom(): { code: string; hostKey: string } {
  const hostKey = randomBytes(16).toString("hex");
  return { code: roomCodeFor(hostKey), hostKey };
}

// How onAuth refuses someone who was banned. client/index.html checks for it.
const BANNED_CODE = 4403;

/** The id other players know a browser tab by. */
function publicIdFor(clientId: string): string {
  return createHash("sha256").update(clientId).digest("hex").slice(0, 32);
}

export class RaceRoom extends Room {
  // Every open room, by roomId.
  private static open = new Map<string, RaceRoom>();

  // Set once in onCreate. False for the public lobby.
  private isPrivate = false;
  private code = "";
  // Sessions that proved they created this room (private rooms only).
  private ownerSessions = new Set<string>();
  private hostPublicId = ""; // the current host's Player.publicId
  // Which browser each session is in, and the browsers that were banned. The id is
  // made up by the browser, so a private window gets around it. Forgotten when the
  // room closes.
  private browserBySession = new Map<string, string>();
  private bannedBrowsers = new Set<string>();
  // Players kicked or banned whose connection isn't gone yet.
  private removedSessions = new Map<string, { ban: boolean }>();

  // The synchronized state. Do NOT reassign this later; always mutate it
  // (e.g. this.state.players.set(...)), never `this.state = ...`.
  state = new RaceState();

  // Ephemeral, server-only, NOT part of synchronized state.
  private countdownTimer: Delayed | null = null; // whatever drives state.countdown: one wait per phase, never two at once
  private wpmTicker: Delayed | null = null;
  // Admin testing bots (see the "spawnBots" handler). Server-only, per the
  // state-minimalism rule: bots are ordinary synced `Player` entries, but
  // "which players are simulated" and each one's target speed are bookkeeping
  // clients never need. `botTicker` drives their typing during a live race.
  private botSessions = new Set<string>();
  // Per-bot simulated typing: target `wpm`, a reaction `startDelayMs`, and a
  // `variance`/`phase` pair that drives the in-race speed wobble (see tickBots).
  // variance is 0 for bulk bots (steady) and admin-chosen for custom bots.
  private botSim = new Map<string, { wpm: number; variance: number; phase: number; startDelayMs: number }>();
  private botTicker: Delayed | null = null;
  private nextBotId = 1;
  // Admin testing switch (see the "setAfkKick" handler and client's Testing
  // panel): when true, tickRace()'s inactivity sweep never moves an idle racer
  // to spectating, so you can sit on a race and watch it without being kicked.
  // Off by default and admin-gated, exactly like the bot tools; nothing about
  // it is synced (it only changes server-side sweep behaviour).
  private afkKickDisabled = false;
  private raceStartedAt = 0;
  private estimateWaits = 0; // seconds in a row tickRaceEstimate has stood still
  private correctCharsBySession = new Map<string, number>();
  private lastActivityBySession = new Map<string, number>();
  private nextPlace = 1;
  // Grouped races only: who is where, and which racers each session is shown.
  private groupTimer: Delayed | null = null;
  private groupSends = 0;
  private raceOrder: string[] = [];
  private rankBySession = new Map<string, number>(); // 0 = first
  private groupBySession = new Map<string, string[]>();
  private rivalsBySession = new Map<string, string[]>(); // kept for the whole race
  // Hands out Player.slotOrder: bumped every time someone opts into racing,
  // so the stamps read as "who opted in first". Never reset -
  // it's an ordering key, not a count, and reusing a number would let a new
  // racer tie with (and so reorder against) an existing one.
  private nextSlotOrder = 1;
  // sessionIds we've force-terminated in response to a leave beacon (see
  // handleLeaveBeacon). onDrop consumes this to give those the SHORT unload
  // grace: the terminate surfaces as an abnormal 1006 close, which would
  // otherwise look like a network blip and get the longer grace.
  private beaconLeaving = new Set<string>();
  // Who has "auto-join" on: their sessionId sits here while they want to be
  // kept in every race back-to-back, instead of dropping to spectating once a
  // race ends (the default - see demoteFinishedRacers). Purely a per-player
  // preference the client owns (localStorage) and re-asserts on every join and
  // whenever it's toggled (the "setAutoRace" message); server-only and
  // ephemeral, since nobody else needs to see it - it only ever decides that
  // one player's own post-race status. Cleaned up in onLeave.
  private autoRaceSessions = new Set<string>();

  onCreate(options: any) {
    this.isPrivate = this.roomName === "private_room";
    // Clients can ask Colyseus for a new room directly, so these are enforced
    // here rather than assumed: one lobby, and one room per code.
    const others = [...RaceRoom.open.values()];
    if (this.isPrivate) {
      this.code = String(options?.code ?? "");
      if (!ROOM_CODE_PATTERN.test(this.code)) throw new Error("Invalid room code.");
      if (others.some((r) => r.code === this.code)) throw new Error("That room is already open.");
    } else {
      if (others.some((r) => !r.isPrivate)) throw new Error("There is only one lobby.");
      // Stay open while empty: the next visitor joins this same room.
      this.autoDispose = false;
    }
    RaceRoom.open.set(this.roomId, this);
    this.state.phase = "waiting";
    this.assignNewQuote();
    console.log("[RaceRoom] created:", this.roomId);
  }

  /**
   * Message handlers (Colyseus 0.17 style).
   * These are arrow functions so `this` refers to the room instance.
   * Clients trigger them with room.send("setStatus", { racing: true }).
   */
  messages = {
    setStatus: (client: Client, payload: { racing?: boolean }) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return; // unknown client, ignore

      const wantsToRace = !!payload?.racing;

      // Backing out is always allowed, from a live race or from the next one.
      if (!wantsToRace) {
        player.status = "watching";
        player.playAgain = false;
        this.onRosterChanged();
        return;
      }

      // "Next race", from someone whose race is over. Private rooms keep everyone
      // in anyway.
      if (player.status === "racing" && !this.isPrivate &&
          (this.state.phase === "finished" || (this.state.phase === "racing" && player.finished))) {
        player.playAgain = true;
        // Don't make them sit out the results, unless an auto-joiner is still looking
        // at theirs. (Everyone else keeps their own results up, see the client.)
        const someoneReading = [...this.state.players].some(([id, p]) =>
          p.status === "racing" && !p.playAgain && this.autoRaceSessions.has(id));
        if (this.state.phase === "finished" && !someoneReading) {
          // The race may have ended a moment ago: make sure everyone gets their results.
          this.broadcastPatch();
          this.endResults();
        }
        return;
      }

      // Already in: opting in again is a no-op. Without this a duplicate message
      // would re-stamp slotOrder and jump them to the back of the list.
      if (player.status !== "watching") return;

      this.optIn(player);
      this.onRosterChanged();
    },

    // The host starts the next race, from the waiting room or from the results.
    startRace: (client: Client) => {
      if (client.sessionId !== this.state.hostId) return;
      if (this.state.phase !== "waiting" && this.state.phase !== "finished") return;
      const anyoneIn = [...this.state.players.values()].some((p) => p.status !== "watching");
      if (!anyoneIn) return;
      if (this.state.phase === "finished") this.resetToWaiting(); // brings in the "queued"
      this.startCountdown();
    },

    // The creator removes a player, who may come back.
    kick: (client: Client, payload: { id?: string }) => {
      this.removePlayer(client, String(payload?.id ?? ""), false);
    },

    // The same, but they can't come back while the room is open.
    ban: (client: Client, payload: { id?: string }) => {
      this.removePlayer(client, String(payload?.id ?? ""), true);
    },

    // The creator turns chat off for everyone else, or back on.
    setChat: (client: Client, payload: { on?: boolean }) => {
      if (this.ownerSessions.has(client.sessionId)) this.state.chatOff = !payload?.on;
    },

    // Toggle "auto-join" for this client (see autoRaceSessions): when on,
    // the player is kept racing back-to-back rather than dropped to spectating
    // when a race ends. Pure preference - it changes nothing about the current
    // race and only takes effect at the next race boundary (demoteFinishedRacers),
    // so there's no phase gate and no roster re-eval to do here. Idempotent.
    setAutoRace: (client: Client, payload: { on?: boolean }) => {
      if (!this.state.players.has(client.sessionId)) return; // unknown client
      if (payload?.on) this.autoRaceSessions.add(client.sessionId);
      else this.autoRaceSessions.delete(client.sessionId);
    },

    // Lets a client rename itself at any time, including mid-race; it's a
    // cosmetic label only, so there's no need to lock it to any phase.
    setName: (client: Client, payload: { name?: string }) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      const name = (payload?.name ?? "").toString().trim().slice(0, 20);
      player.name = name || "guest";
    },

    // Lets a client pick its own racer avatar, any time. Cosmetic only, so no
    // phase gate. Any single emoji is accepted (see isEmoji); anything that
    // isn't one is silently ignored, so Player.emoji can never hold arbitrary
    // client-supplied text.
    setEmoji: (client: Client, payload: { emoji?: string }) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      const emoji = (payload?.emoji ?? "").toString().trim();
      if (!isEmoji(emoji)) return;
      player.emoji = emoji;
    },

    // A no-op heartbeat. A lone, idle client fires this on a timer purely so the
    // socket keeps carrying application-level traffic (see the client's
    // KEEPALIVE_INTERVAL_MS): an otherwise-silent WebSocket - nobody else here
    // to generate state patches, nobody typing to send input - can go minutes
    // with only protocol ping/pong frames, which some proxies (e.g. Render)
    // don't treat as activity and idle-close, dropping a healthy connection.
    // There is nothing to do on receipt; being received is the entire point.
    keepalive: () => {},

    sendChat: (client: Client, payload: { text?: string }) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      if (this.state.chatOff && !this.ownerSessions.has(client.sessionId)) return;
      const text = (payload?.text ?? "").toString().trim().slice(0, CHAT_MESSAGE_MAX_LENGTH);
      if (!text) return;

      const msg = new ChatMessage();
      msg.sessionId = client.sessionId;
      msg.name = player.name;
      msg.emoji = player.emoji;
      msg.text = text;
      msg.sentAt = Date.now();
      this.pushChatMessage(msg);
    },

    typeProgress: (client: Client, payload: { input?: string }) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      if (this.state.phase !== "racing" || player.status !== "racing" || player.finished) return;

      this.lastActivityBySession.set(client.sessionId, Date.now());

      // Clamp: we only ever need up to quote.length characters to score this.
      const input = (payload?.input ?? "").toString().slice(0, this.state.quote.length);
      const correctChars = this.countMatchingChars(input);
      if (this.score(client.sessionId, player, correctChars) && this.allRacersFinished()) this.endRace();
    },

    // ---- Admin testing tool (see ADMIN_KEY, and client/index.html's admin
    // panel). Both handlers are gated on the shared secret: an unset ADMIN_KEY
    // or a mismatched `key` is silently rejected, so nobody without the key can
    // spawn or clear bots even if they discover these message names. Bots are
    // real synced Player entries, so they appear and behave like ordinary
    // players to everyone in the room. ----

    // Populate the room with simulated players. `racers` of them opt in like a
    // real player would, `spectators` of them just watch, and racer bots type at
    // roughly `wpm` (jittered per bot). Replies with a "botResult" ack the panel
    // shows.
    spawnBots: (client: Client, payload: { key?: string; racers?: number; spectators?: number; wpm?: number }) => {
      if (!this.isAdmin(payload?.key)) {
        client.send("botResult", { ok: false, message: "Unauthorized (bad or missing admin key)." });
        return;
      }
      const racers = clampInt(payload?.racers, 0, BOT_MAX_TOTAL);
      const spectators = clampInt(payload?.spectators, 0, BOT_MAX_TOTAL);
      const wpm = clampInt(payload?.wpm, BOT_MIN_WPM, BOT_MAX_WPM);
      const total = Math.min(racers + spectators, BOT_MAX_TOTAL);
      if (total <= 0) {
        client.send("botResult", { ok: false, message: "Nothing to spawn (set racers or spectators above 0)." });
        return;
      }

      let addedRacing = 0;
      let addedQueued = 0;
      let addedWatching = 0;

      const wantRacer = Math.min(racers, total);
      const wantSpectator = total - wantRacer;

      for (let i = 0; i < wantRacer; i++) {
        const p = this.makeBotPlayer(wpm);
        p.status = this.acceptsNewRacers() ? "racing" : "queued";
        p.slotOrder = this.nextSlotOrder++;
        if (p.status === "racing") addedRacing++; else addedQueued++;
        this.registerBot(p);
      }
      for (let i = 0; i < wantSpectator; i++) {
        const p = this.makeBotPlayer(wpm);
        p.status = "watching";
        addedWatching++;
        this.registerBot(p);
      }

      // Starts the countdown if racer bots were added into a "waiting" room.
      this.onRosterChanged();

      const parts: string[] = [];
      if (addedRacing) parts.push(`${addedRacing} racing`);
      if (addedQueued) parts.push(`${addedQueued} queued`);
      if (addedWatching) parts.push(`${addedWatching} watching`);
      client.send("botResult", {
        ok: true,
        message: `Spawned ${total} bot${total === 1 ? "" : "s"}: ${parts.join(", ")}.`,
      });
    },

    // Add ONE personalised bot with an exact `wpm` and its own `variance` (how
    // much its speed wobbles over the race - see BOT_MAX_VARIANCE). `asSpectator`
    // drops it straight into Watching; otherwise it opts in like a real player.
    // Acked on the shared "botResult" channel the panel shows.
    spawnCustomBot: (client: Client, payload: { key?: string; wpm?: number; variance?: number; asSpectator?: boolean }) => {
      if (!this.isAdmin(payload?.key)) {
        client.send("botResult", { ok: false, message: "Unauthorized (bad or missing admin key)." });
        return;
      }
      const wpm = clampInt(payload?.wpm, BOT_MIN_WPM, BOT_MAX_WPM);
      const variance = Math.max(0, Math.min(BOT_MAX_VARIANCE, Number(payload?.variance) || 0));
      const p = this.makeCustomBotPlayer(wpm, variance);

      let placement: string;
      if (payload?.asSpectator) {
        p.status = "watching";
        placement = "watching";
      } else {
        p.status = this.acceptsNewRacers() ? "racing" : "queued";
        p.slotOrder = this.nextSlotOrder++;
        placement = p.status;
      }
      this.registerBot(p);
      // Same re-evaluation any real opt-in / bulk spawn triggers (may start the
      // countdown if this bot is a racer in a waiting room).
      this.onRosterChanged();

      const variancePct = Math.round(variance * 100);
      client.send("botResult", {
        ok: true,
        message: `Added bot "${p.name}" (${wpm} WPM, ${variancePct}% variance), ${placement}.`,
      });
    },

    // Remove every bot from the room and let the phase re-settle (a countdown
    // that only bots were feeding cancels itself back to "waiting").
    clearBots: (client: Client, payload: { key?: string }) => {
      if (!this.isAdmin(payload?.key)) {
        client.send("botResult", { ok: false, message: "Unauthorized (bad or missing admin key)." });
        return;
      }
      const count = this.botSessions.size;
      for (const sessionId of [...this.botSessions]) {
        this.removeBot(sessionId);
      }
      this.onRosterChanged();
      client.send("botResult", { ok: true, message: count > 0 ? `Cleared ${count} bot${count === 1 ? "" : "s"}.` : "No bots to clear." });
    },

    // Toggle the inactivity kick for this room (see afkKickDisabled). Admin-only,
    // like the bot tools, and acked on the same "botResult" channel the panel
    // already listens on. Purely a testing aid: it does not touch anyone's
    // current status, only whether future idle sweeps kick.
    setAfkKick: (client: Client, payload: { key?: string; disabled?: boolean }) => {
      if (!this.isAdmin(payload?.key)) {
        client.send("botResult", { ok: false, message: "Unauthorized (bad or missing admin key)." });
        return;
      }
      this.afkKickDisabled = !!payload?.disabled;
      client.send("botResult", {
        ok: true,
        message: this.afkKickDisabled
          ? "AFK kick disabled for this room - idle racers stay in."
          : "AFK kick re-enabled for this room.",
      });
    },
  };

  /** True only when the admin key is configured AND the request supplied it. */
  private isAdmin(key: string | undefined): boolean {
    return !!ADMIN_KEY && key === ADMIN_KEY;
  }

  private isBot(sessionId: string): boolean {
    return this.botSessions.has(sessionId);
  }

  /**
   * Bulk-spawn bot: jitters its speed around the requested average so the field
   * doesn't move in lockstep, and types at a steady rate during the race
   * (variance 0). Does NOT add it to state; see registerBot.
   */
  private makeBotPlayer(avgWpm: number): Player {
    const jitter = 1 + (Math.random() * 2 - 1) * BOT_WPM_VARIANCE;
    return this.buildBot(avgWpm * jitter, 0);
  }

  /**
   * Personalised ("custom") bot: types at the exact requested `wpm` (no
   * between-bot jitter - the admin picked it precisely), with its speed wobbling
   * by `variance` over the race (see BOT_MAX_VARIANCE / tickBots). Does NOT add
   * it to state; see registerBot.
   */
  private makeCustomBotPlayer(wpm: number, variance: number): Player {
    return this.buildBot(wpm, variance);
  }

  /** Shared core: builds a bot Player (name/emoji/ids) and registers its per-bot sim. */
  private buildBot(wpm: number, variance: number): Player {
    const id = `bot:${this.roomId}:${this.nextBotId++}`;
    const p = new Player();
    p.name = randomBotName();
    p.emoji = randomEmoji();
    p.publicId = id;
    const clampedWpm = Math.max(BOT_MIN_WPM, Math.min(BOT_MAX_WPM, Math.round(wpm)));
    const clampedVariance = Math.max(0, Math.min(BOT_MAX_VARIANCE, Number(variance) || 0));
    this.botSim.set(id, {
      wpm: clampedWpm,
      variance: clampedVariance,
      phase: Math.random() * Math.PI * 2,
      startDelayMs: Math.random() * BOT_MAX_START_DELAY_MS,
    });
    return p;
  }

  /** Commits a built bot into synced state + the bot registry, and announces it like any join. */
  private registerBot(p: Player) {
    // Its synthetic sessionId is the same as its publicId - a bot has no real
    // Colyseus session, so there's nothing to keep them distinct.
    const sessionId = p.publicId;
    this.botSessions.add(sessionId);
    // botSim is already keyed by this same id (see makeBotPlayer), so the
    // ticker - which reads by sessionId - finds it directly.
    this.state.players.set(sessionId, p);
    this.postSystemMessage(p.name, `joined the ${this.placeName}.`, p.publicId, false);
  }

  /** Fully removes a bot: synced entry, registry, and all per-race scratch maps. */
  private removeBot(sessionId: string) {
    const p = this.state.players.get(sessionId);
    if (p) this.postSystemMessage(p.name, `left the ${this.placeName}.`, p.publicId, true);
    this.state.players.delete(sessionId);
    this.botSessions.delete(sessionId);
    this.botSim.delete(sessionId);
    this.correctCharsBySession.delete(sessionId);
    this.lastActivityBySession.delete(sessionId);
  }

  private allRacersFinished(): boolean {
    let allDone = true;
    this.state.players.forEach((p) => {
      if (p.status === "racing" && !p.finished) allDone = false;
    });
    return allDone;
  }

  /** Longest prefix of `input` that matches `state.quote`, character-for-character. */
  private countMatchingChars(input: string): number {
    const quote = this.state.quote;
    const max = Math.min(input.length, quote.length);
    let i = 0;
    while (i < max && input[i] === quote[i]) i++;
    return i;
  }

  /** Records how far a racer has typed. True if that finished the race for them. */
  private score(sessionId: string, player: Player, correctChars: number): boolean {
    this.correctCharsBySession.set(sessionId, correctChars);
    const done = this.state.quote.length > 0 && correctChars === this.state.quote.length;
    // In a big race only the result is synced; the rest goes out in sendGroups.
    if (done || !this.state.bigRace) this.syncStats(sessionId, player);
    if (done) {
      player.finished = true;
      player.place = this.nextPlace++;
    }
    return done;
  }

  /** Writes a racer's current progress and wpm into the synchronized state. */
  private syncStats(sessionId: string, player: Player) {
    const correctChars = this.correctCharsBySession.get(sessionId) ?? 0;
    player.progress = this.state.quote.length > 0 ? correctChars / this.state.quote.length : 0;
    player.wpm = this.calcWpm(correctChars);
  }

  /**
   * Grouped races: tells every client which racers to list and who its rivals are
   * (see raceGroup.ts), with their live numbers.
   */
  private sendGroups() {
    const players = this.state.players;
    const rivalsReady = Date.now() - this.raceStartedAt >= RIVALS_AFTER_MS;
    const charsOf = (id: string) => this.correctCharsBySession.get(id) ?? 0;
    if (this.groupSends++ % SENDS_PER_RANKING === 0) this.rankRacers();

    const rows = new Map<string, [string, number, number, number]>();
    const rowOf = (id: string) => {
      let row = rows.get(id);
      const player = players.get(id);
      if (!row && player?.status === "racing") {
        const chars = charsOf(id);
        row = [id, this.rankBySession.get(id)! + 1, chars, player.finished ? player.wpm : this.calcWpm(chars)];
        rows.set(id, row);
      }
      return row;
    };
    for (const client of this.clients) {
      let group = this.groupBySession.get(client.sessionId);
      if (!group) {
        group = pickGroup(client.sessionId, this.raceOrder, this.rankBySession);
        this.groupBySession.set(client.sessionId, group);
      }
      let rivals = this.rivalsBySession.get(client.sessionId) ?? [];
      if (rivalsReady && rivals.length === 0) {
        rivals = pickRivals(client.sessionId, this.raceOrder, charsOf);
        this.rivalsBySession.set(client.sessionId, rivals);
      }
      const listed = group.map(rowOf).filter(Boolean);
      const others = rivals.filter((id) => !group.includes(id)).map(rowOf).filter(Boolean);
      // The first `listed` rows are the ones for the list.
      client.send("group", { quoteId: this.state.quoteId, rows: [...listed, ...others], listed: listed.length, rivals });
    }
  }

  /** Re-ranks a grouped race and picks everyone's group from it. */
  private rankRacers() {
    const racers = [...this.state.players.entries()].filter(([, p]) => p.status === "racing");
    const chars = (id: string) => this.correctCharsBySession.get(id) ?? 0;
    racers.sort(([a, p], [b, q]) =>
      (p.place || Infinity) - (q.place || Infinity) || chars(b) - chars(a) || p.slotOrder - q.slotOrder);
    this.raceOrder = racers.map(([id]) => id);
    this.rankBySession = new Map(this.raceOrder.map((id, i) => [id, i]));
    const previous = this.groupBySession;
    this.groupBySession = new Map(this.clients.map((c) =>
      [c.sessionId, pickGroup(c.sessionId, this.raceOrder, this.rankBySession, previous.get(c.sessionId))]));
  }

  /** Standard WPM convention: 1 "word" = 5 characters. */
  private calcWpm(correctChars: number): number {
    const elapsedMinutes = (Date.now() - this.raceStartedAt) / 60000;
    const wordsTyped = correctChars / 5;
    return elapsedMinutes > 0 ? Math.round(wordsTyped / elapsedMinutes) : 0;
  }

  /**
   * Runs every 500ms while a race is live. Recomputes wpm for every
   * still-racing, not-yet-finished racer using their last-known
   * correct-character count. This is what makes wpm visibly tick (and decay
   * if someone stops typing) instead of only updating per keystroke. Also takes
   * anyone idle for INACTIVITY_TIMEOUT_MS out of the race.
   */
  private tickRace() {
    const now = Date.now();
    const idlePlayers = new Map<string, Player>();
    this.state.players.forEach((p, sessionId) => {
      if (p.status !== "racing" || p.finished) return;
      // Bots' wpm/progress/finish are owned entirely by tickBots(); leaving
      // them out here keeps the two tickers from fighting and, since a bot
      // never has real "activity", keeps the AFK sweep below from kicking one.
      if (this.isBot(sessionId)) return;
      if (!this.state.bigRace) p.wpm = this.calcWpm(this.correctCharsBySession.get(sessionId) ?? 0);

      // WPM still ticks (and decays) above; only the kick is suppressed, so a
      // disabled sweep still shows an idle racer slowing to 0 - it just leaves
      // them in the race. See afkKickDisabled.
      if (this.afkKickDisabled) return;
      const lastActivity = this.lastActivityBySession.get(sessionId) ?? this.raceStartedAt;
      if (now - lastActivity >= INACTIVITY_TIMEOUT_MS) {
        idlePlayers.set(sessionId, p);
      }
    });

    if (idlePlayers.size === 0) return;

    // In the lobby, the same effect as clicking Spectate themselves. In a private
    // room they sit out only this race, so a viewer who looks away for a moment
    // isn't out for the rest of the stream. Plus the `afk` tag so
    // clients keep their leaderboard row in place. Applied after the forEach
    // above (not during) to avoid mutating the map while iterating it.
    for (const [sessionId, p] of idlePlayers) {
      p.status = this.isPrivate ? "queued" : "watching";
      p.afk = true;
      // Said directly: if they were the last racer, `afk` is cleared again below
      // before it's ever synced. Undefined if their connection had dropped.
      this.clients.find((c) => c.sessionId === sessionId)?.send("idle");
    }
    if (this.countRacers() === 0) {
      this.resetToWaiting();
    } else if (this.allRacersFinished()) {
      // Everyone still racing had already finished; the idle ones were the
      // only holdouts, so the race is effectively over now.
      this.endRace();
    }
  }

  /** How long the slowest racer still needs, going by their speed so far. */
  private secondsToRaceEnd(): number {
    let longest = 0;
    this.state.players.forEach((p, sessionId) => {
      if (p.status !== "racing" || p.finished) return;
      const chars = this.correctCharsBySession.get(sessionId) ?? 0;
      // Up to their last keystroke, so a short break doesn't count as typing slowly.
      const typedFor = ((this.lastActivityBySession.get(sessionId) ?? this.raceStartedAt) - this.raceStartedAt) / 1000;
      // The first seconds say little about someone's speed, so they're mixed with a few
      // seconds at a typical one. That fades out over 8 seconds.
      const assumed = Math.max(0, 5 * (1 - typedFor / 8));
      const charsPerSecond = (chars + assumed * (TYPICAL_WPM * 5) / 60) / (typedFor + assumed);
      longest = Math.max(longest, (this.state.quote.length - chars) / Math.max(charsPerSecond, 0.1));
    });
    return longest;
  }

  /**
   * Once a second during a race: the estimated time to the next one or, in a private
   * room (where the host decides that), to the end of this one. Counts down like a
   * clock: it waits or skips a second to follow the estimate, and only jumps when
   * that's far off or it would otherwise stand still for long.
   */
  private tickRaceEstimate() {
    const resultsSeconds = this.isPrivate ? 0 : RESULTS_SECONDS;
    const estimate = Math.round(this.secondsToRaceEnd()) + resultsSeconds;
    const next = this.state.countdown - 1;
    const off = estimate - next;
    this.estimateWaits = off >= 2 ? this.estimateWaits + 1 : 0;
    const jump = Math.abs(off) > Math.max(4, estimate * 0.25) || this.estimateWaits > 3;
    if (jump) this.estimateWaits = 0;
    const shown =
      jump ? estimate :
      off >= 2 ? next + 1 :
      off <= -2 ? next - 1 : next;
    // The race is still on, so never below where the results take over.
    this.state.countdown = Math.max(shown, resultsSeconds + 1);
  }

  /**
   * Drives every racing bot's typing during a live race (see the "spawnBots"
   * handler). Runs on its own faster interval than tickRace so the progress
   * bars move smoothly. Each bot's correct-char count is derived from how long
   * the race has been going and its own target wpm (minus a small per-bot
   * reaction delay), which the server treats exactly like a real racer's
   * counted input: it drives progress/wpm and, on reaching the full quote,
   * finish + place + the same end-of-race check typeProgress does. Purely a
   * function of elapsed time, so it self-corrects if a tick is skipped and a
   * reconnecting spectator sees a consistent position.
   */
  private tickBots() {
    if (this.state.phase !== "racing") return;
    const quoteLength = this.state.quote.length;
    const elapsedMs = Date.now() - this.raceStartedAt;
    let anyFinishedNow = false;

    this.state.players.forEach((p, sessionId) => {
      if (p.status !== "racing" || p.finished) return;
      const sim = this.botSim.get(sessionId);
      if (!sim) return; // not a bot, or a bot with no sim entry (shouldn't happen)

      const typingMs = Math.max(0, elapsedMs - sim.startDelayMs);
      // Chars typed so far = the integral of the bot's instantaneous rate over
      // its typing time. The rate is baseRate * (1 + variance*sin(w*t + phase)),
      // i.e. its steady wpm modulated by a slow wobble; integrating keeps this a
      // clean, monotonic function of elapsed time (so it self-corrects across a
      // skipped tick and a reconnecting spectator sees a consistent position).
      // With variance 0 this collapses to the old linear wpm*5*t/60000.
      const baseRate = (sim.wpm * 5) / 60000; // chars per ms
      const w = (2 * Math.PI) / BOT_WOBBLE_PERIOD_MS;
      const wobble = sim.variance > 0
        ? -(sim.variance / w) * (Math.cos(w * typingMs + sim.phase) - Math.cos(sim.phase))
        : 0;
      const targetChars = Math.floor(baseRate * (typingMs + wobble));
      const correctChars = Math.max(0, Math.min(quoteLength, targetChars));

      // Keep the AFK sweep in tickRace() from ever seeing a bot as idle (it
      // already skips bots, but this keeps the map coherent for any reader).
      this.lastActivityBySession.set(sessionId, Date.now());
      if (this.score(sessionId, p, correctChars)) anyFinishedNow = true;
    });

    // Mirror typeProgress: only check for race end after the loop, and only if
    // a bot actually crossed the line this tick.
    if (anyFinishedNow && this.allRacersFinished()) this.endRace();
  }

  /** A private room only lets in people who know its code. */
  onAuth(_client: Client, options: { code?: string; clientId?: string; browserId?: string; hostKey?: string }) {
    if (!this.isPrivate) return true;
    if (options?.code !== this.code) return false;
    // Never the creator, who may share a browser with a tab they banned.
    if (this.bannedBrowsers.has(this.browserOf(options)) && !this.isOwner(options)) {
      throw new ServerError(BANNED_CODE, "The host banned you from this room.");
    }
    return true;
  }

  /** Which browser is joining; just the tab, if the client doesn't say. */
  private browserOf(options: { clientId?: string; browserId?: string }): string {
    return String(options?.browserId || options?.clientId || "").slice(0, 64);
  }

  /** Whether they're joining with the key of whoever created this private room. */
  private isOwner(options: { hostKey?: string }): boolean {
    return this.isPrivate && !!options?.hostKey && roomCodeFor(String(options.hostKey)) === this.code;
  }

  /** Kicks or bans a player, if `by` created the room. Their other tabs go too. */
  private removePlayer(by: Client, id: string, ban: boolean) {
    if (!this.ownerSessions.has(by.sessionId)) return;
    if (!this.state.players.has(id) || this.ownerSessions.has(id)) return;
    if (this.isBot(id)) {
      this.removeBot(id);
    } else {
      const browser = this.browserBySession.get(id);
      if (ban && browser) this.bannedBrowsers.add(browser);
      const out = [...this.state.players.keys()].filter((other) => other === id ||
        (!!browser && this.browserBySession.get(other) === browser && !this.ownerSessions.has(other)));
      for (const other of out) {
        const player = this.state.players.get(other)!;
        this.postSystemMessage(player.name, `was ${ban ? "banned" : "kicked"} by the host.`, player.publicId, true);
        this.state.players.delete(other);
        this.removedSessions.set(other, { ban });
        // Undefined if their connection had just dropped; then onReconnect does it.
        const client = this.clients.find((c) => c.sessionId === other);
        if (client) this.closeRemoved(client);
      }
    }
    this.onRosterChanged();
  }

  /** Closes the connection of someone no longer in the room, telling them if they were
   *  kicked or banned. Otherwise their page would just rejoin. onLeave does the rest. */
  private closeRemoved(client: Client) {
    const removed = this.removedSessions.get(client.sessionId);
    if (removed) client.send("removed", removed);
    client.leave(CloseCode.CONSENTED);
  }

  onJoin(client: Client, options: { name?: string; clientId?: string; browserId?: string; emoji?: string; autoRace?: boolean; hostKey?: string }) {
    const player = new Player();
    // The auto-join preference lives client-side (localStorage) and is sent
    // on every join.
    if (options?.autoRace) this.autoRaceSessions.add(client.sessionId);
    else this.autoRaceSessions.delete(client.sessionId);
    player.name = (options?.name || "guest").toString().slice(0, 20);
    // Honor a client-remembered avatar if it's one of ours (a returning
    // visitor sends back whatever they had last time, including a random
    // one the server assigned before - so it stays stable across reloads),
    // otherwise assign a fresh random one.
    const requestedEmoji = (options?.emoji ?? "").toString().trim();
    player.emoji = isEmoji(requestedEmoji) ? requestedEmoji : randomEmoji();
    // Anyone who knew a tab's clientId could take over its place (see below), so
    // only a hash is shared. Without one, any unique id will do.
    player.publicId = publicIdFor(options?.clientId ? String(options.clientId) : randomBytes(16).toString("hex"));
    // In the lobby everyone arrives as a spectator (Player.status's default); in
    // a private room everyone arrives as a racer.
    if (this.isPrivate) this.optIn(player);
    this.state.players.set(client.sessionId, player);

    // One browser tab must never appear twice. A tab that comes back as a new
    // session while its old one is still inside the reconnection grace would, so
    // drop the older one. Taking its Player out of state here also keeps onLeave
    // from announcing a departure: the tab isn't leaving. Only runs when a real
    // clientId was sent; otherwise the id is unique to this session.
    if (options?.clientId) {
      const stale: string[] = [];
      this.state.players.forEach((p, sessionId) => {
        if (sessionId !== client.sessionId && p.publicId === player.publicId) stale.push(sessionId);
      });
      for (const sessionId of stale) {
        this.state.players.delete(sessionId);
        // Undefined if that session had already dropped.
        this.clients.find((c) => c.sessionId === sessionId)?.leave(CloseCode.CONSENTED);
      }
    }

    this.postSystemMessage(player.name, `joined the ${this.placeName}.`, player.publicId, false);
    this.browserBySession.set(client.sessionId, this.browserOf(options));
    if (this.isOwner(options)) this.ownerSessions.add(client.sessionId);
    this.updateHost();
    this.onRosterChanged(); // a dropped duplicate may have been racing
    console.log(`[RaceRoom] ${player.name} joined, ${this.state.players.size} online`);
  }

  /**
   * Called on an abrupt disconnect (refresh, network blip, tab close) -
   * anything that isn't a deliberate, consented leave. Opens a grace window
   * during which the Player entry stays put (untouched) and the client can
   * reconnect with the same sessionId via `allowReconnection`. Deliberately
   * not awaited: this fires it off and returns immediately, so the room
   * keeps running normally while the window is open in the background.
   * `onLeave` below runs the real cleanup, but only if the window elapses
   * without a reconnect.
   *
   * `code` is the raw WebSocket close code. A tab close / page refresh sends a
   * clean close (1001 "going away", occasionally 1000), so those get the short
   * UNLOAD_GRACE_SECONDS and disappear from the roster quickly. A network blip
   * has no clean close frame - the server's ping-timeout terminates the socket,
   * surfacing as an abnormal 1006 - so anything else keeps the longer
   * RECONNECTION_GRACE_SECONDS, so a momentary drop doesn't lose the seat.
   * (A refresh is a clean close too, hence UNLOAD_GRACE can't go below what a
   * refresh needs to reconnect without reintroducing the join/leave flicker.)
   */
  onDrop(client: Client, code: number) {
    // A clean browser close (1001/1000) OR a beacon-triggered terminate (which
    // surfaces as an abnormal 1006 - see handleLeaveBeacon) is a deliberate
    // unload, so it gets the short grace. Anything else (a real ping-timeout
    // network blip) keeps the longer grace.
    const player = this.state.players.get(client.sessionId);
    // A returning client resumes its typing from the synced progress.
    if (player?.status === "racing" && !player.finished && this.state.phase === "racing") {
      this.syncStats(client.sessionId, player);
    }
    const beaconLeave = this.beaconLeaving.delete(client.sessionId);
    const cleanClose = code === 1000 || code === 1001 || beaconLeave;
    this.allowReconnection(client, cleanClose ? UNLOAD_GRACE_SECONDS : RECONNECTION_GRACE_SECONDS);
  }

  onReconnect(client: Client) {
    const player = this.state.players.get(client.sessionId);
    if (!player) {
      // Kicked, banned, or replaced by a newer session, while the connection was down. Closing
      // it once they're fully back tells the client right away; refusing them would
      // leave it retrying for a minute.
      this.clock.setTimeout(() => this.closeRemoved(client), 500);
      return;
    }
    console.log(`[RaceRoom] ${player?.name ?? client.sessionId} reconnected`);
  }

  onLeave(client: Client, code: number) {
    // Reached either for a consented leave, or once a dropped client's
    // reconnection window (see onDrop) elapses without them coming back.
    const player = this.state.players.get(client.sessionId);
    // Already gone if onJoin dropped it as a stale duplicate, or if it was kicked or banned.
    if (player) this.postSystemMessage(player.name, `left the ${this.placeName}.`, player.publicId, true);
    this.state.players.delete(client.sessionId);
    // Forget their auto-join preference for this room; a returning client
    // re-asserts it on its next join (see onJoin).
    this.autoRaceSessions.delete(client.sessionId);
    this.ownerSessions.delete(client.sessionId);
    this.browserBySession.delete(client.sessionId);
    this.removedSessions.delete(client.sessionId);
    this.updateHost();
    // The room outlives its visitors, so when the last real one leaves, drop the
    // admin's test setup - otherwise bots would race on forever for the next one.
    if (this.state.players.size === this.botSessions.size) {
      for (const sessionId of [...this.botSessions]) this.removeBot(sessionId);
      this.afkKickDisabled = false;
    }
    console.log(`[RaceRoom] left, ${this.state.players.size} online`);
    this.onRosterChanged();
  }

  onDispose() {
    this.countdownTimer?.clear();
    this.wpmTicker?.clear();
    this.botTicker?.clear();
    this.groupTimer?.clear();
    RaceRoom.open.delete(this.roomId);
    console.log("[RaceRoom] disposed:", this.roomId);
  }

  /** What chat announcements call this room. */
  private get placeName(): string {
    return this.isPrivate ? "room" : "lobby";
  }

  /**
   * Keeps a private room's host someone who is here: its creator if they are,
   * otherwise whoever has been here longest, until the creator is back.
   */
  private updateHost() {
    if (!this.isPrivate) return;
    const players = this.state.players;
    const here = [...players.keys()].filter((id) => !this.isBot(id));
    const owner = here.find((id) => this.ownerSessions.has(id));
    const current = this.state.hostId;
    // Not replaced by a second tab of their own.
    if (players.has(current) && (!owner || this.ownerSessions.has(current))) return;

    const connected = (id: string) => this.clients.some((c) => c.sessionId === id);
    const next = owner ?? here.find(connected) ?? here[0] ?? "";
    const player = players.get(next);
    const isNews = !!this.hostPublicId && !!player && player.publicId !== this.hostPublicId;
    this.state.hostId = next;
    this.hostPublicId = player?.publicId ?? "";
    // Marked `left` with nobody attached, so clients always show it.
    if (isNews) this.postSystemMessage(player!.name, "is now the host.", "", true, this.state.hostId);
  }

  /** Puts a player in the race being set up, or in the next one if it's too late. */
  private optIn(player: Player) {
    // A live race or a results screen means "you're in the next one".
    player.status = this.acceptsNewRacers() ? "racing" : "queued";
    // Stamped on opting in, not when a "queued" player is later promoted, so
    // the order is always who opted in first.
    player.slotOrder = this.nextSlotOrder++;
  }

  /** Re-evaluate the phase after a join/leave/status change. */
  private onRosterChanged() {
    const racerCount = this.countRacers();

    // One racer is enough to start, however many people are watching. Once
    // running, only EVERY racer dropping out resets it; losing some continues
    // with whoever's left. In a private room the host starts it instead.
    if (this.state.phase === "waiting" && racerCount >= 1 && !this.isPrivate) {
      this.startCountdown();
    } else if (this.state.phase === "countdown" && racerCount === 0) {
      this.cancelCountdown();
    } else if (this.state.phase === "racing" && racerCount === 0) {
      // Everyone bailed to spectate mid-race. Nothing left to race.
      this.resetToWaiting();
    } else if (this.state.phase === "racing" && this.allRacersFinished()) {
      // A racer leaving or bailing to spectate mid-race can leave everyone who's STILL in the race already finished.
      // Without this, endRace() would only ever fire from the last finisher's
      // own typeProgress (which already happened, back when this now-departed
      // racer was still going) - so the race would never end. Mirrors the
      // same all-finished check tickRace() already does after AFK removals.
      // racerCount > 0 here (the === 0 case is handled just above), so this is
      // genuinely "all REMAINING racers are done", not the empty-race case.
      this.endRace();
    }
  }

  /**
   * How many players are in the race currently being set up or run. Excludes
   * "queued" players, who belong to the race after this one and mustn't be able
   * to start or sustain the current one.
   */
  private countRacers(): number {
    let count = 0;
    this.state.players.forEach((p) => {
      if (p.status === "racing") count++;
    });
    return count;
  }

  /**
   * Whether opting in right now lands you in the race being set up, or only in
   * the one after it. False once a race is live and while results are up. Mirrored
   * in client/index.html for the button's label.
   */
  private acceptsNewRacers(): boolean {
    return this.state.phase === "waiting" || this.state.phase === "countdown";
  }

  /**
   * Moves everyone waiting on the next race into it (see Player.status's
   * "queued"). Called from resetToWaiting(), which is the single point where
   * the room starts setting up a fresh race - and thus the moment "the next
   * race" becomes "this race".
   */
  private promoteQueuedRacers() {
    this.state.players.forEach((p) => {
      if (p.status === "queued") p.status = "racing";
    });
  }

  /**
   * Picks a new quote and bumps `quoteId` so clients can reliably detect "a
   * new race just started" even on the (~1-in-4) chance the same quote text
   * gets picked twice in a row.
   */
  private assignNewQuote() {
    this.state.quoteId++;
    this.state.quote = QUOTES[Math.floor(Math.random() * QUOTES.length)];
  }

  private startCountdown() {
    this.state.phase = "countdown";
    this.state.countdown = this.state.players.size === 1 ? ALONE_COUNTDOWN_SECONDS : COUNTDOWN_SECONDS;
    // `state.quote` was already picked (room creation or the last
    // resetToWaiting()) and has been previewable during "waiting"; keep the
    // same one through the countdown and into the race.

    this.countdownTimer = this.clock.setInterval(() => {
      this.state.countdown--;
      if (this.state.countdown <= 0) {
        this.startRace();
      }
    }, 1000);
  }

  private cancelCountdown() {
    this.countdownTimer?.clear();
    this.countdownTimer = null;
    // Keep the same quote: the countdown was cancelled before any race
    // actually ran (e.g. the only queued racer clicked Join then Spectate),
    // so there's nothing to reroll. The quote should only change after a race
    // is actually run (see resetToWaiting's callers).
    this.resetToWaiting(false);
  }

  /**
   * Returns the room to "waiting". `pickNewQuote` controls whether the next
   * quote is rerolled: true after a race has actually run (post-results, or a
   * mid-race abort where everyone left/idled out), false when a countdown was
   * cancelled before the race started - in that case the previewed quote
   * should stay put rather than switch out from under everyone.
   *
   * This is also where anyone queued for "the next race" gets promoted into
   * it (see promoteQueuedRacers), since settling back to "waiting" is exactly
   * the moment the next race becomes the current one - so it ends by
   * re-evaluating the roster, which is what actually starts that race's
   * countdown. Callers therefore don't need to call onRosterChanged
   * themselves. Safe from recursion despite onRosterChanged being one of those
   * callers: it only reaches here while the phase is "racing", and the phase
   * is "waiting"/"countdown" by the time the nested call reads it.
   */
  private resetToWaiting(pickNewQuote: boolean = true) {
    this.countdownTimer?.clear();
    this.countdownTimer = null;
    this.wpmTicker?.clear();
    this.wpmTicker = null;
    this.botTicker?.clear();
    this.botTicker = null;
    this.groupTimer?.clear();
    this.groupTimer = null;
    this.correctCharsBySession.clear();
    this.lastActivityBySession.clear();
    this.state.phase = "waiting";
    this.state.grouped = false;
    this.state.bigRace = false;
    this.state.countdown = 0;
    // Pick the next race's quote right away so it's visible during "waiting"
    // too, not just once someone queues and the countdown starts - but only
    // when a race actually ran (see the doc comment / pickNewQuote).
    if (pickNewQuote) this.assignNewQuote();

    // Clear last race's stats immediately (not just at the next startRace())
    // so the leaderboard doesn't show stale wpm/progress/place while sitting
    // in "waiting"/"countdown" before the next race actually begins.
    this.state.players.forEach((p) => {
      p.progress = 0;
      p.wpm = 0;
      p.finished = false;
      p.place = 0;
      p.afk = false;
      p.playAgain = false;
    });

    // "The next race" is now this one: everyone who queued for it joins it.
    this.promoteQueuedRacers();
    // Starts that race's countdown if the promotion (or anyone still queued
    // from before) left us with racers. Also the only re-evaluation the
    // callers get - see this method's doc comment.
    this.onRosterChanged();
  }

  private startRace() {
    this.countdownTimer?.clear();
    // `state.quote` has been set (and previewable) since "waiting"; keep the
    // same one for the actual race.
    this.state.phase = "racing";
    this.raceStartedAt = Date.now();
    this.correctCharsBySession.clear();
    this.lastActivityBySession.clear();
    this.nextPlace = 1;

    this.state.players.forEach((p) => {
      if (p.status === "racing") {
        p.progress = 0;
        p.wpm = 0;
        p.finished = false;
        p.place = 0;
        p.afk = false;
      }
    });

    this.tickRaceEstimate();
    this.countdownTimer = this.clock.setInterval(() => this.tickRaceEstimate(), 1000);

    this.wpmTicker?.clear();
    this.wpmTicker = this.clock.setInterval(() => this.tickRace(), 500);

    // Drive any spawned bots' typing for the duration of this race (see
    // tickBots). Faster than the wpm ticker so their progress bars move
    // smoothly. Harmless when there are no bots (the loop finds none).
    this.botTicker?.clear();
    this.botTicker = this.clock.setInterval(() => this.tickBots(), 200);

    this.state.grouped = this.countRacers() > GROUPED_ABOVE;
    this.state.bigRace = this.countRacers() > BIG_RACE_ABOVE;
    this.groupTimer?.clear();
    this.groupTimer = null;
    if (this.state.grouped) {
      this.groupSends = 0;
      this.groupBySession.clear();
      this.rivalsBySession.clear();
      this.sendGroups();
      this.groupTimer = this.clock.setInterval(() => this.sendGroups(), GROUP_SEND_MS);
    }

    console.log(`[RaceRoom] race started, ${this.countRacers()} racer(s)`);
  }

  /**
   * Ends the current race, once everyone in it has finished. Then shows results
   * for RESULTS_SECONDS before auto-continuing.
   */
  private endRace() {
    this.countdownTimer?.clear();
    this.countdownTimer = null;
    this.wpmTicker?.clear();
    this.wpmTicker = null;
    this.botTicker?.clear();
    this.botTicker = null;
    this.groupTimer?.clear();
    this.groupTimer = null;

    this.state.phase = "finished";
    this.state.countdown = 0;
    // In a private room the results stay up until the host starts the next race.
    if (!this.isPrivate) this.startResultsCountdown();
    console.log(`[RaceRoom] race finished`);
  }

  private startResultsCountdown() {
    this.state.countdown = RESULTS_SECONDS;

    this.countdownTimer?.clear();
    this.countdownTimer = this.clock.setInterval(() => {
      this.state.countdown--;
      if (this.state.countdown <= 0) {
        this.endResults();
      }
    }, 1000);
  }

  /**
   * The results are over for the room. By default the last race's racers are out:
   * they become spectators (whose client keeps showing them their results until
   * they press something), so nobody is swept into back-to-back races without a
   * fresh "yes". Whoever is still in after that - "Next race", auto-join, bots and
   * anyone who queued during the race - is in the next race, which resetToWaiting
   * starts. If nobody is, the room sits in "waiting" until someone opts in.
   */
  private endResults() {
    this.demoteFinishedRacers();
    this.resetToWaiting();
  }

  /**
   * The default post-race behavior: turn the just-finished racers back into
   * spectators so racing is opt-in per race rather than sticky. Skips bots
   * (they exist to keep the field populated - see the bot tools) and anyone
   * who pressed "Next race" or has auto-join on (see autoRaceSessions / the
   * "setAutoRace" message). Only touches
   * "racing" - "queued" players explicitly asked for the next race, so they're
   * promoted normally by resetToWaiting's promoteQueuedRacers().
   *
   * Called once, when the results are over (see endResults).
   */
  private demoteFinishedRacers() {
    this.state.players.forEach((p, sessionId) => {
      if (p.status !== "racing") return;
      if (p.playAgain || this.isBot(sessionId) || this.autoRaceSessions.has(sessionId)) return;
      p.status = "watching";
    });
  }

  /**
   * Handles a client's "I'm leaving" beacon (see client/index.html's pagehide
   * handler, and app.config.ts's POST /leave route that calls this). On a host
   * behind a WebSocket proxy (e.g. Render), a browser tab close's WS close
   * frame isn't delivered to us promptly, so we'd otherwise only notice the
   * client is gone via the ping-timeout (~9-12s) before the reconnect grace
   * even starts - the ~14s a user reported. The client instead fires a tiny
   * HTTP beacon on pagehide (plain HTTP, which the proxy DOES forward), and we
   * start the leave immediately here.
   *
   * Auth: the reconnection token is a per-session secret that (unlike
   * sessionId, which lives in synced state visible to everyone) is never shared
   * with other clients, so only the real owner can trigger their OWN leave -
   * nobody can beacon another player out. The client's `room.reconnectionToken`
   * may be formatted "roomId:rawToken" while we store just the raw token, so we
   * accept either form.
   *
   * Routes through `client.leave(1001)` - a clean-close code - so it takes the
   * SHORT UNLOAD grace via onDrop. That's what makes it safe for refreshes too:
   * a refresh fires this same beacon, but reconnects within the grace and so
   * never churns (unlike the old, reverted "consented leave on pagehide" that
   * skipped the grace entirely). A genuine network blip fires no pagehide/beacon
   * at all, so it still falls back to ping-timeout + the longer grace.
   */
  static handleLeaveBeacon(roomId: string, sessionId: string, token: string): void {
    const room = RaceRoom.open.get(roomId);
    if (!room) return;
    const client = room.clients.find((c) => c.sessionId === sessionId);
    if (!client) return;
    // The client's `room.reconnectionToken` joins the raw token with the roomId
    // via ":" (e.g. "roomId:rawToken"); we store just the raw token. Accept the
    // beacon if the raw token equals the whole value or appears as any ":"-
    // delimited segment - robust to the exact join order/format while still
    // requiring knowledge of the per-session secret (so nobody can forge it).
    const raw = client.reconnectionToken;
    if (token !== raw && !token.split(":").includes(raw)) return; // missing/forged token: ignore

    // Force the socket closed NOW rather than client.leave()/ref.close(), which
    // starts a WebSocket closing handshake and waits for the peer to ack it -
    // behind a proxy (Render) whose upstream socket is a dead-but-held
    // connection, that ack never comes, so the close hangs (up to the ws
    // library's ~30s timeout) and the ~9-12s ping-timeout wins the race
    // instead: exactly the ~14s delay reported. terminate() destroys the socket
    // immediately and synchronously fires the 'close' event -> onDrop -> grace.
    // Flag it first so onDrop gives it the short unload grace despite the
    // abnormal 1006 that terminate() produces.
    room.beaconLeaving.add(sessionId);
    const ref: any = (client as any).ref;
    if (ref && typeof ref.terminate === "function") ref.terminate();
    else client.leave(1001);
  }

  /** Appends a chat message and re-caps at CHAT_HISTORY_LIMIT. Shared by sendChat and postSystemMessage. */
  private pushChatMessage(msg: ChatMessage) {
    this.state.chat.push(msg);
    while (this.state.chat.length > CHAT_HISTORY_LIMIT) {
      this.state.chat.shift();
    }
  }

  /**
   * Posts "X joined the lobby" / "X left the lobby" into chat. `aboutPlayer`
   * is the player it concerns (their Player.publicId), so a client can skip the
   * announcement of its own arrival, or of someone who was already here (see
   * client/index.html's `myKnownPlayers`).
   */
  private postSystemMessage(name: string, what: string, aboutPlayer: string, left: boolean, sessionId = "") {
    const msg = new ChatMessage();
    msg.name = name;
    msg.sessionId = sessionId;
    msg.text = `${name} ${what}`;
    msg.sentAt = Date.now();
    msg.system = true;
    msg.left = left;
    msg.aboutPlayer = aboutPlayer;
    this.pushChatMessage(msg);
  }
}
