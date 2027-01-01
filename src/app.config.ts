/**
 * app.config.ts: server config. Registers rooms.
 * See ARCHITECTURE.md → "Registering rooms".
 */
import fs from "fs";
import path from "path";
import zlib from "zlib";
import express from "express";
import { defineServer, defineRoom, WebSocketTransport } from "colyseus";
import { RaceRoom, ROOM_CODE_PATTERN, newRoom } from "./rooms/RaceRoom";

const PAGE = path.join(__dirname, "..", "client", "index.html");
// Link previews need the picture's full address. Render provides ours; not taken
// from the request, which could claim any host.
const SITE_URL = process.env.RENDER_EXTERNAL_URL ?? `http://localhost:${process.env.PORT || 2567}`;
const PREVIEW_TITLES = {
  lobby: "Typro: a live typing race",
  room: "You're invited to a typing race",
};
type PageKind = keyof typeof PREVIEW_TITLES;
const pages = new Map<PageKind, { mtimeMs: number; html: string; zipped: Buffer }>();

/**
 * Sends the client, compressed: it's one ~600 KB file. Compressed once and kept,
 * until the file changes (while developing). no-cache makes browsers check for a
 * new version on every load; an unchanged one is answered with a 304.
 */
function sendPage(req: express.Request, res: express.Response, kind: PageKind) {
  res.setHeader("Cache-Control", "no-cache");
  res.vary("Accept-Encoding");
  const { mtimeMs } = fs.statSync(PAGE);
  let page = pages.get(kind);
  if (page?.mtimeMs !== mtimeMs) {
    const html = fs.readFileSync(PAGE, "utf8")
      .replace("{{preview-title}}", PREVIEW_TITLES[kind])
      .replace("{{site-url}}", SITE_URL);
    page = { mtimeMs, html, zipped: zlib.gzipSync(html, { level: 9 }) };
    pages.set(kind, page);
  }
  res.type("html");
  if (!req.acceptsEncodings("gzip")) return res.send(page.html);
  res.setHeader("Content-Encoding", "gzip");
  res.send(page.zipped);
}

/**
 * Sends the Colyseus client library, compressed (440 KB -> 80 KB). Its version is in
 * the file name, so browsers can keep it for good.
 */
const sdks = new Map<string, Buffer>();
function sendSdk(req: express.Request, res: express.Response, next: express.NextFunction) {
  const file = path.join(path.dirname(PAGE), path.basename(req.path));
  if (!fs.existsSync(file)) return next();
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.vary("Accept-Encoding");
  if (!req.acceptsEncodings("gzip")) return res.sendFile(file, { cacheControl: false });
  let zipped = sdks.get(file);
  if (!zipped) sdks.set(file, zipped = zlib.gzipSync(fs.readFileSync(file), { level: 9 }));
  res.type("js");
  res.setHeader("Content-Encoding", "gzip");
  res.send(zipped);
}

// Dead-connection detection via ping/pong. This is the ONLY way we notice a
// client that vanished ABRUPTLY (a crash, an incognito teardown, or - behind a
// proxy like Render that holds the dead upstream socket - a close whose signal
// never reaches us): there's no clean WS close and the pagehide beacon can't
// fire, so we fall back to "has this socket answered a ping lately?".
//
// This was previously 1s x 2 (~3s to give up), chased down as low as it would
// go to clear an abruptly-closed incognito tab from the roster fast. That
// turned out to be FAR too twitchy for live play: a client only has to go ~2s
// silent to be terminated, and ordinary causes do that all the time - Render's
// proxy jittering, a flaky mobile link, or (the big one when testing multiple
// tabs) a browser FREEZING a backgrounded tab, which suspends even its
// protocol-level pong replies. Every one of those killed a perfectly healthy
// connection, and the drop then cascaded into the "stuck reconnecting" bug
// (see RECONNECTION_GRACE_SECONDS in RaceRoom.ts). Connection stability matters
// more than shaving seconds off roster cleanup, so this is relaxed to ~15s of
// tolerance (5s x 3): a live client answers one trivial ping per 5s, and only
// a genuinely dead socket goes a full ~15s silent. The cost is only that a
// crash/incognito close (no beacon) lingers in the roster ~15s before "X left"
// instead of ~3s - a graceful close/refresh still clears fast via the beacon.
export const server = defineServer({
  transport: new WebSocketTransport({ pingInterval: 5000, pingMaxRetries: 3 }),
  rooms: {
    // Exactly one instance ever exists (see RaceRoom's onCreate and index.ts),
    // so joinOrCreate always lands everyone in the same lobby.
    race_room: defineRoom(RaceRoom),
    // One instance per code: joinOrCreate opens the room, or joins it if it's
    // already open.
    private_room: defineRoom(RaceRoom).filterBy(["code"]),
  },
  // Serves client/index.html on the same host/port as the game server, so
  // the deployed site is one process/one URL: no separate static host, and
  // no cross-origin WebSocket setup for the client to get right.
  express: (app) => {
    // Leave beacon (see RaceRoom.handleLeaveBeacon). The client fires
    // navigator.sendBeacon() here on pagehide - a plain HTTP POST, which a
    // WebSocket proxy (e.g. Render) forwards promptly even when it won't
    // forward the WS close frame - so a tab close is noticed right away
    // instead of waiting out the ~9-12s ping-timeout. sendBeacon always POSTs;
    // the identifying params ride in the query string (no body parser needed).
    // Registered before the static handler so it isn't shadowed by it.
    app.post("/leave", (req, res) => {
      const q = req.query as Record<string, string | undefined>;
      if (q.roomId && q.sessionId && q.token) {
        RaceRoom.handleLeaveBeacon(String(q.roomId), String(q.sessionId), String(q.token));
      }
      res.sendStatus(204);
    });
    // "Create room": hands out a code and the key that makes its creator the host.
    // The room itself opens when they follow the link.
    app.post("/rooms", (_req, res) => { res.json(newRoom()); });
    // Private room links. Same page as the lobby; the client reads the code from
    // the URL. Anything that isn't a valid code goes to the lobby.
    app.get("/r/:code", (req, res) => {
      if (!ROOM_CODE_PATTERN.test(req.params.code.toLowerCase())) return res.redirect("/");
      sendPage(req, res, "room");
    });
    app.get(["/", "/index.html"], (req, res) => sendPage(req, res, "lobby"));
    app.get(/^\/colyseus-sdk-[\d.]+\.js$/, sendSdk);
    app.use(express.static(path.dirname(PAGE)));
  },
});
