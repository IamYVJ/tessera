// ============================================================================
// guards.js — Validation for anything that arrives from another device.
//
// IMPORTS NOTHING. Every other module can depend on this one without creating
// a cycle, and it drops straight into Node for the test suite.
//
// The threat model is worth being precise about. Tessera is a perfect-
// information game, so there is nothing here to STEAL: every peer already
// sees every rack, mosaic and kiln. What a hostile peer can still do is
// corrupt state or crash the tab: a rack index of 1e9, a config patch with ten
// thousand keys, a 40MB frame, or a flood of messages that pins the main
// thread. That is what these functions bound.
//
// These are NOT authentication and NOT rule enforcement. The rules live in
// state.js, and they run on every message regardless of what passes here.
// ============================================================================

export const MAX_TYPE_LEN = 40;

// The minimum shape every message must have before anything looks at it.
// Arrays are rejected explicitly: `typeof [] === 'object'` and an array with a
// `type` property would otherwise sail through.
export function validEnvelope(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  if (typeof msg.type !== 'string' || !msg.type || msg.type.length > MAX_TYPE_LEN) return null;
  return msg;
}

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function validClientId(raw) {
  return typeof raw === 'string' && CLIENT_ID_RE.test(raw) ? raw : null;
}

export function validPlayerId(raw) {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 64 ? raw : null;
}

// Bounded so one peer cannot hand the host a million-key object to iterate.
// The contents are re-derived key by key in rules.js; this only caps the work.
const MAX_PATCH_KEYS = 16;

export function validConfigPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (!keys.length || keys.length > MAX_PATCH_KEYS) return null;
  return raw;
}

const MAX_NAME_LEN = 64;

// Length only. The real cleaning (control characters, whitespace, the 16-char
// display cap) is cleanName in rules.js; this just stops a megabyte of text
// reaching it.
export function validNameField(raw) {
  return typeof raw === 'string' && raw.length <= MAX_NAME_LEN ? raw : null;
}

// --- Game fields -----------------------------------------------------------
// Hardcoded rather than imported: this file imports nothing, and these are the
// fixed dimensions of the game (see rules.js).
const COLOURS = 5;
const RACKS = 5;
const MAX_PLAYERS = 4;
const MAX_KILNS = 9;
const KILNS_FOR = { 2: 5, 3: 7, 4: 9 };

/** 'pool' or a kiln index 0..8. */
export function validSource(raw) {
  if (raw === 'pool') return 'pool';
  return Number.isInteger(raw) && raw >= 0 && raw < MAX_KILNS ? raw : null;
}

/** A tile colour 0..4. */
export function validColour(raw) {
  return Number.isInteger(raw) && raw >= 0 && raw < COLOURS ? raw : null;
}

/** A rack index 0..4, or 'break'. */
export function validDest(raw) {
  if (raw === 'break') return 'break';
  return Number.isInteger(raw) && raw >= 0 && raw < RACKS ? raw : null;
}

/** A mosaic row or column 0..4. */
export function validCell(raw) {
  return Number.isInteger(raw) && raw >= 0 && raw < 5 ? raw : null;
}

const LEVEL_IDS = ['easy', 'medium', 'hard'];
export function validBotLevel(raw) {
  return typeof raw === 'string' && LEVEL_IDS.includes(raw) ? raw : null;
}

/** -1 or 1, for moveSeat. */
export function validDir(raw) {
  return raw === -1 || raw === 1 ? raw : null;
}

// A leaky-bucket rate limiter. Deliberately generous: a human clicks a few
// times a second, so this only bites on a flood.
//
// `now` is a parameter rather than a Date.now() call inside, for the same
// reason the engine has no timers: the test suite drives it by hand.
export class TokenBucket {
  constructor({ capacity = 40, refillPerSec = 15, now = Date.now() } = {}) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this.last = now;
  }

  take(now = Date.now()) {
    const elapsed = Math.max(0, now - this.last) / 1000;
    this.last = now;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

// 64KB. A legitimate message in this game is a few hundred bytes to a few KB;
// the largest is a full state broadcast (four boards, nine kilns, a log).
export const MAX_FRAME_BYTES = 65536;

// The only place a raw PeerJS payload becomes an object. Binary frames are
// rejected outright rather than decoded: this app never sends any, so one can
// only be an attempt to find a parser bug.
export function decodePeerFrame(raw, { maxBytes = MAX_FRAME_BYTES } = {}) {
  if (typeof raw === 'string') {
    if (raw.length > maxBytes) return null;
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return null; }
    return validEnvelope(msg);
  }
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return null;
  return validEnvelope(raw);
}

// How many simultaneous peer connections the host will hold open. Tessera
// seats four, so three guests; the allowance is for reconnecting players that
// are briefly present twice and for the odd stranger being turned away with a
// readable "full".
export const MAX_CONNECTIONS = 12;

const MAX_LOG = 20;

function isPlainObject(raw) {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}

