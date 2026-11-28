// ============================================================================
// rules.js — Constants, mosaic maths, scoring, legality, config, and the
// shared helpers. IMPORTS NOTHING.
//
// Everything in here is pure: it reads the state object it is handed and
// either answers a question or (for applyTake) mutates only that object. That
// is what lets the same code serve three callers without drifting apart:
//
//   state.js   the authoritative engine, which validates every move with
//              takeRefusal() and applies it with applyTake()
//   bot.js     which enumerates legalTakes() and simulates with applyTakePure()
//   ui.js      which shows previews and the reason a rack is refused
//
// "state" below means anything with the engine's public shape: players with
// boards, kilns, pool, poolLamp, scrap, turn, phase, config, nextStarter.
// publicState() has that shape, so a guest can run the same helpers on what
// it received.
//
// Vocabulary: tiles are drafted from Kilns (and the Pool, where leftovers
// gather) into Racks, set into the Mosaic, and anything that does not fit
// lands in Breakage. The Lamp marks who leads next round. The Bag is drawn
// from; the Scrap refills it.
// ============================================================================

export const PROTOCOL_VERSION = 1;

export const COLOURS = 5;
export const PER_COLOUR = 20;
export const TOTAL_TILES = COLOURS * PER_COLOUR;   // 100
export const LAMP = 5;
export const EMPTY = -1;
export const KILN_SIZE = 4;
export const KILNS_FOR = Object.freeze({ 2: 5, 3: 7, 4: 9 });
export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 4;
export const SIZE = 5;            // the mosaic is 5 x 5, and there are five racks
export const CELLS = SIZE * SIZE;

// Per-slot penalty magnitudes, and the running total for 0..7 filled slots.
export const BREAKAGE = Object.freeze([1, 1, 2, 2, 2, 3, 3]);
export const BREAKAGE_CUM = Object.freeze([0, 1, 2, 4, 6, 8, 11, 14]);
export const BREAKAGE_SLOTS = BREAKAGE.length;

export const ROW_BONUS = 2;
export const COL_BONUS = 7;
export const SET_BONUS = 10;

export const COLOUR_NAMES = Object.freeze(['Clay', 'Saffron', 'Jade', 'Ink', 'Bone']);

export function colourName(code) {
  return code === LAMP ? 'Lamp' : (COLOUR_NAMES[code] || '?');
}

// --- Mosaic maths ----------------------------------------------------------
// Flat array of 25, index r*5+c, each EMPTY or a colour 0..4.

export function idx(r, c) { return r * SIZE + c; }

/** Patterned mosaic: the colour printed at (r, c). Each row and column holds all five. */
export function colourAt(r, c) { return (c - r + SIZE) % SIZE; }

/** Patterned mosaic: the column colour k goes to in row r. Inverse of colourAt. */
export function columnFor(r, k) { return (r + k) % SIZE; }

export function emptyMosaic() { return new Array(CELLS).fill(EMPTY); }

export function mosaicRowHas(mosaic, r, k) {
  for (let c = 0; c < SIZE; c++) if (mosaic[idx(r, c)] === k) return true;
  return false;
}

export function mosaicColHas(mosaic, c, k) {
  for (let r = 0; r < SIZE; r++) if (mosaic[idx(r, c)] === k) return true;
  return false;
}

export function colourCount(mosaic, k) {
  let n = 0;
  for (let i = 0; i < CELLS; i++) if (mosaic[i] === k) n++;
  return n;
}

export function colTileCount(mosaic, c) {
  let n = 0;
  for (let r = 0; r < SIZE; r++) if (mosaic[idx(r, c)] !== EMPTY) n++;
  return n;
}

export function rowTileCount(mosaic, r) {
  let n = 0;
  for (let c = 0; c < SIZE; c++) if (mosaic[idx(r, c)] !== EMPTY) n++;
  return n;
}

