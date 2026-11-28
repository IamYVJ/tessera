// ============================================================================
// test-engine.mjs — Headless suite. `npm test` (fast) / `npm run test:full`.
//
// Node only, zero dependencies, no DOM. Everything under js/ that matters to
// the rules is importable straight into Node precisely because none of it
// touches the document or the clock. The engine takes its RNG by injection
// (mulberry32 below), so every game here is reproducible from its seed.
// ============================================================================

import {
  COLOURS, PER_COLOUR, TOTAL_TILES, LAMP, EMPTY, KILN_SIZE, KILNS_FOR, MIN_PLAYERS, MAX_PLAYERS,
  BREAKAGE, BREAKAGE_CUM, ROW_BONUS, COL_BONUS, SET_BONUS, COLOUR_NAMES, PROTOCOL_VERSION,
  idx, colourAt, columnFor, emptyMosaic, mosaicRowHas, mosaicColHas, colourCount,
  scorePlacement, endBonus, freeColumns,
  DEFAULTS, RULE_KEYS, normalizeConfig, BOT_LEVELS, botLevelFor, DEFAULT_BOT_LEVEL,
  mulberry32, cryptoRng, shuffle, randInt, cleanName,
  tilesIn, rackRefusal, takeRefusal, legalTakes, marketEmpty, applyTake, applyTakePure,
  placementIfFull, previewRound,
} from '../js/rules.js';
import {
  validEnvelope, validConfigPatch, validClientId, validNameField, validPlayerId,
  validSource, validColour, validDest, validCell, validBotLevel, validDir,
  validPublicState, decodePeerFrame, TokenBucket,
  MAX_TYPE_LEN, MAX_FRAME_BYTES, MAX_CONNECTIONS,
} from '../js/guards.js';
import { GameEngine, PHASES, tileCounts, STATE_VERSION, LOG_LIMIT } from '../js/state.js';
import { applyGameIntent, GAME_INTENTS, PLAYER_INTENTS, OWNER_INTENTS } from '../js/intents.js';
import { chooseTake, chooseColumn, evaluateTake, createBotDriver, BOT_THINK_MS, BOT_ROUND_START_MS, BOT_SET_MS } from '../js/bot.js';
// @@IMPORTS@@
import {
  normalizeCode, generateRoomCode, CODE_LENGTH,
  clientId, loadName, saveName, loadCode, saveCode,
  saveSession, loadSession, clearSession, saveEngineSnapshot, loadEngineSnapshot,
  inviteUrl, readRoomParam,
} from '../js/util.js';
import {
  PEER_PREFIX, peerIdForCode, codeFromPeerId, isFatalPeerError, describePeerError, createHost,
} from '../js/net.js';
import {
  SERVER_URL, SERVER_HEALTH, serverConfigured, HEALTH_TIMEOUT_MS, HEALTH_RETRIES,
} from '../js/config.js';
// The packaging sections at the bottom touch the filesystem: they check that
// sw.js still precaches every module the app actually imports, and that no
// source file spells the name of the commercial game this one is modelled on.
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';

let passed = 0;
let failed = 0;

function ok(cond, msg) {
  if (cond) { passed++; } else { failed++; console.error('  x FAIL:', msg); }
}

function eq(actual, expected, msg) {
  ok(actual === expected, `${msg} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);
}

function same(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg} (got ${a}, want ${e})`);
}

// Full mode runs the slow statistical sections at their real size; the default
// run shrinks them so `npm test` stays a quick check. See the `pick(fast,
// full)` call sites; everything else is identical in both modes.
const FULL = process.argv.includes('--full') || process.env.TEST_FULL === '1';
const pick = (fast, full) => (FULL ? full : fast);

// Each section header also reports how long the PREVIOUS one took, so a slow
// section shows up in the output instead of having to be hunted for.
let sectionName = null;
let sectionStart = 0;
function endSection() {
  if (sectionName === null) return;
  const ms = Date.now() - sectionStart;
  if (ms >= 1000) console.log(`  (${sectionName}: ${(ms / 1000).toFixed(1)}s)`);
}
function section(t) {
  endSection();
  console.log('\n- ' + t);
  sectionName = t;
  sectionStart = Date.now();
}
console.log(`mode: ${FULL ? 'full' : 'fast (pass --full or TEST_FULL=1 for the whole suite)'}`);

// Deterministic crypto for the few things that still read it directly: room
// codes and client ids. Engines get their own seeded rng instead.
let prng = 0;
function seed(n) { prng = n >>> 0; }
Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: {
    getRandomValues(buf) {
      for (let i = 0; i < buf.length; i++) {
        prng = (prng + 0x6D2B79F5) >>> 0;
        let t = prng;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        buf[i] = (t ^ (t >>> 14)) >>> 0;
      }
      return buf;
    },
  },
});
seed(1);

// --- Helpers ---------------------------------------------------------------

const LETTERS = { C: 0, S: 1, J: 2, I: 3, B: 4 };

// A mosaic as ASCII art, so a test position reads the way it looks. Five rows
// of five characters. C/S/J/I/B are the colours, '.' is empty, and 'x' is
// "whatever the patterned layout prints here" (colour does not matter to the
// score, only occupancy does).
function mosaicFrom(rows) {
  if (rows.length !== 5) throw new Error(`expected 5 rows, got ${rows.length}`);
  const m = emptyMosaic();
  rows.forEach((row, r) => {
    const cells = row.replace(/\s+/g, '');
    if (cells.length !== 5) throw new Error(`row ${r} is ${cells.length} wide`);
    for (let c = 0; c < 5; c++) {
      const ch = cells[c];
      if (ch === '.') continue;
      m[idx(r, c)] = ch === 'x' ? colourAt(r, c) : LETTERS[ch.toUpperCase()];
    }
  });
  return m;
}

function mosaicWith(cells) {
  const m = emptyMosaic();
  for (const [r, c] of cells) m[idx(r, c)] = colourAt(r, c);
  return m;
}

// --- Wall maths ------------------------------------------------------------

section('mosaic maths');
{
  for (let r = 0; r < 5; r++) {
    const rowColours = new Set(), colColours = new Set();
    for (let c = 0; c < 5; c++) { rowColours.add(colourAt(r, c)); colColours.add(colourAt(c, r)); }
    eq(rowColours.size, 5, `patterned row ${r} holds all five colours`);
    eq(colColours.size, 5, `patterned column ${r} holds all five colours`);
  }
  let inverse = true;
  for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) if (columnFor(r, colourAt(r, c)) !== c) inverse = false;
  ok(inverse, 'columnFor(r, colourAt(r, c)) === c for all 25 cells');
  eq(colourAt(0, 0), 0, 'Clay at the top-left');
  eq(colourAt(1, 0), 4, 'Bone at row 1, column 0');
  eq(columnFor(1, 0), 1, 'Clay goes to column 1 in row 1');

  eq(COLOURS * PER_COLOUR, TOTAL_TILES, 'one hundred tiles');
  eq(TOTAL_TILES, 100, '... literally');
  same(BREAKAGE, [1, 1, 2, 2, 2, 3, 3], 'breakage slot penalties');
  eq(COLOUR_NAMES.length, 5, 'five colours are named');
  same(KILNS_FOR, { 2: 5, 3: 7, 4: 9 }, 'kilns per table size');
  eq(MIN_PLAYERS, 2, 'minimum two players');
  eq(MAX_PLAYERS, 4, 'maximum four players');
  eq(KILN_SIZE, 4, 'four tiles to a kiln');
}

section('scorePlacement');
{
  const cases = [
    ['A lone tile', [], [2, 2], 1],
    ['B two in a row', [[2, 1]], [2, 2], 2],
    ['C row of 3 plus column of 3', [[2, 0], [2, 1], [0, 2], [1, 2]], [2, 2], 6],
    ['D a gap breaks the chain', [[2, 0]], [2, 2], 1],
    ['E full row and full column', [[0, 0], [0, 1], [0, 2], [0, 3], [1, 4], [2, 4], [3, 4], [4, 4]], [0, 4], 10],
    ['F column of 3 only', [[1, 2], [3, 2]], [2, 2], 3],
    ['G row of 3 plus column of 2', [[2, 3], [2, 4], [1, 2]], [2, 2], 5],
    ['H vertical pair only', [[0, 0], [0, 1]], [1, 0], 2],
  ];
  for (const [name, existing, [r, c], want] of cases) {
    const m = mosaicWith(existing);
    m[idx(r, c)] = colourAt(r, c);
    eq(scorePlacement(m, r, c).points, want, `case ${name}`);
  }
  const m = mosaicWith([[2, 0], [2, 1], [0, 2], [1, 2]]);
  m[idx(2, 2)] = colourAt(2, 2);
  const s = scorePlacement(m, 2, 2);
  eq(s.h, 3, 'reports the horizontal run');
  eq(s.v, 3, 'and the vertical run');
  const lone = scorePlacement(mosaicWith([[2, 2]]), 2, 2);
  same([lone.points, lone.h, lone.v], [1, 1, 1], 'a lone tile is 1 point, 1 by 1');
  const mm = mosaicFrom(['x x . . .', '. . . . .', '. . . . .', '. . . . .', '. . . . .']);
  eq(mm[idx(0, 0)], 0, 'mosaicFrom reads x as the patterned colour');
}

section('breakage');
{
  same(BREAKAGE_CUM, [0, 1, 2, 4, 6, 8, 11, 14], 'cumulative breakage penalties');
  for (let i = 0; i <= 7; i++) {
    let sum = 0;
    for (let k = 0; k < i; k++) sum += BREAKAGE[k];
    eq(BREAKAGE_CUM[i], sum, `${i} filled slots cost ${sum}`);
  }
  eq(Math.max(0, 1 - BREAKAGE_CUM[4]), 0, 'a score of 1 with 4 broken tiles clamps to 0');
}

section('end bonuses');
{
  const diag = emptyMosaic();
  for (let c = 0; c < 5; c++) diag[idx(0, c)] = colourAt(0, c);
  for (let r = 0; r < 5; r++) diag[idx(r, 0)] = colourAt(r, 0);
  for (let i = 0; i < 5; i++) diag[idx(i, i)] = colourAt(i, i);
  let tiles = 0;
  for (const v of diag) if (v !== EMPTY) tiles++;
  eq(tiles, 13, 'row 0, column 0 and the diagonal are 13 tiles');
  const b = endBonus(diag);
  same([b.rows, b.cols, b.sets, b.bonus], [1, 1, 1, 19], '1 row + 1 column + 1 set = +19');

  const full = emptyMosaic();
  for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) full[idx(r, c)] = colourAt(r, c);
  const f = endBonus(full);
  same([f.rows, f.cols, f.sets, f.bonus], [5, 5, 5, 95], 'a full mosaic is +95');
  eq(endBonus(emptyMosaic()).bonus, 0, 'an empty mosaic is worth nothing');
  eq(ROW_BONUS * 5 + COL_BONUS * 5 + SET_BONUS * 5, 95, 'the constants agree');

  // Free mode: five of a colour anywhere is a set.
  const free = emptyMosaic();
  const spots = [[0, 0], [1, 1], [2, 3], [3, 2], [4, 4]];
  for (const [r, c] of spots) free[idx(r, c)] = 3;
  eq(endBonus(free).sets, 1, 'five Ink anywhere on the mosaic is a set');
  free[idx(4, 4)] = EMPTY;
  eq(endBonus(free).sets, 0, 'four is not');
}

// --- Engine helpers ----------------------------------------------------------

const NAMES = ['Ana', 'Bo', 'Cy', 'Dee'];

// A started game with `n` humans, a seeded rng, and the given config.
function newGame(n, { rngSeed = 1, ...config } = {}) {
  const e = new GameEngine({ rng: mulberry32(rngSeed) });
  for (let i = 0; i < n; i++) e.addPlayer(NAMES[i], { clientId: `client-${i}-aaaaaaaa` });
  if (Object.keys(config).length) e.setConfig(config);
  const res = e.startGame();
  if (!res.ok) throw new Error(res.error);
  return e;
}

const rt = (e) => JSON.parse(JSON.stringify(e.serialize()));
const snap = (e) => JSON.stringify(e.serialize());
const cur = (e) => e.players[e.turn].id;

// Replaces the market with a known position (conservation is not the point of
// the unit tests that use this; the simulations check that).
function setMarket(e, { kilns, pool = [0, 0, 0, 0, 0], poolLamp = true }) {
  e.kilns = e.kilns.map((_, i) => (kilns[i] ? kilns[i].slice() : []));
  e.pool = pool.slice();
  e.poolLamp = poolLamp;
  e.nextStarter = null;
}

function tileTotal(e) {
  return tileCounts(e).reduce((a, b) => a + b, 0);
}