function intIn(n, lo, hi) {
  return Number.isInteger(n) && n >= lo && n <= hi;
}

function countsOk(arr, len = COLOURS) {
  if (!Array.isArray(arr) || arr.length !== len) return false;
  for (const n of arr) if (!Number.isInteger(n) || n < 0 || n > 100) return false;
  return true;
}

function boardOk(b) {
  if (!isPlainObject(b)) return false;
  if (!Number.isInteger(b.score) || b.score < 0 || b.score > 100000) return false;
  if (!Array.isArray(b.mosaic) || b.mosaic.length !== 25) return false;
  for (const v of b.mosaic) if (!intIn(v, -1, 4)) return false;
  if (!Array.isArray(b.racks) || b.racks.length !== RACKS) return false;
  for (let r = 0; r < RACKS; r++) {
    const rack = b.racks[r];
    if (!isPlainObject(rack)) return false;
    if (!intIn(rack.c, -1, 4)) return false;
    if (!intIn(rack.n, 0, r + 1)) return false;
  }
  if (!Array.isArray(b.breakage) || b.breakage.length > 7) return false;
  for (const v of b.breakage) if (!intIn(v, 0, 5)) return false;
  if (b.pending !== undefined && !intIn(b.pending, -1, 4)) return false;
  return true;
}

function boundedArray(raw, max) {
  return Array.isArray(raw) && raw.length <= max;
}

/**
 * The host's whole-game broadcast, as received by a guest.
 *
 * This is the most trusted message in the protocol and deserves the most
 * scrutiny: the guest renders it directly, so a mosaic array of the wrong
 * length or a kiln that is a string rather than an array is a crashed tab
 * mid-game. A guest cannot verify the game was played LEGALLY: it has no
 * engine of its own and host-authoritative is the whole design, so this
 * deliberately checks shape and bounds only.
 *
 * Returns the object unchanged, or null.
 */
export function validPublicState(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.phase !== 'string') return null;
  if (!isPlainObject(raw.config)) return null;

  if (!Array.isArray(raw.players) || raw.players.length > MAX_PLAYERS) return null;
  for (const p of raw.players) {
    if (!isPlainObject(p)) return null;
    if (typeof p.id !== 'string' || !p.id) return null;
    if (typeof p.name !== 'string') return null;
    if (p.wins !== undefined && (!Number.isInteger(p.wins) || p.wins < 0)) return null;
    if (!boardOk(p.board)) return null;
  }
  const n = raw.players.length;

  // Zero kilns in the lobby; otherwise exactly the count for this table size.
  if (!Array.isArray(raw.kilns)) return null;
  if (raw.kilns.length !== 0 && raw.kilns.length !== KILNS_FOR[n]) return null;
  for (const k of raw.kilns) {
    if (!Array.isArray(k) || k.length > 4) return null;
    for (const t of k) if (!intIn(t, 0, 4)) return null;
  }

  if (!countsOk(raw.pool)) return null;
  if (!countsOk(raw.scrap)) return null;
  if (!countsOk(raw.bagCounts)) return null;
  if (typeof raw.poolLamp !== 'boolean') return null;

  if (!Number.isInteger(raw.turn) || raw.turn < 0 || (n > 0 ? raw.turn >= n : raw.turn !== 0)) return null;
  if (!Number.isInteger(raw.round) || raw.round < 0 || raw.round > 1000) return null;
  if (!Number.isInteger(raw.seq) || raw.seq < 0) return null;

  if (!Array.isArray(raw.log) || raw.log.length > MAX_LOG) return null;
  for (const entry of raw.log) {
    if (!isPlainObject(entry) || typeof entry.text !== 'string' || entry.text.length > 400) return null;
  }

  if (raw.currentActors !== undefined) {
    if (!boundedArray(raw.currentActors, MAX_PLAYERS)) return null;
    for (const id of raw.currentActors) if (typeof id !== 'string') return null;
  }

  // lastAction / lastRound / final: null or a plain object with bounded arrays.
  if (raw.lastAction !== null && raw.lastAction !== undefined && !isPlainObject(raw.lastAction)) return null;
  if (raw.lastRound !== null && raw.lastRound !== undefined) {
    const lr = raw.lastRound;
    if (!isPlainObject(lr) || !boundedArray(lr.rows, MAX_PLAYERS)) return null;
    for (const row of lr.rows) {
      if (!isPlainObject(row) || !boundedArray(row.placements, 5)) return null;
      for (const pl of row.placements) if (!isPlainObject(pl)) return null;
    }
  }
  if (raw.final !== null && raw.final !== undefined) {
    const f = raw.final;
    if (!isPlainObject(f) || !boundedArray(f.standings, MAX_PLAYERS) || !boundedArray(f.winners, MAX_PLAYERS)) return null;
    for (const s of f.standings) if (!isPlainObject(s)) return null;
  }

  if (raw.endedEarly !== undefined && typeof raw.endedEarly !== 'boolean') return null;
  return raw;
}