/**
 * Points for a tile just placed at (r, c). `m` ALREADY contains the new tile.
 * Only contiguous tiles count; a gap breaks the chain. A lone tile scores 1.
 */
export function scorePlacement(m, r, c) {
  let h = 1;
  for (let x = c - 1; x >= 0 && m[idx(r, x)] !== EMPTY; x--) h++;
  for (let x = c + 1; x < SIZE && m[idx(r, x)] !== EMPTY; x++) h++;
  let v = 1;
  for (let y = r - 1; y >= 0 && m[idx(y, c)] !== EMPTY; y--) v++;
  for (let y = r + 1; y < SIZE && m[idx(y, c)] !== EMPTY; y++) v++;
  if (h === 1 && v === 1) return { points: 1, h: 1, v: 1 };
  return { points: (h > 1 ? h : 0) + (v > 1 ? v : 0), h, v };
}

/**
 * End-of-game bonuses for one mosaic: +2 per full row, +7 per full column,
 * +10 per colour with all five tiles on the mosaic (anywhere).
 */
export function endBonus(mosaic) {
  let rows = 0, cols = 0, sets = 0;
  for (let r = 0; r < SIZE; r++) if (rowTileCount(mosaic, r) === SIZE) rows++;
  for (let c = 0; c < SIZE; c++) if (colTileCount(mosaic, c) === SIZE) cols++;
  for (let k = 0; k < COLOURS; k++) if (colourCount(mosaic, k) === SIZE) sets++;
  return { rows, cols, sets, bonus: rows * ROW_BONUS + cols * COL_BONUS + sets * SET_BONUS };
}

export function hasFullRow(mosaic) {
  for (let r = 0; r < SIZE; r++) if (rowTileCount(mosaic, r) === SIZE) return true;
  return false;
}

/**
 * Free mosaic: the columns of row r where colour k may go. The cell must be
 * empty, and the colour must not already stand in that column (or row).
 */
export function freeColumns(mosaic, r, k) {
  const out = [];
  if (mosaicRowHas(mosaic, r, k)) return out;
  for (let c = 0; c < SIZE; c++) {
    if (mosaic[idx(r, c)] === EMPTY && !mosaicColHas(mosaic, c, k)) out.push(c);
  }
  return out;
}

// --- Config ------------------------------------------------------------------

export const MOSAIC_MODES = Object.freeze(['patterned', 'free']);

export const DEFAULTS = Object.freeze({
  mosaic: 'patterned',   // 'free' lets players choose the column when setting
  previews: true,        // assist: show what a rack or the round would score
});

// normalizeConfig rebuilds from THIS LIST rather than copying the object it
// was handed, so a hostile or stale peer cannot smuggle extra keys into state.
export const RULE_KEYS = Object.freeze(Object.keys(DEFAULTS));

export function normalizeConfig(cfg) {
  const src = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  return {
    mosaic: MOSAIC_MODES.includes(src.mosaic) ? src.mosaic : DEFAULTS.mosaic,
    previews: typeof src.previews === 'boolean' ? src.previews : DEFAULTS.previews,
  };
}

export function isFree(config) { return !!config && config.mosaic === 'free'; }
export function previewsOn(config) {
  return typeof (config && config.previews) === 'boolean' ? config.previews : DEFAULTS.previews;
}

export function describeSettings(config) {
  const cfg = normalizeConfig(config);
  const out = [cfg.mosaic === 'free' ? 'Free mosaic' : 'Patterned mosaic'];
  if (cfg.previews) out.push('Previews');
  return out;
}

// --- Bot levels ---------------------------------------------------------------
// Lives here rather than in bot.js because state.js has to validate a level
// coming off the wire, and state.js importing bot.js would close a cycle.