// Every invariant the rules promise, checked after every action of a
// simulated game. Returns an error string or null.
function invariantError(e) {
  if (e.phase === PHASES.LOBBY) return null;
  const counts = tileCounts(e);
  for (let k = 0; k < COLOURS; k++) {
    if (counts[k] !== PER_COLOUR) return `colour ${k} has ${counts[k]} tiles, want ${PER_COLOUR}`;
  }
  let lamps = e.poolLamp ? 1 : 0;
  for (const p of e.players) for (const t of p.board.breakage) if (t === LAMP) lamps++;
  if (e.phase === PHASES.DRAFT || e.phase === PHASES.SETTING) {
    if (!(lamps === 1 || (lamps === 0 && e.nextStarter !== null))) return `lamp count ${lamps}`;
  }
  const free = e.config.mosaic === 'free';
  for (const p of e.players) {
    const b = p.board;
    if (b.score < 0) return 'negative score';
    if (b.breakage.length > 7) return 'breakage overflow';
    for (let r = 0; r < 5; r++) {
      const rk = b.racks[r];
      if (rk.n > r + 1 || rk.n < 0) return `rack ${r} holds ${rk.n}`;
      if ((rk.n === 0) !== (rk.c === -1)) return `rack ${r} colour/count disagree`;
      if (rk.n > 0 && mosaicRowHas(b.mosaic, r, rk.c)) return `rack ${r} colour already in its row`;
    }
    for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) {
      const v = b.mosaic[idx(r, c)];
      if (v !== EMPTY && !free && v !== colourAt(r, c)) return `cell ${r},${c} breaks the pattern`;
    }
    for (let k = 0; k < COLOURS; k++) {
      for (let r = 0; r < 5; r++) {
        let n = 0; for (let c = 0; c < 5; c++) if (b.mosaic[idx(r, c)] === k) n++;
        if (n > 1) return `row ${r} has colour ${k} twice`;
      }
      for (let c = 0; c < 5; c++) {
        let n = 0; for (let r = 0; r < 5; r++) if (b.mosaic[idx(r, c)] === k) n++;
        if (n > 1) return `column ${c} has colour ${k} twice`;
      }
    }
  }
  for (const k of e.kilns) if (k.length > 4) return 'kiln over 4';
  if (e.phase === PHASES.DRAFT && e.legalTakes().length === 0) return 'draft with no legal take';
  if (e.phase === PHASES.GAME_OVER && e.final) {
    for (const s of e.final.standings) {
      if (e.final.reason !== 'ended' && s.total !== s.base + s.bonus) return 'final total != base + bonus';
    }
  }
  return null;
}

// --- Draft -------------------------------------------------------------------

section('draft: taking tiles');
{
  const e = newGame(2, { rngSeed: 7 });
  eq(e.kilns.length, 5, 'two players get five kilns');
  ok(e.kilns.every((k) => k.length === 4), 'each is fired with four tiles');
  eq(e.bag.length, 80, 'twenty tiles left the Bag');
  eq(e.poolLamp, true, 'the Lamp starts in the Pool');
  eq(e.round, 1, 'round one');
  ok(e.kilns.every((k) => k.every((t, i) => i === 0 || k[i - 1] <= t)), 'kilns are sorted');
  eq(newGame(3).kilns.length, 7, 'three players get seven kilns');
  eq(newGame(4).kilns.length, 9, 'four players get nine kilns');
  eq(newGame(4).bag.length, 64, 'and 36 tiles are drawn');

  // Taking from a kiln sends the rest to the Pool and empties the kiln.
  setMarket(e, { kilns: [[0, 0, 1, 2], [3, 3, 3, 4]] });
  const a = e.turn;
  let res = e.take(cur(e), { source: 0, colour: 0, dest: 1 });
  ok(res.ok, 'a legal take succeeds');
  same(e.kilns[0], [], 'the kiln is emptied');
  same(e.pool, [0, 1, 1, 0, 0], 'the leftovers went to the Pool');
  same(e.players[a].board.racks[1], { c: 0, n: 2 }, 'two Clay sit in Rack 2');
  eq(e.turn, (a + 1) % 2, 'the turn passes');
  eq(e.lastAction.type, 'take', 'lastAction records it');
  same([e.lastAction.count, e.lastAction.placed, e.lastAction.broke, e.lastAction.toPool], [2, 2, 0, 2], 'with the counts');
  ok(/took 2 Clay from Kiln 1 to Rack 2; 1 Saffron and 1 Jade to the Pool\./.test(e.log[e.log.length - 1].text),
    `the log says what happened (${e.log[e.log.length - 1].text})`);

  // First Pool taker gets the Lamp in the leftmost slot; the second does not.
  const b = e.turn;
  res = e.take(cur(e), { source: 'pool', colour: 1, dest: 0 });
  ok(res.ok, 'taking from the Pool works');
  same(e.players[b].board.breakage, [LAMP], 'the Lamp is the first piece in Breakage');
  eq(e.nextStarter, b, 'and that player leads the next round');
  eq(e.poolLamp, false, 'the Pool no longer holds it');
  same(e.players[b].board.racks[0], { c: 1, n: 1 }, 'one Saffron fits Rack 1');
  ok(e.lastAction.tookLamp, 'lastAction notes the Lamp');
  const c = e.turn;
  res = e.take(cur(e), { source: 'pool', colour: 2, dest: 2 });
  ok(res.ok, 'a second Pool take');
  same(e.players[c].board.breakage, [], 'takes no Lamp');
  eq(e.nextStarter, b, 'and does not change who leads next');
}

section('draft: overflow, breakage and the Lamp');
{
  // Overflow: 4 tiles into Rack 2 (cap 2) places 2 and breaks 2.
  let e = newGame(2, { rngSeed: 3 });
  setMarket(e, { kilns: [[3, 3, 3, 3], [4]] });
  let seat = e.turn;
  ok(e.take(cur(e), { source: 0, colour: 3, dest: 1 }).ok, 'take four Ink to Rack 2');
  same(e.players[seat].board.racks[1], { c: 3, n: 2 }, 'two fit');
  same(e.players[seat].board.breakage, [3, 3], 'two break');
  eq(e.lastAction.broke, 2, 'lastAction counts the breakage');

  // Straight to Breakage is always legal, even with a rack that would fit.
  e = newGame(2, { rngSeed: 3 });
  setMarket(e, { kilns: [[0, 1, 1, 1], [4]] });
  seat = e.turn;
  ok(e.take(cur(e), { source: 0, colour: 1, dest: 'break' }).ok, 'dump three Saffron to Breakage');
  same(e.players[seat].board.breakage, [1, 1, 1], 'all three are there');
  same(e.pool, [1, 0, 0, 0, 0], 'the lone Clay went to the Pool');

  // Breakage overflow beyond seven goes to the Scrap.
  e = newGame(2, { rngSeed: 3 });
  setMarket(e, { kilns: [[2, 2, 2, 2], [4]] });
  seat = e.turn;
  e.players[seat].board.breakage = [0, 0, 0, 0, 0, 0];
  const before = e.scrap[2];
  ok(e.take(cur(e), { source: 0, colour: 2, dest: 'break' }).ok, 'four Jade into a near-full Breakage');
  eq(e.players[seat].board.breakage.length, 7, 'Breakage holds seven at most');
  eq(e.scrap[2] - before, 3, 'the other three go to the Scrap');

  // Lamp onto a full Breakage: no extra penalty, but still leads next round.
  e = newGame(2, { rngSeed: 3 });
  setMarket(e, { kilns: [[0]], pool: [0, 2, 0, 0, 0] });
  seat = e.turn;
  e.players[seat].board.breakage = [0, 0, 0, 0, 0, 0, 0];
  const scrapBefore = e.scrap.slice();
  ok(e.take(cur(e), { source: 'pool', colour: 1, dest: 1 }).ok, 'take from the Pool with Breakage full');
  eq(e.players[seat].board.breakage.length, 7, 'the Lamp is not placed');
  ok(!e.players[seat].board.breakage.includes(LAMP), 'it is simply not there');
  same(e.scrap, scrapBefore, 'and it is not scrapped as a tile either');
  eq(e.nextStarter, seat, 'yet that player still leads the next round');

  // The Lamp takes the leftmost free slot, ahead of the colour that follows.
  e = newGame(2, { rngSeed: 3 });
  setMarket(e, { kilns: [[0]], pool: [0, 3, 0, 0, 0] });
  seat = e.turn;
  ok(e.take(cur(e), { source: 'pool', colour: 1, dest: 0 }).ok, 'three Saffron to Rack 1');
  same(e.players[seat].board.breakage, [LAMP, 1, 1], 'Lamp first, then the two overflow tiles');
}

section('draft: refusals change nothing');
{
  const e = newGame(2, { rngSeed: 11 });
  setMarket(e, { kilns: [[0, 0, 1, 2], [], [1, 1, 1, 1]], pool: [0, 0, 0, 3, 0], poolLamp: true });
  const me = cur(e);
  const other = e.players[(e.turn + 1) % 2].id;
  const seat = e.turn;
  e.players[seat].board.racks[2] = { c: 1, n: 1 };           // Rack 3 holds Saffron
  e.players[seat].board.racks[3] = { c: 3, n: 4 };           // Rack 4 is full
  e.players[seat].board.mosaic[idx(4, 0)] = colourAt(4, 0);  // row 5 already has colourAt(4,0)
  const inRow = colourAt(4, 0);
  const refuse = (who, move, want, label) => {
    const before = snap(e);
    const res = e.take(who, move);
    ok(!res.ok, `${label} is refused`);
    if (want) ok(res.error && want.test(res.error), `${label}: "${res.error}"`);
    eq(snap(e), before, `${label} leaves the state byte-identical`);
  };
  refuse(other, { source: 0, colour: 0, dest: 0 }, /not your turn/, 'wrong turn');
  refuse('nobody', { source: 0, colour: 0, dest: 0 }, /not in this game/, 'unknown actor');
  refuse(me, { source: 1, colour: 0, dest: 0 }, /no Clay/, 'an empty kiln');
  refuse(me, { source: 0, colour: 3, dest: 0 }, /no Ink/, 'a colour the kiln lacks');
  refuse(me, { source: 'pool', colour: 0, dest: 0 }, /no Clay in the Pool/, 'a colour the Pool lacks');
  refuse(me, { source: 0, colour: 0, dest: 2 }, /Rack 3 holds Saffron/, 'a rack holding another colour');
  refuse(me, { source: 'pool', colour: 3, dest: 3 }, /Rack 4 is full/, 'a full rack');
  refuse(me, { source: 2, colour: inRow, dest: 4 }, new RegExp(`${COLOUR_NAMES[inRow]} is already in mosaic row 5`), 'a colour already in the mosaic row');
  refuse(me, { source: 9, colour: 0, dest: 0 }, /not a kiln/, 'a kiln that does not exist');
  refuse(me, { source: 0, colour: 7, dest: 0 }, /not a colour/, 'a colour that does not exist');
  refuse(me, { source: 0, colour: 0, dest: 5 }, /not a rack/, 'a rack that does not exist');
  refuse(me, { source: 0, colour: 0, dest: 'floor' }, /not a rack/, 'a destination that is not a rack');
  refuse(me, { source: -1, colour: 0, dest: 0 }, /not a kiln/, 'a negative source');
  refuse(me, { source: 0, colour: 1.5, dest: 0 }, /not a colour/, 'a fractional colour');
  refuse(me, null, /not a kiln/, 'no move at all');
  ok(e.take(me, { source: 'pool', colour: 3, dest: 'break' }).ok, 'Breakage stays legal when every rack is refused');
  eq(rackRefusal(e.players[seat].board, 'break', 0), null, 'rackRefusal never refuses Breakage');

  const lobby = new GameEngine({ rng: mulberry32(1) });
  lobby.addPlayer('Ana'); lobby.addPlayer('Bo');
  const before = snap(lobby);
  ok(!lobby.take('P1', { source: 0, colour: 0, dest: 0 }).ok, 'no taking in the lobby');
  eq(snap(lobby), before, 'and that changes nothing');
}

section('draft: the round ends exactly when the market is empty');
{
  const e = newGame(2, { rngSeed: 5 });
  setMarket(e, { kilns: [[0, 1]], pool: [0, 0, 0, 0, 0] });
  ok(e.take(cur(e), { source: 0, colour: 0, dest: 1 }).ok, 'take Clay; Saffron goes to the Pool');
  eq(e.phase, PHASES.DRAFT, 'the Pool still holds a tile, so the draft goes on');
  eq(e.round, 1, 'in round one');
  ok(e.take(cur(e), { source: 'pool', colour: 1, dest: 'break' }).ok, 'take the last tile');
  eq(e.round, 2, 'now the round rolls over');
  eq(e.lastRound.round, 1, 'and round one is on record');
  ok(marketEmpty({ kilns: [[], []], pool: [0, 0, 0, 0, 0] }), 'marketEmpty sees an empty market');
  ok(!marketEmpty({ kilns: [[], [1]], pool: [0, 0, 0, 0, 0] }), 'and a kiln tile');
  ok(!marketEmpty({ kilns: [[]], pool: [0, 0, 1, 0, 0] }), 'and a Pool tile');
}

// --- Round end ---------------------------------------------------------------

// Puts a game into the moment after the last draft move: boards as given,
// market empty, Scrap clean. Racks are [colour, count] per rack or null.
function endOfDraft({ racks = {}, breakage = [], score = 0, mosaic = null, seat = 0, nextStarter = null, starter = 1, rngSeed = 2, n = 2, cfg = {} } = {}) {
  const e = newGame(n, { rngSeed, ...cfg });
  setMarket(e, { kilns: [], poolLamp: false });
  e.poolLamp = nextStarter === null;
  e.nextStarter = nextStarter;
  e.starter = starter;
  e.scrap = [0, 0, 0, 0, 0];
  const b = e.players[seat].board;
  b.score = score;
  b.breakage = breakage.slice();
  for (const [r, [c, cnt]] of Object.entries(racks)) b.racks[r] = { c, n: cnt };
  if (mosaic) b.mosaic = mosaic.slice();
  return e;
}

