/**
 * RaceState.ts: the SYNCHRONIZED state of a race room.
 *
 * Anything defined here with `@type(...)` is automatically encoded and pushed
 * to every connected client whenever the server mutates it. Keep it minimal:
 * only put data here that clients actually need to see. Server-only scratch data
 * (timers, buffers, etc.) belongs on the Room instance, NOT in the state.
 *
 * See ARCHITECTURE.md → "Core model" and "How state sync works".
 */
import { Schema, MapSchema, ArraySchema, type } from "@colyseus/schema";

/** One connected participant (racer or spectator). */
export class Player extends Schema {
  @type("string") name: string = "guest";

  /**
   * The little avatar that rides along this player's progress bar, purely
   * cosmetic personality. Assigned a random one from a curated pool on join
   * (see RaceRoom's EMOJIS / onJoin) and changeable any time via the
   * "setEmoji" message to ANY emoji. Validated server-side (see RaceRoom's
   * isEmoji) to be a single emoji and nothing else, so a client can't inject
   * arbitrary text/markup here - but not limited to the curated pool.
   */
  @type("string") emoji: string = "🚀";

  /**
   * "watching" = spectating; "racing" = in the race currently being set up or
   * run; "queued" = in the race AFTER this one.
   *
   * "queued" is what opting in gives you when the imminent race can't be joined:
   * while one is live, while its results are up, and in the last seconds of a
   * countdown (see RaceRoom's acceptsNewRacers()). A queued player takes no part
   * in the current race and becomes "racing" when the room next settles back to
   * "waiting".
   *
   * Only the SERVER may change this (via the "setStatus" message handler).
   */
  @type("string") status: string = "watching";

  /**
   * Race progress, computed and owned by the server from the client's raw
   * typed input (see RaceRoom's "typeProgress" handler). Never trust a
   * client-reported value directly.
   */
  @type("number") progress: number = 0; // 0..1 fraction of the quote typed correctly
  @type("number") wpm: number = 0;
  @type("boolean") finished: boolean = false;

  /**
   * Final standing for this race: 1 = first, 2 = second, etc. 0 = not ranked
   * yet. Assigned by the server in finish order; stragglers still racing
   * when the race times out are ranked afterward, by progress. See RaceRoom.
   */
  @type("number") place: number = 0;

  /** Races won since this tab opened, in this room. Against someone: racing alone doesn't count. */
  @type("number") wins: number = 0;

  /**
   * True if the server took this player out of the race for going idle: to
   * "watching" in the lobby, to "queued" in a private room (see RaceRoom's INACTIVITY_TIMEOUT_MS). Reset false at the start
   * of every race. Lets clients keep showing their leaderboard row (tagged
   * "AFK" instead of wpm) rather than have it disappear and reshuffle the
   * rest of the list.
   */
  @type("boolean") afk: boolean = false;

  /**
   * True once a racer who is done with this race has asked for another one. They
   * keep status "racing", and so their place in the results, until it's over.
   */
  @type("boolean") playAgain: boolean = false;

  /**
   * WHEN this player opted into racing, as a per-room counter that only ever
   * increases (0 = never has). Stamped by RaceRoom
   * the moment a player becomes "racing" or "queued", and deliberately NOT
   * cleared when they drop back to "watching": a mid-race AFK dropout keeps
   * its leaderboard row, and that row must keep its position rather than
   * jump. Opting in again re-stamps it, so the order is always "who opted
   * in first", not "who first ever raced".
   *
   * Clients order both the sidebar racer list and the race tracks by it, so
   * the two always agree and the tracks read in join order.
   */
  @type("number") slotOrder: number = 0;

  /**
   * Identifies this player's browser tab. Unlike the Colyseus sessionId, which is
   * new on every join, it stays the same for the tab's whole visit, so clients can
   * recognize someone they already know (see ChatMessage.aboutPlayer). It's a hash
   * of the id the tab sends when joining; that one stays private, since it lets a
   * tab replace its own older session.
   */
  @type("string") publicId: string = "";
}