export const BOT_LEVELS = Object.freeze([
  Object.freeze({ id: 'easy', name: 'Easy', blurb: 'Plays loosely, and often settles for a tidy rack over a smart one.' }),
  Object.freeze({ id: 'medium', name: 'Medium', blurb: 'Weighs points, breakage and the patterns it is building.' }),
  Object.freeze({ id: 'hard', name: 'Hard', blurb: 'Also looks at what its move leaves the next player.' }),
]);

export const DEFAULT_BOT_LEVEL = 'medium';

export function botLevelFor(level) {
  return BOT_LEVELS.some((l) => l.id === level) ? level : DEFAULT_BOT_LEVEL;
}

// --- Randomness --------------------------------------------------------------
// An rng is a function returning a float in [0, 1). The engine takes one by
// injection (default: cryptoRng) so tests can seed every shuffle.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// One reader of `crypto`, called lazily on each use so a test that swaps the
// global before constructing anything still pins it.
export function cryptoRng() {
  return function rng() {
    const source = globalThis.crypto || (typeof window !== 'undefined' ? window.crypto : null);
    if (!source || !source.getRandomValues) return Math.random();
    const buf = new Uint32Array(1);
    source.getRandomValues(buf);
    return buf[0] / 4294967296;
  };
}

/** Uniform integer in [0, n). */
export function randInt(rng, n) {
  if (!Number.isInteger(n) || n <= 0) return 0;
  return Math.min(n - 1, Math.floor(rng() * n));
}