section('round end (patterned mosaic)');
{
  // The concrete case from the plan: score 5; Rack 1 holds 1 Clay; Rack 2 holds
  // 2 Bone; Rack 3 holds 2 of 3 Jade; Breakage is Lamp, Saffron, Saffron.
  const e = endOfDraft({
    score: 5, racks: { 0: [0, 1], 1: [4, 2], 2: [2, 2] }, breakage: [LAMP, 1, 1], nextStarter: 0, starter: 1,
  });
  e.roundStartScores = [0, 0];
  const bag = e.bag.length;
  e._endDraft();
  const b = e.players[0].board;
  eq(b.mosaic[idx(0, 0)], 0, 'Clay is set at row 1, column 1');
  eq(b.mosaic[idx(1, 0)], 4, 'Bone is set at row 2, column 1');
  eq(b.score, 4, 'score is 5 + 1 + 2 - 4 = 4');
  same(b.racks[2], { c: 2, n: 2 }, 'the unfinished Rack 3 is kept');
  same(b.racks[0], { c: -1, n: 0 }, 'a set rack is cleared');
  same(b.breakage, [], 'Breakage is cleared');
  same(e.scrap, [0, 2, 0, 0, 1], 'the Scrap gains two Saffron and one Bone');
  eq(e.starter, 0, 'the Lamp holder leads the next round');
  eq(e.turn, 0, 'and it is their turn');
  eq(e.round, 2, 'round two begins');
  eq(e.phase, PHASES.DRAFT, 'back in the draft');
  eq(e.poolLamp, true, 'the Lamp is back in the Pool');
  eq(e.nextStarter, null, 'with nobody holding it');
  eq(e.bag.length, bag - 20, 'twenty fresh tiles were fired');
  const lr = e.lastRound.rows[0];
  eq(lr.placements.length, 2, 'lastRound records two placements');
  same(lr.placements[0], { row: 0, col: 0, colour: 0, h: 1, v: 1, points: 1 }, 'the Clay placement');
  same(lr.placements[1], { row: 1, col: 0, colour: 4, h: 1, v: 2, points: 2 }, 'the Bone placement scored vertically');
  same([lr.penalty, lr.breakageCount, lr.before, lr.after], [4, 3, 0, 4], 'penalty 4 for three pieces, 0 to 4');
  eq(e.lastRound.rows[1].penalty, 0, 'the other player paid nothing');
  eq(e.lastAction.type, 'round', 'the round is the last action');
  ok(/Round 1 scored: Ana 4, Bo 0\./.test(e.log.find((l) => /scored/.test(l.text)).text), 'and it is logged');

  // Nobody took from the Pool: the Lamp never moved, the same starter leads.
  const f = endOfDraft({ racks: { 0: [0, 1] }, nextStarter: null, starter: 1 });
  f._endDraft();
  eq(f.starter, 1, 'with no Pool take the same starter leads again');
  eq(f.turn, 1, 'and it is their turn');
  eq(f.poolLamp, true, 'the Lamp is still in the Pool');

  // Points are scored in rack order, so a lower row sees the one above it.
  const g = endOfDraft({ racks: { 0: [0, 1], 1: [4, 2], 2: [3, 3] } });
  g._endDraft();
  const gb = g.players[0].board;
  eq(gb.score, 1 + 2 + 3, 'three racks in a column chain: 1 + 2 + 3');

  // Breakage cannot push the score below zero.
  const h = endOfDraft({ score: 1, breakage: [0, 0, 0, 0] });
  h._endDraft();
  eq(h.players[0].board.score, 0, 'a score of 1 with four broken tiles clamps to 0');
  same(h.scrap, [4, 0, 0, 0, 0], 'the broken tiles went to the Scrap');

  // The Lamp counts as a slot in the penalty but is not a tile in the Scrap.
  const k = endOfDraft({ score: 10, breakage: [LAMP] });
  const tilesBefore = tileTotal(k);
  k._endDraft();
  eq(k.players[0].board.score, 9, 'the Lamp alone costs one point');
  eq(tileTotal(k), tilesBefore, 'and is not counted as a tile');

  // A full rack of an impossible colour cannot arise; but an incomplete one stays.
  const m = endOfDraft({ racks: { 3: [1, 3] } });
  m._endDraft();
  same(m.players[0].board.racks[3], { c: 1, n: 3 }, 'an unfinished Rack 4 is untouched');
}

section('firing the kilns');
{
  // Bag of 10, Scrap empty, two players: kilns hold 4, 4, 2, 0, 0.
  let e = newGame(2, { rngSeed: 4 });
  e.bag = [0, 1, 2, 3, 4, 0, 1, 2, 3, 4];
  e.scrap = [0, 0, 0, 0, 0];
  e.pool = [0, 0, 0, 0, 0];
  eq(e.fireKilns(), true, 'a partial fire is not the end');
  same(e.kilns.map((k) => k.length), [4, 4, 2, 0, 0], 'kilns hold 4, 4, 2, 0, 0');
  eq(e.bag.length, 0, 'the Bag is empty');
  eq(e.phase, PHASES.DRAFT, 'and the game goes on');
  ok(e.kilns.every((k) => k.every((t, i) => i === 0 || k[i - 1] <= t)), 'short kilns are sorted too');
  ok(e.legalTakes().length > 0, 'with a move available');

  // Bag of 6, Scrap of 30: 20 reach the kilns, the Bag ends at 16.
  e = newGame(2, { rngSeed: 4 });
  e.bag = [0, 1, 2, 3, 4, 0];
  e.scrap = [6, 6, 6, 6, 6];
  e.pool = [0, 0, 0, 0, 0];
  const before = [0, 0, 0, 0, 0];
  for (const t of e.bag) before[t]++;
  for (let k = 0; k < 5; k++) before[k] += e.scrap[k];
  eq(e.fireKilns(), true, 'refilling from the Scrap works');
  eq(e.kilns.reduce((a, k) => a + k.length, 0), 20, 'twenty tiles reach the kilns');
  eq(e.bag.length, 16, 'the Bag ends with sixteen');
  same(e.scrap, [0, 0, 0, 0, 0], 'the Scrap is emptied');
  const after = [0, 0, 0, 0, 0];
  for (const k of e.kilns) for (const t of k) after[t]++;
  for (const t of e.bag) after[t]++;
  same(after, before, 'every colour is conserved');

  // Bag 0, Scrap 0: the game ends by supply, with normal final scoring.
  e = newGame(2, { rngSeed: 4 });
  e.bag = [];
  e.scrap = [0, 0, 0, 0, 0];
  e.pool = [0, 0, 0, 0, 0];
  e.players[0].board.score = 7;
  eq(e.fireKilns(), false, 'nothing to deal ends the game');
  eq(e.phase, PHASES.GAME_OVER, 'game over');
  eq(e.final.reason, 'supply', 'for the supply');
  eq(e.final.standings.find((s) => s.id === 'P1').total, 7, 'with normal final scoring');
  eq(e.gamesPlayed, 1, 'and it counts as a game');

  // The same, arrived at through a round change.
  e = endOfDraft({});
  e.bag = [];
  e._endDraft();
  eq(e.phase, PHASES.GAME_OVER, 'a round change that cannot fire ends the game');
  eq(e.final.reason, 'supply', 'by supply');
}

// --- Game end --------------------------------------------------------------

function mosaicRows(...rows) {
  const m = emptyMosaic();
  for (const r of rows) for (let c = 0; c < 5; c++) m[idx(r, c)] = colourAt(r, c);
  return m;
}

section('game end and the tiebreak');
{
  // The game ends only after the setting phase of a round in which a row
  // was completed, and not before.
  const almost = mosaicRows(0);
  almost[idx(0, 4)] = EMPTY;
  let e = endOfDraft({ mosaic: almost, racks: { 1: [4, 2] } });
  e._endDraft();
  eq(e.phase, PHASES.DRAFT, 'four of five in a row does not end the game');
  e = endOfDraft({ mosaic: almost, racks: { 0: [colourAt(0, 4), 1] } });
  eq(e.phase, PHASES.DRAFT, 'still drafting before the setting phase');
  e._endDraft();
  eq(e.phase, PHASES.GAME_OVER, 'completing a row ends the game after that round is set');
  eq(e.final.reason, 'row', 'by a row');
  ok(e.lastRound !== null, 'and the final round is on record');
  eq(e.gamesPlayed, 1, 'one game played');

  // Bonuses are added: Ana has one row (+2).
  const a = e.final.standings.find((s) => s.id === 'P1');
  same([a.rows, a.cols, a.sets, a.bonus, a.total], [1, 0, 0, 2, a.base + 2], 'one full row is worth +2');
  eq(e.players[0].board.score, a.total, 'the board shows the total');

  // A at 50 with two rows beats B at 50 with one row.
  const tie = (aRows, bRows, aBase, bBase) => {
    const g = endOfDraft({ mosaic: mosaicRows(...aRows), score: aBase, racks: {} });
    g.players[1].board.mosaic = mosaicRows(...bRows);
    g.players[1].board.score = bBase;
    g._endDraft();
    return g;
  };
  let g = tie([0, 1], [2], 48, 50);
  eq(g.phase, PHASES.GAME_OVER, 'rows were already complete');
  same(g.final.winners, ['P1'], 'equal totals: more rows wins');
  eq(g.final.tiebreak, true, 'and the tiebreak is flagged');
  eq(g.final.shared, false, 'it is not shared');
  same(g.final.standings.map((s) => s.rank), [1, 2], 'ranks 1 and 2');
  eq(g.playerById('P1').wins, 1, 'the winner has a win');
  eq(g.playerById('P2').wins, 0, 'the other does not');

  // Equal totals and equal rows: a shared victory.
  g = tie([0], [3], 40, 40);
  same(g.final.winners, ['P1', 'P2'], 'equal on both: both win');
  eq(g.final.shared, true, 'shared victory');
  same(g.final.standings.map((s) => s.rank), [1, 1], 'both rank first');
  eq(g.playerById('P1').wins + g.playerById('P2').wins, 2, 'both wins++');
  eq(g.final.tiebreak, false, 'no tiebreak was needed');

  // Higher total beats more rows.
  g = tie([0, 1], [3], 10, 40);
  same(g.final.winners, ['P2'], 'a higher total beats more rows');

  // End game early: no winner.
  e = newGame(2, { rngSeed: 9 });
  ok(e.endGame().ok, 'the owner can end a running game');
  eq(e.phase, PHASES.GAME_OVER, 'game over');
  eq(e.endedEarly, true, 'ended early');
  same(e.final.winners, [], 'with no winner');
  eq(e.final.reason, 'ended', 'and the reason says so');
  eq(e.playerById('P1').wins + e.playerById('P2').wins, 0, 'no wins are recorded');
  ok(!e.endGame().ok, 'there is nothing to end afterwards');

  // Play again resets boards and keeps seats.
  const ids = e.players.map((p) => p.id);
  e.players[0].board.score = 33;
  ok(e.playAgain().ok, 'play again works from game over');
  same(e.players.map((p) => p.id), ids, 'the same seats');
  ok(e.players.every((p) => p.board.score === 0 && p.board.breakage.length === 0), 'boards are fresh');
  eq(e.round, 1, 'round one again');
  eq(e.phase, PHASES.DRAFT, 'drafting');
  eq(e.endedEarly, false, 'no longer ended early');
  eq(e.final, null, 'the old result is gone');
  eq(tileTotal(e), TOTAL_TILES, 'a hundred tiles again');
  ok(!e.playAgain().ok, 'and play again is refused mid-game');
  ok(e.starter >= 0 && e.starter < 2, 'the starter is a valid seat');

  // The full-set bonus: five Clay along the diagonal.
  const diag = emptyMosaic();
  for (let i = 0; i < 5; i++) diag[idx(i, i)] = 0;
  const bb = endBonus(diag);
  eq(bb.sets, 1, 'five Clay on the diagonal is a full set');
}

// --- Free mosaic -------------------------------------------------------------