/** One chat message. Sanitized server-side; see RaceRoom's "sendChat" handler. */
export class ChatMessage extends Schema {
  @type("string") sessionId: string = ""; // the sender. On announcements only set for "is now the host"
  /** The sender's name when it was sent, or of the player an announcement's `text` starts with. */
  @type("string") name: string = "";
  /**
   * The sender's avatar at send time (see RaceRoom's "sendChat"), so the
   * client can show it before the name and tint the name to match the
   * racer's track color. While the sender is here, clients show their current
   * name and emoji instead; these are for after they leave. Empty for system
   * announcements.
   */
  @type("string") emoji: string = "";
  @type("string") text: string = "";
  @type("number") sentAt: number = 0;

  /**
   * True for a server-generated announcement ("X joined the lobby" /
   * "X left the lobby" - see RaceRoom's onJoin/onLeave/postSystemMessage).
   */
  @type("boolean") system: boolean = false;

  /** Only meaningful when `system` is true: false = "joined", true = "left". */
  @type("boolean") left: boolean = false;

  /**
   * Only meaningful when `system` is true: which player this announcement
   * concerns, by their persistent `Player.publicId`. Lets a client skip the
   * announcement of its own arrival, or of someone it already knew.
   */
  @type("string") aboutPlayer: string = "";
}

/** The whole room's synchronized state. */
export class RaceState extends Schema {
  /**
   * Room lifecycle phase:
   *   "waiting":   no one has queued to race yet.
   *   "countdown": at least one racer has queued; `countdown` ticks to 0.
   *   "racing":    the race is live; `quote` is the text to type.
   *   "finished":  results are in; `countdown` ticks down to the next race.
   */
  @type("string") phase: string = "waiting";

  /**
   * A countdown in seconds, reused for different waits:
   *   - phase "countdown": time until the race starts.
   *   - phase "racing": an estimate of the time until the next race (in a private
   *     room: until this one ends), based on the slowest racer.
   *   - phase "finished": time until results clear and the next race can begin.
   * 0 otherwise.
   */
  @type("number") countdown: number = 0;

  /** The text for the upcoming/current race. Always populated; see RaceRoom. */
  @type("string") quote: string = "";

  /**
   * Increments every time a new quote is picked. The quote pool is small
   * enough that two consecutive races can land on the identical text, so
   * clients must key "did a new race just start" off this counter rather
   * than off `quote` itself, or they'd fail to reset stale typed input when
   * the text happens to repeat.
   */
  @type("number") quoteId: number = 0;

  /**
   * sessionId of the player who starts the races, in a private room (see
   * RaceRoom's updateHost). Always "" in the lobby.
   */
  @type("string") hostId: string = "";

  /** True while a private room's creator has turned chat off for everyone else. */
  @type("boolean") chatOff: boolean = false;

  /**
   * True from the start of a race with more than a few racers until the room
   * returns to "waiting". Clients then list only some of them, and draw live carets
   * only for their rivals, as told by "group" messages (see RaceRoom's sendGroups).
   */
  @type("boolean") grouped: boolean = false;

  /**
   * Same, for a race with a great many racers (always `grouped` too). Player.progress and wpm are then only synced once a racer is done;
   * live ones come with the "group" messages.
   */
  @type("boolean") bigRace: boolean = false;

  /** Everyone currently connected, keyed by their Colyseus sessionId. */
  @type({ map: Player }) players = new MapSchema<Player>();

  /**
   * Recent chat history, capped at CHAT_HISTORY_LIMIT (see RaceRoom) by
   * dropping the oldest message whenever a new one arrives past the cap.
   * Synced like everything else here, so a client who just joined gets the
   * existing backlog for free via the normal state sync, no separate
   * "catch me up" request needed.
   */
  @type([ChatMessage]) chat = new ArraySchema<ChatMessage>();
}