/** Fisher-Yates on a copy. */
export function shuffle(arr, rng = cryptoRng()) {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randInt(rng, i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Display names. Strips control characters (which can wreck a line of layout),
// collapses runs of whitespace, and caps the length so one player cannot push
// the scoreboard off a phone screen.
export const NAME_MAX = 16;
export function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

// --- Draft legality ----------------------------------------------------------

export function tilesIn(state, source, colour) {
  if (source === 'pool') return state.pool[colour] || 0;
  const kiln = state.kilns[source];
  if (!Array.isArray(kiln)) return 0;
  let n = 0;
  for (const t of kiln) if (t === colour) n++;
  return n;
}

/**
 * Why rack `dest` cannot take `colour` on this board, or null if it can.
 * 'break' is always allowed.
 */
export function rackRefusal(board, dest, colour) {
  if (dest === 'break') return null;
  const rack = board.racks[dest];
  if (rack.n >= dest + 1) return `Rack ${dest + 1} is full.`;
  if (rack.n > 0 && rack.c !== colour) return `Rack ${dest + 1} holds ${colourName(rack.c)}.`;
  if (mosaicRowHas(board.mosaic, dest, colour)) {
    return `${colourName(colour)} is already in mosaic row ${dest + 1}.`;
  }
  return null;
}

/**
 * Validates one draft move against `state`. Returns an error string for the
 * player, or null if the move is legal. Never mutates.
 */
export function takeRefusal(state, seat, take) {
  if (state.phase !== 'draft') return 'The draft is not under way.';
  if (!Number.isInteger(seat) || seat < 0 || seat >= state.players.length) return 'You are not seated.';
  if (state.turn !== seat) return 'It is not your turn.';
  const { source, colour, dest } = take || {};
  if (source !== 'pool' && !(Number.isInteger(source) && source >= 0 && source < state.kilns.length)) {
    return 'That is not a kiln.';
  }
  if (!Number.isInteger(colour) || colour < 0 || colour >= COLOURS) return 'That is not a colour.';
  if (dest !== 'break' && !(Number.isInteger(dest) && dest >= 0 && dest < SIZE)) return 'That is not a rack.';
  const n = tilesIn(state, source, colour);
  if (n === 0) {
    return source === 'pool'
      ? `There is no ${colourName(colour)} in the Pool.`
      : `Kiln ${source + 1} has no ${colourName(colour)}.`;
  }
  return rackRefusal(state.players[seat].board, dest, colour);
}

/** Every legal (source, colour, dest) for `seat`. Always non-empty while tiles remain. */
export function legalTakes(state, seat) {
  const out = [];
  if (state.phase !== 'draft' || state.turn !== seat) return out;
  const board = state.players[seat].board;
  const dests = [];
  for (let r = 0; r < SIZE; r++) dests.push(r);
  dests.push('break');
  const sources = ['pool'];
  for (let i = 0; i < state.kilns.length; i++) sources.push(i);
  for (const source of sources) {
    for (let colour = 0; colour < COLOURS; colour++) {
      if (tilesIn(state, source, colour) === 0) continue;
      for (const dest of dests) {
        if (rackRefusal(board, dest, colour) === null) out.push({ source, colour, dest });
      }
    }
  }
  return out;
}

/** True when no tile is left in any kiln or the Pool. */
export function marketEmpty(state) {
  for (const k of state.kilns) if (k.length) return false;
  for (let c = 0; c < COLOURS; c++) if (state.pool[c]) return false;
  return true;
}

/** Puts a piece on the Breakage; beyond seven slots a colour goes to the Scrap. */
export function placeOnBreakage(state, board, code) {
  if (board.breakage.length < BREAKAGE_SLOTS) {
    board.breakage.push(code);
    return true;
  }
  // The Lamp, if it is what overflowed, is simply not placed.
  if (code !== LAMP) state.scrap[code]++;
  return false;
}

/**
 * Applies a LEGAL take to `state` (mutating it): the market, the rack, the
 * Breakage, the Pool and the Lamp. Does not advance the turn, log, or end the
 * draft; the caller owns that. Returns what happened, for the log and the UI.
 */
export function applyTake(state, seat, { source, colour, dest }) {
  const board = state.players[seat].board;
  const n = tilesIn(state, source, colour);
  let tookLamp = false;
  let toPool = 0;
  const mix = [0, 0, 0, 0, 0];   // what the kiln's other tiles added to the Pool

  if (source === 'pool') {
    state.pool[colour] = 0;
    if (state.poolLamp) {
      state.poolLamp = false;
      state.nextStarter = seat;
      placeOnBreakage(state, board, LAMP);
      tookLamp = true;
    }
  } else {
    for (const t of state.kilns[source]) {
      if (t !== colour) { state.pool[t]++; toPool++; mix[t]++; }
    }
    state.kilns[source] = [];
  }

  let placed = 0;
  if (dest !== 'break') {
    const rack = board.racks[dest];
    placed = Math.min(n, dest + 1 - rack.n);
    rack.c = colour;
    rack.n += placed;
  }
  const broke = n - placed;
  for (let i = 0; i < broke; i++) placeOnBreakage(state, board, colour);
  return { n, placed, broke, toPool, mix, tookLamp };
}

/**
 * One sentence for a take, shared by the engine's log and the live-region
 * announcer. `a` is a lastAction record (or anything with its fields).
 */
export function describeTake(name, a) {
  const from = a.source === 'pool' ? 'the Pool' : `Kiln ${a.source + 1}`;
  let s = `${name} took ${a.count} ${colourName(a.colour)} from ${from}`;
  if (a.tookLamp) s += ' and the Lamp';
  s += a.dest === 'break' ? ' to Breakage' : ` to Rack ${a.dest + 1}`;
  const extra = [];
  if (a.dest !== 'break' && a.broke > 0) extra.push(`${a.broke} broke`);
  if (a.toPool > 0) {
    const parts = [];
    for (let k = 0; k < COLOURS; k++) if (a.mix && a.mix[k] > 0) parts.push(`${a.mix[k]} ${colourName(k)}`);
    extra.push(`${parts.length ? parts.join(' and ') : a.toPool} to the Pool`);
  }
  return s + (extra.length ? '; ' + extra.join('; ') : '') + '.';
}

function cloneBoard(b) {
  return {
    score: b.score,
    mosaic: b.mosaic.slice(),
    racks: b.racks.map((r) => ({ c: r.c, n: r.n })),
    breakage: b.breakage.slice(),
    pending: b.pending,
  };
}

/** A copy of the parts of `state` that a draft move touches. */
export function cloneForSim(state) {
  return {
    phase: state.phase,
    config: state.config,
    players: state.players.map((p) => ({ id: p.id, name: p.name, isBot: p.isBot, board: cloneBoard(p.board) })),
    kilns: state.kilns.map((k) => k.slice()),
    pool: state.pool.slice(),
    poolLamp: state.poolLamp,
    scrap: state.scrap.slice(),
    turn: state.turn,
    round: state.round,
    nextStarter: state.nextStarter ?? null,
  };
}

/**
 * Returns a NEW state with `take` applied and the turn advanced (the input is
 * not touched). `roundOver` is set when the market is empty afterwards, in
 * which case the turn is left alone. Used by the Hard bot to look one move
 * ahead.
 */
export function applyTakePure(state, seat, take) {
  const next = cloneForSim(state);
  const info = applyTake(next, seat, take);
  next.lastTake = info;
  if (marketEmpty(next)) {
    next.roundOver = true;
  } else {
    next.turn = (seat + 1) % next.players.length;
  }
  return next;
}

// --- Previews and simulation ---------------------------------------------------

/**
 * Where would a full rack `r` of colour `k` set on this board, and for how
 * many points? Rows above it that are already full set first (top to bottom),
 * exactly as the engine does. In the free mosaic the best-scoring legal column
 * is assumed. `broke: true` means there is no legal column and the rack would
 * be lost to Breakage.
 */
export function placementIfFull(board, r, k, mode) {
  const sim = board.mosaic.slice();
  for (let y = 0; y < r; y++) {
    const rack = board.racks[y];
    if (rack.n === y + 1 && rack.c >= 0) {
      const col = mode === 'free' ? bestFreeColumn(sim, y, rack.c) : columnFor(y, rack.c);
      if (col >= 0 && sim[idx(y, col)] === EMPTY) sim[idx(y, col)] = rack.c;
    }
  }
  const col = mode === 'free' ? bestFreeColumn(sim, r, k) : columnFor(r, k);
  if (col < 0 || sim[idx(r, col)] !== EMPTY) return { col: -1, points: 0, h: 0, v: 0, broke: true, mosaic: sim };
  sim[idx(r, col)] = k;
  const s = scorePlacement(sim, r, col);
  return { col, points: s.points, h: s.h, v: s.v, broke: false, mosaic: sim };
}

/** Free mosaic: the legal column with the best immediate score (ties: lowest). -1 if none. */
export function bestFreeColumn(mosaic, r, k) {
  const cols = freeColumns(mosaic, r, k);
  let best = -1, bestScore = -Infinity;
  for (const c of cols) {
    mosaic[idx(r, c)] = k;
    const pts = scorePlacement(mosaic, r, c).points + 0.01 * colTileCount(mosaic, c);
    mosaic[idx(r, c)] = EMPTY;
    if (pts > bestScore) { bestScore = pts; best = c; }
  }
  return best;
}

/**
 * What the round would be worth if it ended now: points for racks that are
 * full, and the Breakage penalty. For the "this round" preview line.
 */
export function previewRound(board, mode) {
  let gain = 0;
  let broken = 0;
  const sim = board.mosaic.slice();
  for (let r = 0; r < SIZE; r++) {
    const rack = board.racks[r];
    if (rack.n !== r + 1 || rack.c < 0) continue;
    const col = mode === 'free' ? bestFreeColumn(sim, r, rack.c) : columnFor(r, rack.c);
    if (col < 0 || sim[idx(r, col)] !== EMPTY) { broken += r + 1; continue; }
    sim[idx(r, col)] = rack.c;
    gain += scorePlacement(sim, r, col).points;
  }
  const penalty = BREAKAGE_CUM[Math.min(BREAKAGE_SLOTS, board.breakage.length)];
  return { gain, penalty, broken };
}