section('free mosaic: setting by choice');
{
  const free = { mosaic: 'free' };

  // A rack that could go several places waits for a choice.
  let e = endOfDraft({ racks: { 0: [0, 1] }, cfg: free });
  e._endDraft();
  eq(e.phase, PHASES.SETTING, 'the setting phase is entered');
  same(e.currentActors(), ['P1'], 'P1 is the only pending player');
  eq(e.players[0].board.pending, 0, 'with row 1 pending');
  same(e.players[0].board.racks[0], { c: 0, n: 1 }, 'the rack is kept until it is set');
  ok(e.publicState().currentActors.includes('P1'), 'publicState names the pending setter');

  // Refusals, each leaving the state alone.
  const refuse = (who, move, want, label) => {
    const before = snap(e);
    const res = e.setTile(who, move);
    ok(!res.ok, `${label} is refused`);
    if (want) ok(want.test(res.error), `${label}: "${res.error}"`);
    eq(snap(e), before, `${label} changes nothing`);
  };
  refuse('P2', { row: 0, col: 1 }, /nothing to set/, 'a player with nothing pending');
  refuse('P1', { row: 1, col: 1 }, /not the rack/, 'a row that is not pending');
  refuse('P1', { row: 0, col: 9 }, /cannot go/, 'a column off the mosaic');
  refuse('P1', { row: 0, col: 1.5 }, /cannot go/, 'a fractional column');
  refuse('nobody', { row: 0, col: 1 }, /not in this game/, 'an unknown actor');
  const res = e.setTile('P1', { row: 0, col: 3 });
  ok(res.ok, 'setting the Clay in column 4');
  eq(e.players[0].board.mosaic[idx(0, 3)], 0, 'the tile is there');
  eq(e.round, 2, 'with everyone done the round finishes');
  eq(e.lastRound.rows[0].placements[0].col, 3, 'and the choice is recorded');
  refuse('P1', { row: 0, col: 3 }, /Nothing to set/, 'setting outside the setting phase');

  // A single legal column is placed automatically.
  const m = emptyMosaic();
  m[idx(1, 0)] = 0; m[idx(2, 1)] = 0; m[idx(3, 2)] = 0; m[idx(4, 3)] = 0;
  e = endOfDraft({ racks: { 0: [0, 1] }, mosaic: m, cfg: free });
  same(freeColumns(m, 0, 0), [4], 'only column 5 is free for Clay in row 1');
  e._endDraft();
  eq(e.players[0].board.mosaic[idx(0, 4)], 0, 'it went there by itself');
  eq(e.round, 2, 'and the round finished');

  // No legal column: all r+1 tiles break.
  const blocked = emptyMosaic();
  blocked[idx(2, 0)] = 0; blocked[idx(2, 1)] = 1; blocked[idx(2, 2)] = 3; blocked[idx(2, 3)] = 4;
  blocked[idx(0, 4)] = 2;                                     // Jade already stands in column 5
  e = endOfDraft({ racks: { 2: [2, 3] }, mosaic: blocked, score: 10, cfg: free });
  same(freeColumns(blocked, 2, 2), [], 'no free column for Jade in row 3');
  e._endDraft();
  eq(e.round, 2, 'nothing to choose, so the round finishes');
  same(e.lastRound.rows[0].placements[0], { row: 2, broke: true, count: 3 }, 'the rack is recorded as broken');
  eq(e.lastRound.rows[0].penalty, 4, 'three broken tiles cost 4');
  eq(e.players[0].board.score, 6, 'score 10 - 4');
  eq(e.scrap[2], 3, 'the three Jade went to the Scrap');

  // The draft rule is unchanged: a colour already in the row cannot be drafted into that rack.
  e = newGame(2, { rngSeed: 3, mosaic: 'free' });
  e.players[e.turn].board.mosaic[idx(1, 4)] = 3;
  setMarket(e, { kilns: [[3, 3], [0]] });
  ok(!e.take(cur(e), { source: 0, colour: 3, dest: 1 }).ok, 'Ink may not go into Rack 2 when row 2 holds Ink');
  ok(e.take(cur(e), { source: 0, colour: 3, dest: 2 }).ok, 'but another rack is fine');

  // Patterned mode refuses setTile outright.
  e = endOfDraft({ racks: { 0: [0, 1] } });
  ok(!e.setTile('P1', { row: 0, col: 0 }).ok, 'patterned mode has no choosing');

  // Players resolve independently; the round finishes when all are done.
  e = endOfDraft({ racks: { 0: [0, 1] }, cfg: free });
  e.players[1].board.racks[1] = { c: 4, n: 2 };
  e._endDraft();
  same(e.currentActors(), ['P1', 'P2'], 'both players have a choice to make');
  ok(e.setTile('P2', { row: 1, col: 2 }).ok, 'P2 sets first');
  eq(e.phase, PHASES.SETTING, 'the round waits for P1');
  same(e.currentActors(), ['P1'], 'only P1 is left');
  ok(e.setTile('P1', { row: 0, col: 0 }).ok, 'P1 sets');
  eq(e.round, 2, 'then the round finishes');
  eq(e.players[1].board.mosaic[idx(1, 2)], 4, "P2's choice stuck");

  // Two racks in one row-chain: the second waits until the first is chosen.
  e = endOfDraft({ racks: { 0: [0, 1], 1: [4, 2] }, cfg: free });
  e._endDraft();
  eq(e.players[0].board.pending, 0, 'row 1 comes first');
  ok(e.setTile('P1', { row: 0, col: 2 }).ok, 'set row 1');
  eq(e.players[0].board.pending, 1, 'then row 2 becomes pending');
  eq(e.phase, PHASES.SETTING, 'still setting');
  same(freeColumns(e.players[0].board.mosaic, 1, 4), [0, 1, 2, 3, 4], 'Bone may go in any column');
  ok(e.setTile('P1', { row: 1, col: 2 }).ok, 'chain a vertical pair');
  eq(e.players[0].board.score, 1 + 2, 'scoring sees the tile above');
}

// --- Lobby and seats -----------------------------------------------------------

section('lobby and seats');
{
  const e = new GameEngine({ rng: mulberry32(1) });
  eq(e.startGame().ok, false, 'an empty lobby cannot start');
  const a = e.addPlayer('Ana', { clientId: 'client-a-11111111' });
  eq(a.id, 'P1', 'ids are issued by the engine');
  eq(e.ownerId, 'P1', 'the first human owns the room');
  ok(!e.startGame().ok, 'one player cannot start');
  ok(/at least one more/.test(e.startGame().error), 'with a reason');
  const b = e.addPlayer('Bo', { clientId: 'client-b-22222222' });
  const c = e.addPlayer('Cy', { clientId: 'client-c-33333333' });
  const d = e.addPlayer('Dee', { clientId: 'client-d-44444444' });
  same([b.id, c.id, d.id], ['P2', 'P3', 'P4'], 'four seats fill');
  const fifth = e.addPlayer('Eli', { clientId: 'client-e-55555555' });
  ok(!fifth.ok, 'a fifth player is refused');
  eq(fifth.reason, 'full', "with the reason 'full'");
  ok(!e.addBot('easy').ok, 'and so is a fifth bot');
  eq(e.players.length, 4, 'still four');

  // Lobby removal frees the seat; ids are never reused.
  ok(e.removePlayer('P3').ok, 'a lobby disconnect removes the seat');
  eq(e.players.length, 3, 'three left');
  const again = e.addPlayer('Fay', { clientId: 'client-f-66666666' });
  eq(again.id, 'P5', 'the next id is new, not the freed one');
  ok(!e.kickPlayer('P1').ok, 'the owner cannot be kicked');
  ok(e.kickPlayer('P5').ok, 'anyone else can be');
  ok(e.kickPlayer('P2').ok && e.kickPlayer('P4').ok, 'all of them');
  eq(e.players.length, 1, 'down to the owner');

  // Bots: unique names, level coercion, seat movement.
  const f = new GameEngine({ rng: mulberry32(1) });
  f.addPlayer('Mica'); // collides with the first bot name
  const bot1 = f.addBot('easy');
  const bot2 = f.addBot('hard');
  const bot3 = f.addBot('nonsense');
  eq(new Set(f.players.map((p) => p.name)).size, 4, 'every name is unique');
  eq(f.playerById(bot1.id).botLevel, 'easy', 'a level is kept');
  eq(f.playerById(bot3.id).botLevel, 'medium', 'an unknown level becomes medium');
  ok(f.setBotLevel(bot2.id, 'bogus').ok, 'setBotLevel accepts anything');
  eq(f.playerById(bot2.id).botLevel, 'medium', 'and coerces it');
  ok(f.setBotLevel(bot2.id, 'hard').ok, 'a real level sticks');
  eq(f.playerById(bot2.id).botLevel, 'hard', 'hard');
  ok(!f.setBotLevel('P1', 'easy').ok, 'humans have no level');
  eq(f.ownerId, 'P1', 'bots never own the room');
  const order = () => f.players.map((p) => p.id).join(',');
  const o0 = order();
  ok(f.moveSeat('P1', 1).ok, 'a seat moves down');
  eq(f.players[1].id, 'P1', 'P1 is second');
  ok(f.moveSeat('P1', -1).ok, 'and back up');
  ok(!f.moveSeat(f.players[0].id, -1).ok, 'the top seat cannot move up');
  ok(!f.moveSeat(f.players[3].id, 1).ok, 'the bottom seat cannot move down');
  eq(order(), o0, 'the order is as it was');
  const g = new GameEngine({ rng: mulberry32(5) });
  for (let i = 0; i < 4; i++) g.addPlayer('Pl' + i);
  const before = g.players.map((p) => p.id).sort().join(',');
  ok(g.shuffleSeats().ok, 'shuffleSeats works');
  eq(g.players.map((p) => p.id).sort().join(','), before, 'and keeps the same people');
  ok(g.startGame().ok, 'four can start');
  ok(!g.moveSeat('P1', 1).ok, 'seats are locked once play starts');
  ok(!g.shuffleSeats().ok, 'shuffling too');
  ok(!g.setConfig({ mosaic: 'free' }).ok, 'and settings');
  ok(!g.addBot('easy').ok, 'and adding bots');

  // Two to four start; three and four fire 7 and 9 kilns.
  for (const n of [2, 3, 4]) {
    const h = new GameEngine({ rng: mulberry32(n) });
    for (let i = 0; i < n; i++) h.addPlayer('P' + i);
    ok(h.startGame().ok, `${n} players start`);
    eq(h.kilns.length, KILNS_FOR[n], `${n} players: ${KILNS_FOR[n]} kilns`);
  }
}

section('reconnecting, absent players and stand-ins');
{
  const e = new GameEngine({ rng: mulberry32(8) });
  e.addPlayer('Ana', { clientId: 'client-a-11111111' });
  e.addPlayer('Bo', { clientId: 'client-b-22222222' });
  e.addBot('medium');
  ok(e.startGame().ok, 'a three-seat game starts');

  // An unknown clientId mid-game cannot join.
  const stranger = e.addPlayer('Zed', { clientId: 'client-z-99999999' });
  ok(!stranger.ok, 'a stranger mid-game is refused');
  eq(stranger.reason, 'in-progress', "with the reason 'in-progress'");
  eq(e.players.length, 3, 'and gets no seat');

  // Dropping marks absent; a known clientId reclaims the same id.
  ok(e.removePlayer('P2').ok, 'a mid-game disconnect');
  eq(e.players.length, 3, 'does not free the seat');
  eq(e.playerById('P2').connected, false, 'it marks them away');
  ok(e.removePlayer('P3').ok, 'a bot "disconnecting" is harmless');
  eq(e.playerById('P3').connected, true, 'a bot never goes away');
  const back = e.addPlayer('Bo again', { clientId: 'client-b-22222222' });
  ok(back.ok && back.reclaimed, 'a known clientId reclaims');
  eq(back.id, 'P2', 'the same player id');
  eq(e.playerById('P2').connected, true, 'present again');
  eq(e.playerById('P2').name, 'Bo again', 'and the name is updated');

  // standIn: only absent humans.
  ok(!e.standIn('P2').ok, 'a present human cannot be stood in for');
  ok(!e.standIn('P3').ok, 'nor a bot');
  ok(!e.standIn('nobody').ok, 'nor a stranger');
  e.removePlayer('P2');
  ok(!e.startGame().ok, 'startGame is refused while playing');
  ok(e.standIn('P2').ok, 'an absent human gets a stand-in');
  const p2 = e.playerById('P2');
  same([p2.isBot, p2.standIn, p2.botLevel], [true, true, 'medium'], 'a medium bot now plays the seat');
  ok(!e.publicState().players[1].clientId, 'and the clientId stays host-side');
  const home = e.addPlayer('Bo', { clientId: 'client-b-22222222' });
  ok(home.ok && home.reclaimed, 'coming back reclaims it');
  same([p2.isBot, p2.standIn, p2.botLevel, p2.connected], [false, false, null, true], 'and clears the stand-in');

  // Absent players block a new game; backToLobby releases their seats.
  e.endGame();
  e.removePlayer('P2');
  ok(!e.playAgain().ok, 'play again waits for an absent player');
  ok(/Waiting for Bo/.test(e.playAgain().error), 'and says who');
  ok(e.backToLobby().ok, 'back to the lobby');
  eq(e.phase, PHASES.LOBBY, 'in the lobby');
  ok(!e.playerById('P2'), 'the absent player was dropped');
  eq(e.players.length, 2, 'the others stay');
  eq(e.ownerId, 'P1', 'the owner is unchanged');
  eq(e.kilns.length, 0, 'and the table is clear');

  // The owner leaving hands the controls on in the lobby.
  const f = new GameEngine({ rng: mulberry32(1) });
  f.addPlayer('Ana'); f.addPlayer('Bo'); f.addBot('easy');
  f.removePlayer('P1');
  eq(f.ownerId, 'P2', 'the next human owns the room');
}

// --- Serialization -----------------------------------------------------------

section('serialize and restore');
{
  const e = newGame(3, { rngSeed: 12 });
  const roundTrip = new GameEngine().restore(rt(e));
  eq(JSON.stringify(roundTrip.serialize()), snap(e), 'serialize -> restore -> serialize is the identity');
  eq(e.serialize().v, STATE_VERSION, 'snapshots carry a version');
  ok(roundTrip.take(cur(roundTrip), roundTrip.legalTakes()[0]).ok, 'a restored engine still plays');

  // publicState: no clientId, no bag order.
  const pub = e.publicState();
  const wire = JSON.stringify(pub);
  ok(!wire.includes('client-0-aaaaaaaa'), 'no clientId leaks into publicState');
  ok(!('bag' in pub), 'nor the Bag order');
  eq(pub.bagCounts.reduce((a, b) => a + b, 0), e.bag.length, 'bagCounts add up to the Bag');
  eq(pub.kilnCount, 7, 'kilnCount');
  same(pub.currentActors, [cur(e)], 'currentActors in the draft');
  eq(pub.protocol, PROTOCOL_VERSION, 'the protocol version rides along');
  ok(validPublicState(pub) !== null, 'and it validates');
  ok(wire.length < 12000, `a three-player state is compact (${wire.length} bytes)`);

  // restore() trusts only the fields it knows.
  const hostile = rt(e);
  hostile.players[0].board.mosaic[0] = hostile.bag.pop();   // a tile on the mosaic, taken from the Bag
  eq(new GameEngine().restore(hostile).phase, PHASES.DRAFT, 'the doctored snapshot is otherwise fine');
  hostile.players[0].board.mosaic = hostile.players[0].board.mosaic.slice(0, 24);
  let r = new GameEngine().restore(hostile);
  ok(r.players[0].board.mosaic.length === 25, 'the mosaic is rebuilt at its exact length');
  eq(r.phase, PHASES.LOBBY, 'and a game that no longer adds up drops to the lobby');
  eq(r.players.length, 3, 'with the players kept');

  r = new GameEngine().restore(JSON.parse('{"__proto__":{"polluted":1},"phase":"draft","players":[],"constructor":{"x":1}}'));
  eq(({}).polluted, undefined, 'a __proto__ key pollutes nothing');
  eq(r.phase, PHASES.LOBBY, 'and an empty game is a lobby');
  ok(typeof r.take === 'function', 'methods survive');
  for (const junk of [null, 42, 'draft', [], { phase: 'dance' }, { phase: 'draft' }, { players: 'x' }]) {
    const j = new GameEngine().restore(junk);
    eq(j.phase, PHASES.LOBBY, `junk snapshot ${JSON.stringify(junk)} gives a lobby`);
  }
  const wrongKilns = rt(e);
  wrongKilns.kilns.pop();
  eq(new GameEngine().restore(wrongKilns).phase, PHASES.LOBBY, 'the wrong number of kilns drops to the lobby');
  const lost = rt(e);
  lost.bag.pop();
  eq(new GameEngine().restore(lost).phase, PHASES.LOBBY, 'a lost tile (conservation) drops to the lobby');
  const extra = rt(e);
  extra.bag.push(0);
  eq(new GameEngine().restore(extra).phase, PHASES.LOBBY, 'an extra tile does too');
  const badPhase = rt(e);
  badPhase.phase = 'banana';
  eq(new GameEngine().restore(badPhase).phase, PHASES.LOBBY, 'an unknown phase is a lobby');
  const badTurn = rt(e);
  badTurn.turn = 17;
  eq(new GameEngine().restore(badTurn).phase, PHASES.LOBBY, 'an out-of-range turn is a lobby');
  const owner = rt(e);
  owner.ownerId = 'ghost';
  eq(new GameEngine().restore(owner).ownerId, 'P1', 'an unknown owner falls back to the first human');
  const dupes = rt(e);
  dupes.players[1].id = dupes.players[0].id;
  eq(new GameEngine().restore(dupes).players.length, 2, 'a duplicate player id is dropped');
  const names = rt(e);
  names.players[0].name = 'x'.repeat(200);
  eq(new GameEngine().restore(names).players[0].name.length, 16, 'names are capped on the way in');
  const bad = rt(e);
  bad.players[0].board.racks[0] = { c: 9, n: 99 };
  bad.players[0].board.breakage = [9, 9, 9];
  r = new GameEngine().restore(bad);
  same(r.players[0].board.racks[0], { c: -1, n: 0 }, 'a nonsense rack is emptied');
  same(r.players[0].board.breakage, [], 'and nonsense breakage is dropped');

  // A game-over snapshot comes back as game over, with its result.
  const over = newGame(2, { rngSeed: 2 });
  over.endGame();
  const o2 = new GameEngine().restore(rt(over));
  eq(o2.phase, PHASES.GAME_OVER, 'game over survives a round trip');
  eq(JSON.stringify(o2.serialize()), snap(over), 'identically');
  ok(o2.final && o2.final.reason === 'ended', 'with its result');
  const noFinal = rt(over);
  noFinal.final = null;
  eq(new GameEngine().restore(noFinal).phase, PHASES.LOBBY, 'game over without a result is a lobby');

  // The rng is never serialized: a restored engine gets a fresh one.
  ok(!JSON.stringify(rt(e)).includes('rng'), 'no rng in the snapshot');
}

section('validPublicState');
{
  const e = newGame(3, { rngSeed: 21 });
  const good = () => JSON.parse(JSON.stringify(e.publicState()));
  ok(validPublicState(good()) !== null, 'a real state passes');
  const lobby = new GameEngine({ rng: mulberry32(1) });
  lobby.addPlayer('Ana');
  ok(validPublicState(JSON.parse(JSON.stringify(lobby.publicState()))) !== null, 'so does a lobby');
  const mut = (fn, label) => {
    const p = good();
    fn(p);
    eq(validPublicState(p), null, `${label} is rejected`);
  };
  mut((p) => { p.players.push(p.players[0], p.players[1]); }, 'five players');
  mut((p) => { p.players[0].board.mosaic.pop(); }, 'a 24-cell mosaic');
  mut((p) => { p.kilns[0][0] = 7; }, 'tile code 7 in a kiln');
  mut((p) => { p.kilns.pop(); }, 'the wrong kiln count');
  mut((p) => { p.pool[2] = -1; }, 'a negative Pool count');
  mut((p) => { p.players[0].board.racks[0].n = 2; }, 'a rack over capacity');
  mut((p) => { p.players[0].board.racks[1].c = 5; }, 'a rack of colour 5');
  mut((p) => { p.players[0].board.breakage = [0, 0, 0, 0, 0, 0, 0, 0]; }, 'eight breakage pieces');
  mut((p) => { p.players[0].board.breakage = [6]; }, 'breakage code 6');
  mut((p) => { p.players[0].board.score = -3; }, 'a negative score');
  mut((p) => { p.players[0].board.score = 1.5; }, 'a fractional score');
  mut((p) => { p.turn = 3; }, 'a turn beyond the seats');
  mut((p) => { p.turn = -1; }, 'a negative turn');
  mut((p) => { p.log = new Array(21).fill({ text: 'x', seat: null }); }, 'a 21-line log');
  mut((p) => { p.log = ['text']; }, 'a log of strings');
  mut((p) => { p.bagCounts = [1, 2, 3]; }, 'short bag counts');
  mut((p) => { p.scrap = 'lots'; }, 'a non-array Scrap');
  mut((p) => { p.lastRound = { rows: 'x' }; }, 'a malformed lastRound');
  mut((p) => { p.final = { standings: [], winners: 'me' }; }, 'a malformed final');
  mut((p) => { p.players[0].board = null; }, 'a missing board');
  mut((p) => { p.config = 'free'; }, 'a non-object config');
  mut((p) => { p.poolLamp = 'yes'; }, 'a non-boolean poolLamp');
  eq(validPublicState(null), null, 'null');
  eq(validPublicState([]), null, 'an array');
  eq(validPublicState('state'), null, 'a string');
}

// --- Intents and guards ------------------------------------------------------

section('intents dispatcher');
{
  const e = newGame(2, { rngSeed: 31 });
  eq(applyGameIntent(e, 'P1', { type: 'hello' }).handled, false, 'an unknown type is not handled');
  eq(applyGameIntent(e, 'P1', { type: 42 }).handled, false, 'a non-string type is not handled');
  eq(applyGameIntent(e, 'P1', null).handled, false, 'null is not handled');
  eq(applyGameIntent(e, 'P1', {}).handled, false, 'an empty object is not handled');
  eq(applyGameIntent(e, 'P1', { type: '__proto__' }).handled, false, '__proto__ is not a type');
  same([...GAME_INTENTS].sort(), [...PLAYER_INTENTS, ...OWNER_INTENTS].sort(), 'GAME_INTENTS is the union');
  same([...PLAYER_INTENTS], ['take', 'setTile', 'setName'], 'the player intents');

  // Every owner intent is refused for a non-owner, before the engine sees it.
  const before = snap(e);
  for (const type of OWNER_INTENTS) {
    const out = applyGameIntent(e, 'P2', { type, playerId: 'P1', level: 'easy', dir: 1, config: { mosaic: 'free' } });
    ok(out.handled && out.result.ok === false && /host/.test(out.result.error), `${type} is owner-only`);
  }
  eq(snap(e), before, 'and none of them changed anything');
  const out = applyGameIntent(e, null, { type: 'startGame' });
  ok(out.handled && !out.result.ok, 'an actor with no id is not the owner');

  // Take goes through validators and then the engine.
  const me = cur(e);
  const bad = (msg, re, label) => {
    const o = applyGameIntent(e, me, msg);
    ok(o.handled && !o.result.ok && re.test(o.result.error), `${label}: ${o.result.error}`);
  };
  bad({ type: 'take', source: 'floor', colour: 0, dest: 0 }, /not a kiln/, 'a bad source');
  bad({ type: 'take', source: 99, colour: 0, dest: 0 }, /not a kiln/, 'a huge source');
  bad({ type: 'take', source: 0, colour: '1', dest: 0 }, /not a colour/, 'a string colour');
  bad({ type: 'take', source: 0, colour: 0, dest: 9 }, /not a rack/, 'a bad dest');
  bad({ type: 'take', source: 0, colour: 0 }, /not a rack/, 'a missing dest');
  bad({ type: 'setTile', row: 9, col: 0 }, /not a mosaic cell/, 'a bad row');
  bad({ type: 'setName', name: 'x'.repeat(65) }, /too long/, 'a huge name');
  eq(snap(e), before, 'refusals leave the engine alone');

  const mv = e.legalTakes()[0];
  const good = applyGameIntent(e, me, { type: 'take', ...mv });
  ok(good.handled && good.result.ok, 'a legal take is applied');
  ok(applyGameIntent(e, 'P1', { type: 'setName', name: ' Ada  ' }).result.ok, 'setName works for anyone');
  eq(e.playerById('P1').name, 'Ada', 'and cleans the name');

  // Lobby intents through the dispatcher.
  const l = new GameEngine({ rng: mulberry32(3) });
  l.addPlayer('Ana');
  const run = (msg) => applyGameIntent(l, 'P1', msg).result;
  ok(run({ type: 'addBot', level: 'hard' }).ok, 'addBot');
  eq(l.players[1].botLevel, 'hard', 'with its level');
  ok(run({ type: 'addBot', level: 'weird' }).ok, 'addBot with a junk level');
  eq(l.players[2].botLevel, 'medium', 'coerces it');
  ok(run({ type: 'setConfig', config: { mosaic: 'free', previews: false, evil: 1 } }).ok, 'setConfig');
  same(l.config, { mosaic: 'free', previews: false }, 'and keeps only known keys');
  ok(!run({ type: 'setConfig', config: [] }).ok, 'an array config is refused');
  ok(!run({ type: 'setConfig', config: {} }).ok, 'an empty patch is refused');
  ok(run({ type: 'setBotLevel', playerId: 'P2', level: 'easy' }).ok, 'setBotLevel');
  ok(run({ type: 'moveSeat', playerId: 'P2', dir: -1 }).ok, 'moveSeat');
  ok(!run({ type: 'moveSeat', playerId: 'P2', dir: 2 }).ok, 'a bad direction is refused');
  ok(run({ type: 'shuffleSeats' }).ok, 'shuffleSeats');
  ok(!run({ type: 'removePlayer', playerId: 'P1' }).ok, 'the owner cannot remove themselves');
  ok(run({ type: 'removePlayer', playerId: 'P3' }).ok, 'removePlayer');
  ok(!run({ type: 'removePlayer', playerId: 7 }).ok, 'a non-string id is refused');
  ok(run({ type: 'startGame' }).ok, 'startGame');
  ok(!run({ type: 'startGame' }).ok, 'and not twice');
  ok(run({ type: 'endGame' }).ok, 'endGame');
  ok(run({ type: 'playAgain' }).ok, 'playAgain');
  ok(run({ type: 'endGame' }).ok && run({ type: 'backToLobby' }).ok, 'backToLobby');
  eq(l.phase, PHASES.LOBBY, 'back in the lobby');
}

section('inbound message guards');
{
  ok(validEnvelope({ type: 'take' }) !== null, 'a typed object passes');
  eq(validEnvelope({}), null, 'no type fails');
  eq(validEnvelope({ type: '' }), null, 'an empty type fails');
  eq(validEnvelope({ type: 'x'.repeat(MAX_TYPE_LEN + 1) }), null, 'an over-long type fails');
  eq(validEnvelope([{ type: 'take' }]), null, 'an array fails');
  eq(validEnvelope(null), null, 'null fails');
  eq(validEnvelope('take'), null, 'a string fails');
  const arr = []; arr.type = 'take';
  eq(validEnvelope(arr), null, 'an array with a type property fails');

  same([0, 4, 8, 'pool'].map(validSource), [0, 4, 8, 'pool'], 'validSource accepts kilns and the Pool');
  same([-1, 9, 1.5, '1', null, undefined, {}, 'Pool'].map(validSource), Array(8).fill(null), 'and rejects the rest');
  same([0, 4].map(validColour), [0, 4], 'validColour accepts 0..4');
  same([-1, 5, 2.5, '2', null, NaN].map(validColour), Array(6).fill(null), 'and rejects the rest');
  same([0, 4, 'break'].map(validDest), [0, 4, 'break'], 'validDest accepts racks and Breakage');
  same([-1, 5, 'floor', 1.5, null].map(validDest), Array(5).fill(null), 'and rejects the rest');
  same([0, 4].map(validCell), [0, 4], 'validCell accepts 0..4');
  same([-1, 5, 0.5, 'a'].map(validCell), Array(4).fill(null), 'and rejects the rest');
  same(['easy', 'medium', 'hard'].map(validBotLevel), ['easy', 'medium', 'hard'], 'validBotLevel accepts the levels');
  same(['legend', 3, null].map(validBotLevel), Array(3).fill(null), 'and rejects the rest');
  same([-1, 1].map(validDir), [-1, 1], 'validDir accepts -1 and 1');
  same([0, 2, '1'].map(validDir), Array(3).fill(null), 'and rejects the rest');
  eq(validClientId('abcd1234'), 'abcd1234', 'a client id');
  eq(validClientId('short'), null, 'too short');
  eq(validClientId('has space in it'), null, 'bad characters');
  eq(validNameField('x'.repeat(64)) !== null, true, 'a 64-character name passes');
  eq(validNameField('x'.repeat(65)), null, 'a 65-character name does not');
  eq(validNameField(7), null, 'a non-string name does not');
  eq(validPlayerId('P1'), 'P1', 'a player id');
  eq(validPlayerId(''), null, 'an empty one does not');
  eq(validConfigPatch({}), null, 'an empty patch');
  eq(validConfigPatch(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 1]))), null, 'a 17-key patch');
  ok(validConfigPatch({ mosaic: 'free' }) !== null, 'a small patch');

  // The one place a raw frame becomes an object.
  same(decodePeerFrame('{"type":"take","colour":2}'), { type: 'take', colour: 2 }, 'a JSON string decodes');
  eq(decodePeerFrame('{"type":'), null, 'broken JSON is dropped');
  eq(decodePeerFrame('x'.repeat(MAX_FRAME_BYTES + 1)), null, 'an oversized frame is dropped');
  eq(decodePeerFrame(new ArrayBuffer(8)), null, 'binary is rejected');
  eq(decodePeerFrame(new Uint8Array(8)), null, 'so is a typed array');
  eq(decodePeerFrame('[{"type":"take"}]'), null, 'a JSON array is rejected');
  eq(decodePeerFrame('"take"'), null, 'a JSON string is rejected');
  ok(decodePeerFrame({ type: 'take' }) !== null, 'an already-parsed object passes the envelope check');

  // The token bucket: capacity, refill, and a steady human pace.
  const bucket = new TokenBucket({ capacity: 40, refillPerSec: 15, now: 0 });
  let taken = 0;
  for (let i = 0; i < 100; i++) if (bucket.take(0)) taken++;
  eq(taken, 40, 'a burst gets exactly the capacity');
  ok(!bucket.take(0), 'then nothing');
  ok(bucket.take(1000), 'a second later there is room again');
  const steady = new TokenBucket({ now: 0 });
  let refused = 0;
  for (let i = 1; i <= 100; i++) if (!steady.take(i * 200)) refused++;
  eq(refused, 0, 'five messages a second is never refused');
  eq(MAX_CONNECTIONS, 12, 'the host holds twelve connections at most');
}

// --- Random games ------------------------------------------------------------

// A uniformly random legal move, in whichever phase the game is in.
function randomStep(e, rng) {
  if (e.phase === PHASES.DRAFT) {
    const takes = e.legalTakes();
    const mv = takes[randInt(rng, takes.length)];
    return e.take(cur(e), mv);
  }
  if (e.phase === PHASES.SETTING) {
    const id = e.currentActors()[0];
    const b = e.playerById(id).board;
    const cols = freeColumns(b.mosaic, b.pending, b.racks[b.pending].c);
    return e.setTile(id, { row: b.pending, col: cols[randInt(rng, cols.length)] });
  }
  return { ok: false, error: 'not playing' };
}

// Plays one game to its end (or `maxRounds`), checking every invariant after
// every action. `step(e, rng)` is the policy.
function playGame({ n, mode, step = randomStep, rngSeed, maxRounds = 60, roundTrip = true, check = true }) {
  const e = newGame(n, { rngSeed, mosaic: mode });
  const rng = mulberry32(rngSeed * 7 + 1);
  let actions = 0;
  let problem = null;
  while (e.phase !== PHASES.GAME_OVER && e.round <= maxRounds && actions < 20000) {
    const res = step(e, rng);
    actions++;
    if (!res.ok) { problem = `step refused: ${res.error}`; break; }
    if (check) {
      problem = invariantError(e);
      if (!problem && roundTrip) {
        const again = new GameEngine().restore(rt(e)).serialize();
        if (JSON.stringify(again) !== snap(e)) problem = 'serialize/restore is not the identity';
      }
      if (!problem && validPublicState(JSON.parse(JSON.stringify(e.publicState()))) === null) problem = 'publicState fails validation';
      if (problem) break;
    }
  }
  return { e, actions, problem };
}

section('random games: invariants hold after every action');
{
  const games = pick(24, 400);
  const mixes = [];
  for (const n of [2, 3, 4]) for (const mode of ['patterned', 'free']) mixes.push([n, mode]);
  let finished = 0, supply = 0, total = 0, rounds = 0;
  let firstProblem = null;
  for (let g = 0; g < games; g++) {
    const [n, mode] = mixes[g % mixes.length];
    const { e, problem } = playGame({ n, mode, rngSeed: 1000 + g, roundTrip: FULL ? g % 4 === 0 : true });
    total++;
    rounds += e.round;
    if (problem && !firstProblem) firstProblem = `game ${g} (${n}p ${mode}): ${problem}`;
    if (e.phase === PHASES.GAME_OVER) {
      finished++;
      if (e.final.reason === 'supply') supply++;
    }
  }
  eq(firstProblem, null, `${total} random games (2-4 players, both mosaics) broke no invariant`);
  ok(finished > total * 0.8, `most random games reach a result (${finished}/${total}, ${supply} by supply)`);
  ok(rounds / total > 3, `and run for several rounds (average ${(rounds / total).toFixed(1)})`);
}

// --- Bots --------------------------------------------------------------------

// A policy for playGame: each seat plays at its own bot level.
function botPolicy(levels) {
  return (e, rng) => {
    const pub = e.publicState();
    if (e.phase === PHASES.DRAFT) {
      const take = chooseTake(pub, e.turn, levels[e.turn], rng);
      return e.take(cur(e), take);
    }
    const id = e.currentActors()[0];
    const seat = e.seatOf(id);
    const col = chooseColumn(pub, seat, e.players[seat].board.pending, levels[seat], rng);
    return e.setTile(id, { row: e.players[seat].board.pending, col });
  };
}

// An engine whose seats are all bots, for the driver tests.
function botEngine(levels, { rngSeed = 1, ...config } = {}) {
  const e = new GameEngine({ rng: mulberry32(rngSeed) });
  for (const l of levels) e.addBot(l);
  if (Object.keys(config).length) e.setConfig(config);
  const res = e.startGame();
  if (!res.ok) throw new Error(res.error);
  return e;
}

section('bot: legality, purity and invariants across levels and modes');
{
  const games = pick(12, 120);
  const mixes = [];
  for (const n of [2, 3, 4]) for (const mode of ['patterned', 'free']) mixes.push([n, mode]);
  const levelSets = [['easy', 'medium', 'hard', 'easy'], ['hard', 'hard', 'medium', 'medium'], ['medium', 'easy', 'easy', 'hard']];
  let firstProblem = null, finished = 0, total = 0, maxRounds = 0;
  for (let g = 0; g < games; g++) {
    const [n, mode] = mixes[g % mixes.length];
    const levels = levelSets[g % levelSets.length].slice(0, n);
    const { e, problem } = playGame({
      n, mode, rngSeed: 5000 + g, maxRounds: 40, step: botPolicy(levels), roundTrip: g % 6 === 0,
    });
    total++;
    maxRounds = Math.max(maxRounds, e.round);
    if (problem && !firstProblem) firstProblem = `game ${g} (${n}p ${mode} ${levels.join('/')}): ${problem}`;
    if (e.phase === PHASES.GAME_OVER) {
      finished++;
      if (!['row', 'supply'].includes(e.final.reason)) firstProblem = firstProblem || `game ${g} ended by ${e.final.reason}`;
    } else firstProblem = firstProblem || `game ${g} (${n}p ${mode}) did not end within 40 rounds`;
  }
  eq(firstProblem, null, `${total} bot games (2-4 players, both mosaics, mixed levels) are legal and conserve every tile`);
  eq(finished, total, 'every one ended by a completed row or by supply');
  ok(maxRounds <= 40, `within 40 rounds (longest ${maxRounds})`);

  // Purity: the chooser's input is untouched.
  for (const level of ['easy', 'medium', 'hard']) {
    for (const mode of ['patterned', 'free']) {
      const e = newGame(3, { rngSeed: 77, mosaic: mode });
      const pub = JSON.parse(JSON.stringify(e.publicState()));
      const before = JSON.stringify(pub);
      const take = chooseTake(pub, e.turn, level, mulberry32(3));
      eq(JSON.stringify(pub), before, `${level}/${mode}: chooseTake leaves its input JSON-identical`);
      ok(take && legalTakes(pub, e.turn).some((t) => t.source === take.source && t.colour === take.colour && t.dest === take.dest),
        `${level}/${mode}: the choice is a legal take`);
    }
  }
  const e = endOfDraft({ racks: { 0: [0, 1] }, cfg: { mosaic: 'free' } });
  e._endDraft();
  const pub = JSON.parse(JSON.stringify(e.publicState()));
  const before = JSON.stringify(pub);
  for (const level of ['easy', 'medium', 'hard']) {
    const col = chooseColumn(pub, 0, 0, level, mulberry32(4));
    ok(Number.isInteger(col) && col >= 0 && col < 5, `${level}: chooseColumn picks a column`);
  }
  eq(JSON.stringify(pub), before, 'chooseColumn leaves its input alone');
  eq(chooseColumn(pub, 1, 0, 'hard', mulberry32(1)), null, 'and returns null when nothing is pending');
}

section('bot: tactics');
{
  // Completing a rack beats dumping to Breakage, at every level but Easy's coin flip.
  const setup = () => {
    const e = newGame(2, { rngSeed: 13 });
    setMarket(e, { kilns: [[1], [2, 2, 2, 3]], poolLamp: true });
    return e;
  };
  for (const level of ['medium', 'hard']) {
    const e = setup();
    const t = chooseTake(e.publicState(), e.turn, level, mulberry32(1));
    ok(t.dest !== 'break', `${level} does not dump when a rack can be filled`);
    const parts = evaluateTake(e.publicState(), e.turn, t);
    ok(parts.gain > 0 || parts.fill > 0, `${level} chose a take that builds something`);
  }

  // With an equal alternative, avoid Breakage: two Clay fit exactly in Rack 2.
  {
    const e = newGame(2, { rngSeed: 13 });
    setMarket(e, { kilns: [[0, 0]], poolLamp: true });
    e.kilns[1] = [4];
    const t = chooseTake(e.publicState(), e.turn, 'medium', mulberry32(2));
    ok(t.dest !== 'break', 'Medium avoids Breakage when a rack does the same job');
  }

  // The scoring heuristic orders takes sensibly: filling Rack 1 with a lone
  // tile scores more than breaking it.
  {
    const e = newGame(2, { rngSeed: 13 });
    setMarket(e, { kilns: [[1]] , poolLamp: false });
    const pub = e.publicState();
    const fill = evaluateTake(pub, e.turn, { source: 0, colour: 1, dest: 0 });
    const brk = evaluateTake(pub, e.turn, { source: 0, colour: 1, dest: 'break' });
    ok(fill.gain + fill.potential > brk.gain + brk.potential, 'completing Rack 1 is worth more than Breakage');
    ok(brk.floorCost > 0 && fill.floorCost === 0, 'and Breakage costs points');
  }

  // Taking the Lamp is worth a little.
  {
    const e = newGame(2, { rngSeed: 13 });
    setMarket(e, { kilns: [[0]], pool: [0, 0, 2, 0, 0], poolLamp: true });
    const lamp = evaluateTake(e.publicState(), e.turn, { source: 'pool', colour: 2, dest: 1 });
    ok(lamp.lamp > 0, 'the Lamp has a bonus');
  }

  // Hard finishes a game in well under the budget.
  {
    const e = newGame(4, { rngSeed: 99 });
    const pub = e.publicState();
    const rng = mulberry32(5);
    chooseTake(pub, e.turn, 'hard', rng);          // warm up the JIT
    const t0 = performance.now();
    const runs = 10;
    for (let i = 0; i < runs; i++) chooseTake(pub, e.turn, 'hard', rng);
    const avg = (performance.now() - t0) / runs;
    ok(avg < 20, `a Hard move on a four-player opening takes ${avg.toFixed(1)}ms (< 20ms)`);
    const t1 = performance.now();
    for (let i = 0; i < runs; i++) chooseTake(pub, e.turn, 'medium', rng);
    ok((performance.now() - t1) / runs < 20, 'and a Medium one is quicker still');
  }
}

section('bot: stronger levels play stronger');
{
  // Two-player games, seats alternated, seeded. A shared win counts half.
  const duel = (strong, weak, games, seedBase) => {
    let score = 0;
    for (let g = 0; g < games; g++) {
      const strongSeat = g % 2;
      const levels = strongSeat === 0 ? [strong, weak] : [weak, strong];
      const { e } = playGame({
        n: 2, mode: 'patterned', rngSeed: seedBase + g, maxRounds: 40, step: botPolicy(levels), check: false,
      });
      if (e.phase !== PHASES.GAME_OVER || !e.final) continue;
      const mine = e.playerById(`P${strongSeat + 1}`);
      if (e.final.winners.includes(mine.id)) score += e.final.winners.length > 1 ? 0.5 : 1;
    }
    return score / games;
  };
  const games = pick(60, 400);
  const hard = duel('hard', 'easy', games, 20000);
  const medium = duel('medium', 'easy', games, 30000);
  console.log(`  strength: Hard ${(hard * 100).toFixed(0)}% / Medium ${(medium * 100).toFixed(0)}% vs Easy over ${games} games each`);
  ok(hard >= 0.65, `Hard beats Easy in ${(hard * 100).toFixed(0)}% of ${games} games (want 65%+)`);
  ok(medium >= 0.60, `Medium beats Easy in ${(medium * 100).toFixed(0)}% of ${games} games (want 60%+)`);
}

section('bot: the driver');
{
  // One act per key, a pause while it thinks, a longer pause at the start of a round.
  let e = botEngine(['medium', 'easy'], { rngSeed: 4 });
  let d = createBotDriver({ rng: mulberry32(1) });
  const seq0 = e.seq;
  eq(d.isThinking(e, 0), true, 'a bot on turn is thinking before its first tick');
  eq(d.tick(e, 0), false, 'the first tick only starts the pause');
  eq(d.isThinking(e, 100), true, 'and it is thinking during the pause');
  eq(d.tick(e, BOT_THINK_MS - 1), false, 'one millisecond early does nothing');
  eq(e.seq, seq0, 'the engine is untouched');
  eq(d.tick(e, BOT_THINK_MS), true, 'at the deadline it acts');
  eq(e.seq, seq0 + 1, 'exactly one action');
  eq(d.tick(e, BOT_THINK_MS), false, 'and the next bot starts its own pause');
  eq(e.seq, seq0 + 1, 'without acting yet');
  eq(d.isThinking(e, BOT_THINK_MS + 1), true, 'thinking again');
  d.reset();
  eq(d.isThinking(e, BOT_THINK_MS + 2), true, 'reset restarts the pause');

  // A human on turn: the bot driver idles.
  const h = new GameEngine({ rng: mulberry32(2) });
  h.addPlayer('Ana'); h.addBot('easy');
  h.startGame();
  h.turn = 0;
  d = createBotDriver({ rng: mulberry32(1) });
  eq(d.tick(h, 0), false, 'a human turn is not the bot\'s');
  eq(d.isThinking(h, 0), false, 'and nothing is thinking');

  // Round-start pause: the first move after round 1 waits long enough to read the summary.
  e = botEngine(['medium', 'medium'], { rngSeed: 6 });
  e.round = 2; e.movesThisRound = 0;
  d = createBotDriver({ rng: mulberry32(1) });
  d.tick(e, 0);
  eq(d.tick(e, BOT_ROUND_START_MS - 1), false, 'the round-start pause is honoured');
  eq(d.tick(e, BOT_ROUND_START_MS), true, 'and then the bot plays');
  ok(BOT_ROUND_START_MS > BOT_THINK_MS && BOT_SET_MS < BOT_THINK_MS, 'the pauses are ordered: round start > draft > setting');

  // A bot that throws still moves, via the fallback.
  e = botEngine(['medium', 'medium'], { rngSeed: 7 });
  const realWarn = console.warn;
  console.warn = () => {};
  d = createBotDriver({ rng: () => { throw new Error('boom'); }, thinkMs: 0 });
  d.tick(e, 0);
  const s0 = e.seq;
  const acted = d.tick(e, 1);
  console.warn = realWarn;
  ok(acted && e.seq === s0 + 1, 'a throwing chooser falls back to the first legal take');

  // A full all-bot free-mosaic game through the driver completes, setting phase included.
  e = botEngine(['hard', 'medium', 'easy'], { rngSeed: 8, mosaic: 'free' });
  d = createBotDriver({ rng: mulberry32(9), thinkMs: 0, roundStartMs: 0, setMs: 0 });
  let t = 0, ticks = 0, sawSetting = false;
  while (e.phase !== PHASES.GAME_OVER && ticks < 20000) {
    if (e.phase === PHASES.SETTING) sawSetting = true;
    d.tick(e, t);
    t += 1;
    ticks++;
  }
  eq(e.phase, PHASES.GAME_OVER, 'bots alone finish a free-mosaic game');
  ok(sawSetting, 'through the setting phase');
  eq(invariantError(e), null, 'with every tile accounted for');
}

// @@SECTIONS@@

section('room codes and the peer id derived from them');
{
  eq(CODE_LENGTH, 4, 'codes are four characters');

  // O/0 and I/1 are absent from the alphabet because these get read aloud down
  // a phone line. normalizeCode DROPS them rather than guessing a mapping:
  // there is no correct character to map 0 to, and a code that comes out short
  // fails the length check visibly instead of dialling the wrong room.
  eq(normalizeCode('ab12'), 'AB2', 'the digit 1 is not in the alphabet and is dropped');
  eq(normalizeCode('o0i1'), '', 'a code made entirely of banned characters normalizes to empty');
  eq(normalizeCode(' k m 7 q '), 'KM7Q', 'spacing and case are irrelevant');
  eq(normalizeCode('KM7QXX'), 'KM7Q', 'and anything past four characters is cut');
  eq(normalizeCode(null), '', 'a non-string is empty, not a crash');

  seed(11);
  for (let i = 0; i < 200; i++) {
    const code = generateRoomCode();
    if (code.length !== CODE_LENGTH || normalizeCode(code) !== code) {
      ok(false, `generated code ${code} is not stable under normalization`);
      break;
    }
  }
  ok(true, '200 generated codes are all four legal characters');

  // There is no discovery service in this app: the host's peer id IS the room
  // code under a prefix, which is the entire reason a guest can find a host
  // knowing nothing but four characters. The round trip has to be exact.
  eq(PEER_PREFIX, 'tessera-v1-', 'the peer prefix names this game and protocol version');
  eq(peerIdForCode('km7q'), `${PEER_PREFIX}KM7Q`, 'the peer id is the prefix plus the normalized code');
  eq(codeFromPeerId(peerIdForCode('km7q')), 'KM7Q', 'and it round-trips');
  eq(codeFromPeerId('tessera-v0-KM7Q'), '', 'an id from a different protocol version yields no code');
  eq(codeFromPeerId('KM7Q'), '', 'a bare code is not a peer id');
  eq(codeFromPeerId(42), '', 'a non-string id yields no code');

  // Two tabs typing the same code in different cases must reach one room.
  eq(peerIdForCode('KM7Q'), peerIdForCode(' km7q '), 'case and spacing cannot split a room in two');
}

section('peer errors are classified and translated');
{
  // Fatal means "stop retrying": the reconnect loop reads this, so a
  // misclassification is either an infinite retry against a hopeless error or
  // a game abandoned over a blip.
  ok(isFatalPeerError({ type: 'unavailable-id' }), 'a taken room code is fatal');
  ok(isFatalPeerError({ type: 'browser-incompatible' }), 'no WebRTC at all is fatal');
  ok(!isFatalPeerError({ type: 'network' }), 'a network blip is NOT fatal');
  ok(!isFatalPeerError({ type: 'peer-unavailable' }), 'a host that is not up yet is not fatal');
  ok(!isFatalPeerError(null), 'a missing error is not fatal');
  ok(!isFatalPeerError({}), 'an error with no type is not fatal');

  // Every message reaches a player, so none may be blank and none may leak
  // PeerJS's own developer-facing wording.
  for (const type of ['peer-unavailable', 'unavailable-id', 'browser-incompatible',
    'network', 'server-error', 'socket-error', 'socket-closed', 'webrtc',
    'disconnected', 'ssl-unavailable', 'something-new', undefined]) {
    const text = describePeerError({ type });
    ok(typeof text === 'string' && text.length > 10, `${String(type)} has a readable message`);
  }
  eq(describePeerError(null), 'Something went wrong with the connection.',
    'even a null error produces a sentence');
}

section('host connections survive a re-dial');
{
  // net.js reads globalThis.Peer lazily, so a tiny fake stands in for PeerJS.
  class Emitter {
    constructor() { this.h = {}; }
    on(evt, fn) { (this.h[evt] ||= []).push(fn); }
    emit(evt, ...args) { (this.h[evt] || []).slice().forEach((fn) => fn(...args)); }
  }
  class FakePeer extends Emitter {
    constructor(id) { super(); this.id = id; this.destroyed = false; this.disconnected = false; }
    destroy() { this.destroyed = true; }
  }
  class FakeConn extends Emitter {
    constructor(peer) { super(); this.peer = peer; this.open = false; this.sent = []; this.closeCalls = 0; }
    send(str) { this.sent.push(str); }
    // Like the real thing, close() is slow: the test emits 'close' by hand,
    // late, to model a WebRTC channel that takes its time to wind down.
    close() { this.closeCalls++; this.open = false; }
  }
  const realPeer = globalThis.Peer;
  globalThis.Peer = FakePeer;
  try {
    const frame = JSON.stringify({ type: 'ping' });
    const setup = () => {
      const log = { connect: [], data: [], disc: [], full: [] };
      const host = createHost('ABCD', {
        onConnect: (id) => log.connect.push(id),
        onData: (id, m) => log.data.push([id, m.type]),
        onDisconnect: (id) => log.disc.push(id),
        onFull: (id) => log.full.push(id),
      });
      const dial = (id) => {
        const c = new FakeConn(id);
        host.peer.emit('connection', c);
        c.open = true; c.emit('open');
        return c;
      };
      return { host, log, dial };
    };

    // (a) the same guest re-dials; the old channel's late events are stale
    {
      const { host, log, dial } = setup();
      const a = dial('g1');
      a.emit('data', frame);
      eq(log.data.length, 1, 'data flows on the first channel');
      const b = dial('g1');
      eq(a.closeCalls, 1, 'the superseded channel is closed');
      eq(host.connections.size, 1, 'the re-dial replaces rather than adds');
      a.emit('close');
      a.emit('error');
      eq(log.disc.length, 0, 'the old channel closing late does not report a disconnect');
      ok(host.connections.has('g1'), 'the replacement is still registered');
      host.broadcast({ type: 'state' });
      eq(b.sent.length, 1, 'broadcast still reaches the new channel');
      eq(a.sent.length, 0, 'and not the old one');
      a.emit('data', frame);
      eq(log.data.length, 1, 'frames from the superseded channel are ignored');
      b.emit('data', frame);
      eq(log.data.length, 2, 'frames from the current channel are delivered');
      // (b) a normal close of the current channel still reports exactly once
      b.emit('close');
      b.emit('error');
      eq(log.disc.length, 1, 'closing the current channel fires onDisconnect once');
      eq(log.disc[0], 'g1', 'with the right id');
      eq(host.connections.size, 0, 'and frees the slot');
    }

    // a replacement is not refused at the connection cap
    {
      const { host, log, dial } = setup();
      for (let i = 0; i < MAX_CONNECTIONS; i++) dial('g' + i);
      eq(host.connections.size, MAX_CONNECTIONS, 'host is at the cap');
      const again = dial('g0');
      eq(log.full.length, 0, 'a re-dial at the cap is not turned away');
      eq(host.connections.get('g0').conn, again, 'it takes over the seat');
      dial('stranger');
      eq(log.full.length, 1, 'a genuinely new peer at the cap is still refused');
    }

    // (c) dropConnection reports once, and the dropped channel's late close is silent
    {
      const { host, log, dial } = setup();
      const a = dial('g1');
      host.dropConnection('g1');
      eq(log.disc.length, 1, 'dropConnection fires onDisconnect once');
      eq(a.closeCalls, 1, 'and closes the channel');
      a.emit('close');
      eq(log.disc.length, 1, 'the late close of a dropped channel does not fire it again');
      host.dropConnection('g1');
      eq(log.disc.length, 1, 'dropping an absent connection is a no-op');
    }
  } finally {
    globalThis.Peer = realPeer;
  }
}

section('the server seam is present and unwired');
{
  eq(SERVER_URL, '', 'SERVER_URL is empty in v1');
  eq(SERVER_HEALTH, '', 'SERVER_HEALTH is empty in v1');
  eq(serverConfigured(), false, 'so serverConfigured() is false');
  ok(HEALTH_TIMEOUT_MS >= 10000, 'the health budget is at least ten seconds');
  ok(HEALTH_RETRIES >= 1, 'and a failed probe is retried at least once');
}

// A Map-backed stand-in for Web Storage. The storage layer is the one part of
// util.js the engine's correctness depends on: a bad round-trip here loses a
// game in progress.
function fakeStorage({ throws = false } = {}) {
  const map = new Map();
  return {
    map,
    getItem(k) { if (throws) throw new Error('denied'); return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { if (throws) throw new Error('denied'); map.set(k, String(v)); },
    removeItem(k) { if (throws) throw new Error('denied'); map.delete(k); },
  };
}

section('storage: identity, session and snapshot');
{
  // clientId, the session and the engine snapshot live in sessionStorage on
  // purpose: identity is per TAB, so a reload reseats you and two tabs on one
  // machine can test P2P against each other. Name and last code are
  // conveniences and live in localStorage.
  const sess = fakeStorage();
  const local = fakeStorage();
  globalThis.sessionStorage = sess;
  globalThis.localStorage = local;

  seed(101);
  const id = clientId();
  ok(/^[0-9a-f]{32}$/.test(id), 'the client id is 128 bits of hex');
  eq(clientId(), id, 'and is the same on every subsequent call');
  eq(sess.map.get('tessera.clientId'), id, 'stored under the tessera. prefix, per tab');

  saveSession({ mode: 'p2p', code: 'KM7Q', screen: 'game' });
  saveEngineSnapshot({ v: 1, phase: 'lobby' });
  const session = loadSession();
  eq(session.mode, 'p2p', 'the session remembers the mode');
  eq(session.code, 'KM7Q', 'and the room code');
  eq(loadEngineSnapshot().phase, 'lobby', 'and the snapshot round-trips');

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 7 * 60 * 60 * 1000;   // TTL is six hours
    eq(loadSession(), null, 'a stale session is not resumed');
  } finally {
    Date.now = realNow;
  }
  eq(loadEngineSnapshot(), null, 'and expiring it drops the snapshot with it');

  // THE guarantee behind "Clear cache & reload" and Leave: wiping the session
  // must never take the identity or the display name with it.
  saveName('Ada');
  saveCode('km7q');
  saveEngineSnapshot({ v: 1 });
  saveSession({ mode: 'hotseat' });
  clearSession();
  eq(loadSession(), null, 'the session is gone');
  eq(loadEngineSnapshot(), null, 'the snapshot is gone');
  eq(clientId(), id, 'the client id is NOT: it is unrecoverable if lost');
  eq(loadName(), 'Ada', 'and neither is the name');
  eq(loadCode(), 'KM7Q', 'the last room code is normalized on the way back out');
  for (const key of [...sess.map.keys(), ...local.map.keys()]) {
    ok(key.startsWith('tessera.'), `${key} is namespaced to this app`);
  }
  saveName('x'.repeat(40));
  eq(loadName().length, 16, 'saved names are capped at 16');

  // Corrupt storage degrades rather than throwing on boot.
  sess.map.set('tessera.session', '{ not json');
  sess.map.set('tessera.engine', 'nonsense');
  eq(loadSession(), null, 'a corrupt session reads as absent');
  eq(loadEngineSnapshot(), null, 'so does a corrupt snapshot');
  sess.map.set('tessera.clientId', 'no spaces allowed here!');
  ok(clientId() !== 'no spaces allowed here!', 'a malformed stored id is replaced');

  // Private browsing and some enterprise policies throw on ACCESS, not just
  // on write. The app must still boot.
  globalThis.sessionStorage = fakeStorage({ throws: true });
  globalThis.localStorage = fakeStorage({ throws: true });
  const volatileId = clientId();
  ok(/^[0-9a-f]{32}$/.test(volatileId), 'with no storage at all there is still an id for this page load');
  eq(clientId(), volatileId, 'and it is stable within the session');
  eq(loadName(), '', 'reads degrade to empty rather than throwing');
  eq(loadSession(), null, 'and so does the session');
  saveName('Ignored');    // must not throw
  clearSession();         // must not throw
  ok(true, 'writes against dead storage are swallowed');

  delete globalThis.sessionStorage;
  delete globalThis.localStorage;
}

section('invite links');
{
  const loc = (href) => {
    const u = new URL(href);
    globalThis.location = { origin: u.origin, pathname: u.pathname, search: u.search };
  };
  loc('https://iamyvj.github.io/tessera/');
  eq(inviteUrl('km7q'), 'https://iamyvj.github.io/tessera/?room=KM7Q', 'the invite link carries the normalised code');
  eq(readRoomParam(), '', 'no ?room= reads as empty');
  loc('https://iamyvj.github.io/tessera/?room=km7q');
  eq(readRoomParam(), 'KM7Q', 'a valid ?room= is read back, upper-cased');
  loc('https://iamyvj.github.io/tessera/?room=KM7');
  eq(readRoomParam(), '', 'a short code is ignored');
  loc('https://iamyvj.github.io/tessera/?room=%3C%21%3E');
  eq(readRoomParam(), '', 'junk is ignored');
  loc('https://iamyvj.github.io/tessera/?room=KM7QZZ');
  eq(readRoomParam(), 'KM7Q', 'an over-long code is clipped to the code length');
  delete globalThis.location;
}

section('packaging: the service worker precaches the whole import graph');
{
  const root = new URL('..', import.meta.url);
  const readText = (rel) => readFileSync(new URL(rel, root), 'utf8');

  const sw = readText('sw.js');
  const shellBlock = sw.slice(sw.indexOf('const SHELL'), sw.indexOf('];', sw.indexOf('const SHELL')));
  const shell = new Set([...shellBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]));
  ok(shell.size > 10, 'the SHELL list parsed');
  eq(sw.includes("const CACHE = 'tessera-v1'"), true, 'the cache is named for this app');

  // Walk the real import graph from the entry point, the way the browser does.
  const seen = new Set();
  const queue = ['js/main.js'];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readText(file);
    for (const m of src.matchAll(/from\s+'(\.\/[^']+)'/g)) {
      queue.push(`js/${m[1].slice(2)}`);
    }
  }
  ok(seen.size >= 11, `the graph reached ${seen.size} modules from js/main.js`);

  // site-footer.js is referenced by index.html as its own module script, on
  // purpose OUTSIDE main.js's graph, so the cache-reset button still works when
  // main.js cannot load.
  const expected = new Set([...seen].map((f) => `./${f}`));
  expected.add('./js/site-footer.js');
  for (const file of [...seen].sort()) {
    ok(shell.has(`./${file}`), `./${file} is in SHELL`);
  }
  const shellJs = new Set([...shell].filter((s) => s.startsWith('./js/')));
  same([...shellJs].sort(), [...expected].sort(), 'SHELL lists exactly the import graph plus site-footer.js');

  // The reverse direction catches the other rot: a module deleted or renamed,
  // leaving SHELL pointing at a file that no longer exists. cache.addAll()
  // rejects as a unit, so ONE bad path fails the whole install and the app
  // silently never gains an offline mode at all.
  for (const entry of shell) {
    if (entry === './') continue;
    ok(existsSync(new URL(entry.slice(2), root)), `SHELL entry ${entry} exists on disk`);
  }

  // Anything the graph walk missed would be a dynamic import, which the walk
  // above cannot see and the browser would still need.
  for (const file of seen) {
    const dynamic = [...readText(file).matchAll(/import\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    eq(dynamic.length, 0, `${file} has no dynamic imports for the walk to miss`);
  }
}

section('packaging: the page, the manifest and the worker agree');
{
  const root = new URL('..', import.meta.url);
  const readText = (rel) => readFileSync(new URL(rel, root), 'utf8');

  const html = readText('index.html');
  const sw = readText('sw.js');
  const shellBlock = sw.slice(sw.indexOf('const SHELL'), sw.indexOf('];', sw.indexOf('const SHELL')));
  const shell = new Set([...shellBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]));

  // Every same-origin asset the page pulls must be relative, or it breaks the
  // moment the site is served from a GitHub Pages SUBPATH rather than a root.
  const localRefs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((u) => !/^(https?:)?\/\//.test(u) && !u.startsWith('data:'));
  ok(localRefs.length >= 5, 'the page has local references to check');
  for (const ref of localRefs) {
    ok(ref.startsWith('./'), `${ref} is a relative path`);
    ok(existsSync(new URL(ref.slice(2), root)), `${ref} exists`);
    // sw.js registers itself and must NOT precache itself.
    if (ref !== './sw.js') ok(shell.has(ref), `${ref} is precached`);
  }

  const manifest = JSON.parse(readText('manifest.webmanifest'));
  eq(manifest.start_url, './', 'the manifest start_url is relative');
  eq(manifest.scope, './', 'and so is the scope');
  ok(manifest.icons.length >= 3, 'there are at least three icons');
  ok(manifest.icons.some((i) => String(i.purpose || '').includes('maskable')),
    'one of them is maskable');
  for (const icon of manifest.icons) {
    ok(icon.src.startsWith('./'), `icon ${icon.src} is relative`);
    ok(existsSync(new URL(icon.src.slice(2), root)), `icon ${icon.src} exists`);
    ok(shell.has(icon.src), `icon ${icon.src} is precached`);
  }
  eq(manifest.theme_color, '#0F1013', 'the theme colour matches the --bg token');
  ok(html.includes('content="#0F1013"'), 'and so does the page theme-color meta');

  // The analytics beacon must never be routed or precached: one answered from
  // cache records nothing, and offline loads going uncounted is the correct
  // trade-off.
  ok(html.includes('gc.zgo.at/count.js'), 'the beacon is on the page');
  // sw.js DOES name the beacon, in a comment explaining why it is left alone,
  // so the check is that it never reaches a cache list or an interception
  // branch. `code` is the file with its comments stripped.
  const code = sw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(!code.includes('gc.zgo.at'), 'but no live line in the worker references it');
  ok(!code.includes('goatcounter'), 'nor the counter endpoint');
  ok(!shell.has('//gc.zgo.at/count.js'), 'the beacon is not precached');
  // The interception list is a closed set. Anything not named here falls
  // through to the network untouched, which is what the beacon relies on.
  const intercepted = [...code.matchAll(/hostname === '([^']+)'/g)].map((m) => m[1]);
  eq(intercepted.sort().join(' '), 'fonts.googleapis.com fonts.gstatic.com unpkg.com',
    'only fonts and the pinned CDN are intercepted by hostname');

  // The PeerJS version pinned in the page and the one precached must match, or
  // the cache holds a library the page never asks for.
  const pinned = html.match(/unpkg\.com\/peerjs@([\d.]+)/);
  ok(!!pinned, 'PeerJS is pinned to an exact version in the page');
  ok(sw.includes(pinned[0]), `the worker precaches that same version (${pinned[1]})`);
  // Best-effort only. In SHELL it would be a CDN hiccup failing the whole
  // install, and the local modes do not need the file at all.
  ok(!shell.has(`https://${pinned[0]}`), 'but PeerJS is not in SHELL');

  // The tag itself: SRI needs a CORS fetch (crossorigin), and defer keeps a
  // slow CDN from blocking parsing while main.js (a module, so also deferred)
  // still runs after it in document order.
  const peerTag = html.match(/<script\b[^>]*unpkg\.com\/peerjs@[^>]*>/);
  ok(!!peerTag, 'the PeerJS script tag is found');
  ok(/\bintegrity="sha384-[A-Za-z0-9+/]{64}"/.test(peerTag[0]), 'PeerJS carries a sha384 integrity hash');
  ok(/\bcrossorigin="anonymous"/.test(peerTag[0]), 'PeerJS is fetched in CORS mode, as SRI and the worker cache need');
  ok(/\bdefer\b/.test(peerTag[0]), 'PeerJS is deferred');
  ok(html.indexOf(peerTag[0]) < html.indexOf('src="./js/main.js"'), 'and precedes main.js in document order');
  ok(html.includes('id="announce"') && html.includes('aria-live="polite"'), 'the live region exists outside #app');
}

section('no trademarked name anywhere');
{
  // The name of the commercial game this one is modelled on, its publisher and
  // designer, and its trademarked terms must not appear in any file that ships
  // or documents the project. The patterns are built from fragments so this
  // very file does not trip the check it performs.
  const banned = [
    new RegExp('a' + 'zul', 'i'),
    new RegExp('kies' + 'ling', 'i'),
    new RegExp('plan\\s*b\\s*' + 'games', 'i'),
    new RegExp('next\\s*move\\s*' + 'games', 'i'),
    new RegExp('factory\\s*' + 'display', 'i'),
    new RegExp('pattern\\s*' + 'line', 'i'),
    new RegExp('floor\\s*' + 'line', 'i'),
    new RegExp('first[\\s-]*player\\s*' + '(marker|token|tile)', 'i'),
  ];
  const exts = new Set(['.js', '.mjs', '.css', '.html', '.md', '.json', '.webmanifest', '.svg']);
  const skip = new Set(['.git', 'node_modules', '.claude']);
  const root = new URL('..', import.meta.url);
  const offenders = [];
  let scanned = 0;

  const walk = (dirUrl) => {
    for (const name of readdirSync(dirUrl)) {
      if (skip.has(name)) continue;
      const url = new URL(name, dirUrl);
      if (statSync(url).isDirectory()) { walk(new URL(name + '/', dirUrl)); continue; }
      const dot = name.lastIndexOf('.');
      if (dot < 0 || !exts.has(name.slice(dot))) continue;
      scanned++;
      const text = readFileSync(url, 'utf8');
      for (const re of banned) if (re.test(text)) offenders.push(`${name} (${re.source.slice(0, 12)}...)`);
    }
  };
  walk(root);

  ok(scanned > 10, `scanned ${scanned} text files`);
  eq(offenders.join(', '), '', 'no file spells a banned name or term');

  // And the check has teeth: each pattern fires on the thing it is for.
  const samples = ['a' + 'zul', 'Kies' + 'ling', 'Plan B ' + 'Games', 'Next Move ' + 'Games',
    'factory ' + 'display', 'pattern ' + 'line', 'floor' + 'Line', 'first-player ' + 'marker'];
  samples.forEach((s, i) => ok(banned[i].test(s), `pattern ${i} fires on its target`));
}

// --- Result ----------------------------------------------------------------

endSection();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
