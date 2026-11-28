// ============================================================================
// state.js — The authoritative game engine.
//
// Tessera is a PERFECT-INFORMATION game: every rack, mosaic, kiln and the Pool
// are public, all the time. (Only the order of the Bag is hidden, and that is
// dealt fresh each round, so nothing about it is worth stealing.) Two
// consequences baked into this file:
//
//   1. There is no per-player view. publicState() is the whole of it, minus
//      the Bag's order and the clientIds that bind a seat to a device.
//   2. Host-authoritative is completely safe. A host learns nothing by running
//      the engine that a guest could not read off the table.
//
// NO TIMERS ANYWHERE IN THIS CLASS. The engine is a pure function of its own
// state plus an injected rng: it is serialized into sessionStorage and
// rehydrated after a reload, it is driven identically by a pass-and-play tab,
// a bot loop and a remote peer, and the test suite plays thousands of games as
// fast as it can. The rng is a constructor argument for the same reason.
//
// Every mutating method returns { ok: true } or { ok: false, error } and
// validates BEFORE it mutates, so a refusal leaves the state byte-identical.
//
// The round, in this game's own words:
//   Draft  players take tiles from Kilns and the Pool into their Racks
//   Set    full Racks are set into the Mosaic and scored; Breakage is paid
//   Fire   the Kilns are refilled from the Bag (the Scrap refills the Bag)
// ============================================================================

import {
  COLOURS, PER_COLOUR, TOTAL_TILES, LAMP, EMPTY, KILN_SIZE, KILNS_FOR, MIN_PLAYERS, MAX_PLAYERS,
  BREAKAGE_CUM, BREAKAGE_SLOTS, SIZE, CELLS,
  idx, columnFor, emptyMosaic, scorePlacement, endBonus, hasFullRow, freeColumns,
  normalizeConfig, DEFAULTS, isFree, botLevelFor, DEFAULT_BOT_LEVEL,
  cryptoRng, shuffle, randInt, cleanName,
  takeRefusal, legalTakes, marketEmpty, applyTake, placeOnBreakage, describeTake, colourName,
} from './rules.js';

export const PHASES = Object.freeze({
  LOBBY: 'lobby',
  DRAFT: 'draft',
  SETTING: 'setting',
  GAME_OVER: 'gameOver',
});

export const STATE_VERSION = 1;
export const LOG_LIMIT = 14;

const BOT_NAMES = ['Mica', 'Orla', 'Pip', 'Quill', 'Rue', 'Tam', 'Una', 'Vik', 'Wren', 'Yara'];

function fail(error, extra) {
  return { ok: false, error, ...(extra || {}) };
}

const OK = Object.freeze({ ok: true });

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
const intIn = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const sum = (arr) => arr.reduce((a, b) => a + b, 0);
const zeros = () => [0, 0, 0, 0, 0];

// --- Canonical shapes -------------------------------------------------------
// Every record the engine keeps goes through one of these on the way in AND on
// the way back out of restore(), so serialize -> restore -> serialize is the
// identity and a snapshot can never carry a field the engine does not know.

function freshBoard() {
  return {
    score: 0,
    mosaic: emptyMosaic(),
    racks: Array.from({ length: SIZE }, () => ({ c: -1, n: 0 })),
    breakage: [],
    pending: -1,
  };
}

function cleanBoard(raw) {
  const b = freshBoard();
  if (!isPlainObject(raw)) return b;
  b.score = count(raw.score);
  if (Array.isArray(raw.mosaic) && raw.mosaic.length === CELLS) {
    for (let i = 0; i < CELLS; i++) b.mosaic[i] = intIn(raw.mosaic[i], 0, COLOURS - 1, EMPTY);
  }
  if (Array.isArray(raw.racks) && raw.racks.length === SIZE) {
    for (let r = 0; r < SIZE; r++) {
      const rk = raw.racks[r];
      if (!isPlainObject(rk)) continue;
      const n = intIn(rk.n, 0, r + 1, 0);
      const c = intIn(rk.c, 0, COLOURS - 1, -1);
      b.racks[r] = n > 0 && c >= 0 ? { c, n } : { c: -1, n: 0 };
    }
  }
  if (Array.isArray(raw.breakage)) {
    for (const v of raw.breakage.slice(0, BREAKAGE_SLOTS)) {
      if (Number.isInteger(v) && v >= 0 && v <= LAMP) b.breakage.push(v);
    }
  }
  b.pending = intIn(raw.pending, -1, SIZE - 1, -1);
  return b;
}

function cleanAction(raw) {
  if (!isPlainObject(raw)) return null;
  const types = ['take', 'set', 'round', 'start', 'end'];
  if (!types.includes(raw.type)) return null;
  return {
    seq: count(raw.seq),
    type: raw.type,
    seat: intIn(raw.seat, -1, MAX_PLAYERS - 1, -1),
    source: raw.source === 'pool' ? 'pool' : intIn(raw.source, 0, 8, null),
    colour: intIn(raw.colour, -1, COLOURS - 1, -1),
    count: intIn(raw.count, 0, 100, 0),
    dest: raw.dest === 'break' ? 'break' : intIn(raw.dest, 0, SIZE - 1, null),
    placed: intIn(raw.placed, 0, 100, 0),
    broke: intIn(raw.broke, 0, 100, 0),
    toPool: intIn(raw.toPool, 0, 100, 0),
    mix: Array.isArray(raw.mix) && raw.mix.length === COLOURS ? raw.mix.map((n) => intIn(n, 0, 100, 0)) : zeros(),
    tookLamp: raw.tookLamp === true,
    row: intIn(raw.row, -1, SIZE - 1, -1),
    col: intIn(raw.col, -1, SIZE - 1, -1),
    points: intIn(raw.points, 0, 1000, 0),
    round: count(raw.round),
  };
}

function cleanPlacement(raw) {
  if (!isPlainObject(raw)) return null;
  const row = intIn(raw.row, 0, SIZE - 1, -1);
  if (row < 0) return null;
  if (raw.broke === true) return { row, broke: true, count: intIn(raw.count, 0, 5, 0) };
  const col = intIn(raw.col, 0, SIZE - 1, -1);
  const colour = intIn(raw.colour, 0, COLOURS - 1, -1);
  if (col < 0 || colour < 0) return null;
  return {
    row, col, colour,
    h: intIn(raw.h, 1, SIZE, 1), v: intIn(raw.v, 1, SIZE, 1),
    points: intIn(raw.points, 0, 100, 0),
  };
}

function cleanPlacements(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, SIZE).map(cleanPlacement).filter(Boolean);
}

function cleanRound(raw, n) {
  if (!isPlainObject(raw) || !Array.isArray(raw.rows) || raw.rows.length !== n) return null;
  return {
    round: count(raw.round),
    rows: raw.rows.map((r) => {
      const row = isPlainObject(r) ? r : {};
      return {
        placements: cleanPlacements(row.placements),
        penalty: intIn(row.penalty, 0, 14, 0),
        breakageCount: intIn(row.breakageCount, 0, BREAKAGE_SLOTS, 0),
        before: count(row.before),
        after: count(row.after),
      };
    }),
  };
}

function cleanFinal(raw, players) {
  if (!isPlainObject(raw) || !Array.isArray(raw.standings)) return null;
  const ids = new Set(players.map((p) => p.id));
  const standings = [];
  for (const s of raw.standings.slice(0, MAX_PLAYERS)) {
    if (!isPlainObject(s) || !ids.has(s.id)) continue;
    standings.push({
      id: s.id,
      base: count(s.base),
      rows: intIn(s.rows, 0, SIZE, 0),
      cols: intIn(s.cols, 0, SIZE, 0),
      sets: intIn(s.sets, 0, COLOURS, 0),
      bonus: count(s.bonus),
      total: count(s.total),
      rank: intIn(s.rank, 1, MAX_PLAYERS, 1),
    });
  }
  if (!standings.length) return null;
  const reason = ['row', 'supply', 'ended'].includes(raw.reason) ? raw.reason : 'row';
  const winners = Array.isArray(raw.winners)
    ? raw.winners.filter((id, i, all) => ids.has(id) && all.indexOf(id) === i) : [];
  return { reason, standings, winners, shared: winners.length > 1, tiebreak: raw.tiebreak === true };
}

function cleanLog(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e) => isPlainObject(e) && typeof e.text === 'string')
    .map((e) => ({ text: e.text.slice(0, 300), seat: intIn(e.seat, 0, MAX_PLAYERS - 1, null) }))
    .slice(-LOG_LIMIT);
}

function cleanPlayers(raw) {
  const players = [];
  if (!Array.isArray(raw)) return players;
  for (const p of raw) {
    if (players.length >= MAX_PLAYERS) break;
    if (!isPlainObject(p) || typeof p.id !== 'string' || !p.id || p.id.length > 64) continue;
    if (players.some((q) => q.id === p.id)) continue;
    const isBot = p.isBot === true;
    const standIn = isBot && p.standIn === true;
    players.push({
      id: p.id,
      name: cleanName(p.name) || (isBot ? 'Bot' : 'Player'),
      isBot,
      botLevel: isBot ? botLevelFor(p.botLevel) : null,
      connected: typeof p.connected === 'boolean' ? p.connected : true,
      standIn,
      clientId: typeof p.clientId === 'string' && p.clientId ? p.clientId.slice(0, 64) : null,
      wins: count(p.wins),
      board: cleanBoard(p.board),
    });
  }
  return players;
}

// The owner holds the controls, so a bot or an unknown id cannot be one.
function cleanOwner(id, players) {
  if (id === null || id === undefined) return null;
  const named = typeof id === 'string' && players.find((p) => p.id === id && !p.isBot);
  if (named) return id;
  const first = players.find((p) => !p.isBot);
  return first ? first.id : null;
}

function cleanKilns(raw, n) {
  const want = KILNS_FOR[n];
  if (!want || !Array.isArray(raw) || raw.length !== want) return null;
  const out = [];
  for (const k of raw) {
    if (!Array.isArray(k) || k.length > KILN_SIZE) return null;
    const kiln = [];
    for (const t of k) {
      if (!Number.isInteger(t) || t < 0 || t >= COLOURS) return null;
      kiln.push(t);
    }
    out.push(kiln);
  }
  return out;
}

function cleanCounts(raw) {
  if (!Array.isArray(raw) || raw.length !== COLOURS) return null;
  const out = [];
  for (const v of raw) {
    if (!Number.isInteger(v) || v < 0 || v > TOTAL_TILES) return null;
    out.push(v);
  }
  return out;
}

function cleanBag(raw) {
  if (!Array.isArray(raw) || raw.length > TOTAL_TILES) return null;
  for (const t of raw) if (!Number.isInteger(t) || t < 0 || t >= COLOURS) return null;
  return raw.slice();
}

/** How many tiles of each colour exist anywhere in `state`. The Lamp is not a tile. */
export function tileCounts(state) {
  const c = zeros();
  for (const t of state.bag) c[t]++;
  for (let k = 0; k < COLOURS; k++) c[k] += state.scrap[k] + state.pool[k];
  for (const kiln of state.kilns) for (const t of kiln) c[t]++;
  for (const p of state.players) {
    const b = p.board;
    for (const rack of b.racks) if (rack.n > 0 && rack.c >= 0) c[rack.c] += rack.n;
    for (const t of b.breakage) if (t !== LAMP) c[t]++;
    for (const t of b.mosaic) if (t !== EMPTY) c[t]++;
  }
  return c;
}

export class GameEngine {
  constructor({ rng } = {}) {
    this.rng = rng || cryptoRng();
    this.reset();
  }

  reset() {
    this.phase = PHASES.LOBBY;
    // The room's CONTROLS, not the tab running the engine. Those are separate
    // ideas on purpose: in P2P one device is both, but under a future server
    // the server runs the engine while the owner is a client like anyone else.
    this.ownerId = null;
    this.idCounter = 0;
    this.botCounter = 0;
    this.players = [];        // seat order: { id, name, isBot, botLevel, connected, standIn, clientId, wins, board }
    this.config = normalizeConfig(DEFAULTS);
    this._resetTable();
    this.seq = 0;             // bumps on every action; part of the UI's animation and bot keys
    this.lastAction = null;
    this.lastRound = null;
    this.final = null;
    this.log = [];
    this.endedEarly = false;
    this.gamesPlayed = 0;
  }

  // The physical table: market, supply, and the round counters. Boards live
  // on the players.
  _resetTable() {
    this.kilns = [];
    this.pool = zeros();
    this.poolLamp = false;
    this.bag = [];
    this.scrap = zeros();
    this.round = 0;
    this.turn = 0;
    this.starter = 0;
    this.nextStarter = null;
    this.movesThisRound = 0;
    this.roundStartScores = [];
    this.roundLog = [];       // per seat: placements made this round, for the summary
    for (const p of this.players) p.board = freshBoard();
  }

  // --- Lookups -------------------------------------------------------------

  get n() { return this.players.length; }

  playerById(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  seatOf(id) {
    return this.players.findIndex((p) => p.id === id);
  }

  get currentPlayer() {
    return this.phase === PHASES.DRAFT ? this.players[this.turn] || null : null;
  }

  isOwner(id) {
    return !!id && id === this.ownerId;
  }

  /** Player ids who can act right now: the one on turn, or every pending setter. */
  currentActors() {
    if (this.phase === PHASES.DRAFT) {
      const p = this.players[this.turn];
      return p ? [p.id] : [];
    }
    if (this.phase === PHASES.SETTING) {
      return this.players.filter((p) => p.board.pending >= 0).map((p) => p.id);
    }
    return [];
  }

  legalTakes() {
    return this.phase === PHASES.DRAFT ? legalTakes(this, this.turn) : [];
  }

  _name(seat) {
    const p = this.players[seat];
    return p && p.name ? p.name : `Player ${seat + 1}`;
  }

  _absentPlayer() {
    return this.players.find((p) => !p.isBot && p.connected === false) || null;
  }

  _log(text, seat = null) {
    this.log.push({ text, seat });
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
  }

  _act(a) {
    this.seq += 1;
    this.lastAction = cleanAction({ seat: -1, ...a, seq: this.seq });
  }

  _newId() {
    this.idCounter += 1;
    return `P${this.idCounter}`;
  }

  // --- Lobby ---------------------------------------------------------------

  /**
   * Seats a human. A known clientId RECLAIMS its seat (mid-game or not), which
   * is what makes a reload or a reconnect land back at the same place. An
   * unknown clientId mid-game is refused: there is no seat to wait in.
   * Returns { ok, id, reclaimed } or { ok: false, reason, error }.
   */
  addPlayer(name, { clientId = null } = {}) {
    if (clientId) {
      const known = this.players.find((p) => p.clientId === clientId);
      if (known) {
        const clean = cleanName(name);
        if (clean) known.name = clean;
        known.connected = true;
        // Coming back takes the seat back from a stand-in bot.
        if (known.standIn) {
          known.isBot = false;
          known.standIn = false;
          known.botLevel = null;
        }
        return { ok: true, id: known.id, reclaimed: true };
      }
    }
    if (this.phase !== PHASES.LOBBY) {
      return fail('That game has already started.', { reason: 'in-progress' });
    }
    if (this.players.length >= MAX_PLAYERS) {
      return fail('This game is full.', { reason: 'full' });
    }
    const id = this._newId();
    this.players.push({
      id,
      name: cleanName(name) || `Player ${this.players.length + 1}`,
      isBot: false,
      botLevel: null,
      connected: true,
      standIn: false,
      clientId: clientId || null,
      wins: 0,
      board: freshBoard(),
    });
    if (!this.ownerId) this.ownerId = id;
    return { ok: true, id, reclaimed: false };
  }

  addBot(level = DEFAULT_BOT_LEVEL) {
    if (this.phase !== PHASES.LOBBY) return fail('Bots can only be added in the lobby.');
    if (this.players.length >= MAX_PLAYERS) return fail('This game is full.', { reason: 'full' });
    let name;
    do {
      const i = this.botCounter++;
      name = BOT_NAMES[i % BOT_NAMES.length] + (i >= BOT_NAMES.length ? ` ${Math.floor(i / BOT_NAMES.length) + 1}` : '');
    } while (this.players.some((p) => p.name === name));
    const id = this._newId();
    this.players.push({
      id, name, isBot: true, botLevel: botLevelFor(level), connected: true, standIn: false,
      clientId: null, wins: 0, board: freshBoard(),
    });
    return { ok: true, id };
  }

  // Disconnects. In the lobby the seat is freed; mid-game it only marks the
  // player away, because dropping the record would hand their seat to whoever
  // knocked next while they were still reloading.
  removePlayer(id) {
    const i = this.players.findIndex((p) => p.id === id);
    if (i < 0) return fail('No such player.');
    if (this.phase !== PHASES.LOBBY) {
      if (!this.players[i].isBot) this.players[i].connected = false;
      return OK;
    }
    this.players.splice(i, 1);
    this._reassignOwner();
    return OK;
  }

  _reassignOwner() {
    if (this.ownerId && this.playerById(this.ownerId)) return;
    const heir = this.players.find((p) => !p.isBot);
    this.ownerId = heir ? heir.id : null;
  }

  // The owner removes someone from the lobby. Never themselves.
  kickPlayer(id) {
    if (this.phase !== PHASES.LOBBY) return fail('Seats are locked once play starts.');
    const p = this.playerById(id);
    if (!p) return fail('No such player.');
    if (id === this.ownerId) return fail('The host cannot be removed.');
    return this.removePlayer(id);
  }

  setName(actorId, raw) {
    const p = this.playerById(actorId);
    if (!p) return fail('You are not in this game.');
    // An empty box falls back to the seat number rather than staying blank:
    // the name is how a player is referred to in the log, the banner and the
    // live region.
    p.name = cleanName(raw) || `Player ${this.seatOf(actorId) + 1}`;
    return OK;
  }

  setConfig(patch) {
    if (this.phase !== PHASES.LOBBY) return fail('Settings are locked once play starts.');
    this.config = normalizeConfig({ ...this.config, ...patch });
    return OK;
  }

  setBotLevel(id, level) {
    const p = this.playerById(id);
    if (!p || !p.isBot) return fail('No such bot.');
    // Coerced rather than rejected: an unknown level is a peer sending junk,
    // and a bot that quietly plays at Medium beats one whose level is a string
    // the chooser has no branch for.
    p.botLevel = botLevelFor(level);
    return OK;
  }

  moveSeat(id, dir) {
    if (this.phase !== PHASES.LOBBY) return fail('Seats are locked once play starts.');
    const i = this.seatOf(id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0) return fail('No such player.');
    if (j < 0 || j >= this.players.length) return fail('Cannot move further.');
    [this.players[i], this.players[j]] = [this.players[j], this.players[i]];
    return OK;
  }

  shuffleSeats() {
    if (this.phase !== PHASES.LOBBY) return fail('Seats are locked once play starts.');
    this.players = shuffle(this.players, this.rng);
    return OK;
  }

  // The owner hands an absent human's seat to a bot for now. Their clientId is
  // kept, so coming back reclaims the seat and clears the stand-in.
  standIn(id) {
    if (this.phase === PHASES.LOBBY) return fail('Nobody to stand in for yet.');
    const p = this.playerById(id);
    if (!p || p.isBot || p.connected !== false) return fail('That player is not away.');
    p.isBot = true;
    p.standIn = true;
    p.botLevel = DEFAULT_BOT_LEVEL;
    return OK;
  }

  // --- Starting ------------------------------------------------------------

  startGame() {
    if (this.phase !== PHASES.LOBBY) return fail('Already playing.');
    return this._begin();
  }

  playAgain() {
    if (this.phase !== PHASES.GAME_OVER) return fail('Finish this game first.');
    return this._begin();
  }

  _begin() {
    if (this.players.length < MIN_PLAYERS) return fail('Add at least one more player.');
    if (this.players.length > MAX_PLAYERS) return fail('Tessera seats at most four.');
    // A seat held for a dropped guest is not a player: starting now would deal
    // a game nobody is there to play.
    const away = this._absentPlayer();
    if (away) return fail(`Waiting for ${away.name} to reconnect.`);

    const all = [];
    for (let k = 0; k < COLOURS; k++) for (let i = 0; i < PER_COLOUR; i++) all.push(k);

    for (const p of this.players) p.board = freshBoard();
    this.bag = shuffle(all, this.rng);
    this.scrap = zeros();
    this.pool = zeros();
    this.poolLamp = true;
    this.round = 1;
    this.starter = randInt(this.rng, this.players.length);
    this.nextStarter = null;
    this.movesThisRound = 0;
    this.roundStartScores = this.players.map(() => 0);
    this.roundLog = this.players.map(() => []);
    this.lastRound = null;
    this.final = null;
    this.endedEarly = false;
    this.log = [];
    this.turn = this.starter;
    this.phase = PHASES.DRAFT;
    this._act({ type: 'start', seat: this.starter, round: 1 });
    this._log(`${this._name(this.starter)} leads round 1.`, this.starter);
    this.fireKilns();
    return OK;
  }

  // --- Draft ---------------------------------------------------------------

  take(actorId, move) {
    const seat = this.seatOf(actorId);
    if (seat < 0) return fail('You are not in this game.');
    const refusal = takeRefusal(this, seat, move);
    if (refusal) return fail(refusal);

    const { source, colour, dest } = move;
    const info = applyTake(this, seat, { source, colour, dest });
    this.movesThisRound++;
    this._act({
      type: 'take', seat, source, colour, count: info.n, dest,
      placed: info.placed, broke: info.broke, toPool: info.toPool, mix: info.mix, tookLamp: info.tookLamp,
    });
    this._log(describeTake(this._name(seat), this.lastAction), seat);

    if (marketEmpty(this)) this._endDraft();
    else this.turn = (this.turn + 1) % this.players.length;
    return OK;
  }

  // --- Set -----------------------------------------------------------------

  _endDraft() {
    this.phase = PHASES.SETTING;
    this.roundLog = this.players.map(() => []);
    if (isFree(this.config)) {
      for (let seat = 0; seat < this.players.length; seat++) this._advanceSetting(seat, 0);
      if (this.players.every((p) => p.board.pending < 0)) this._finishRound();
      return;
    }
    for (let seat = 0; seat < this.players.length; seat++) this._setPatterned(seat);
    this._finishRound();
  }

  // Sets rack `r` of `seat` into column `c`: the tile is placed, scored at
  // once (so lower rows see it), the other r tiles go to the Scrap.
  _setRack(seat, r, c) {
    const b = this.players[seat].board;
    const rack = b.racks[r];
    const k = rack.c;
    b.mosaic[idx(r, c)] = k;
    const { points, h, v } = scorePlacement(b.mosaic, r, c);
    b.score += points;
    this.scrap[k] += r;
    b.racks[r] = { c: -1, n: 0 };
    this.roundLog[seat].push({ row: r, col: c, colour: k, h, v, points });
    return points;
  }

  _breakRack(seat, r) {
    const b = this.players[seat].board;
    const rack = b.racks[r];
    for (let i = 0; i < rack.n; i++) placeOnBreakage(this, b, rack.c);
    this.roundLog[seat].push({ row: r, broke: true, count: rack.n });
    b.racks[r] = { c: -1, n: 0 };
  }

  _setPatterned(seat) {
    const b = this.players[seat].board;
    for (let r = 0; r < SIZE; r++) {
      const rack = b.racks[r];
      if (rack.n === r + 1 && rack.c >= 0) this._setRack(seat, r, columnFor(r, rack.c));
    }
  }

  // Free mosaic: walks a player's racks top to bottom from `fromRow`, setting
  // what can be set without a choice, and stopping at the first rack that
  // needs one (b.pending).
  _advanceSetting(seat, fromRow) {
    const b = this.players[seat].board;
    for (let r = fromRow; r < SIZE; r++) {
      const rack = b.racks[r];
      if (rack.n !== r + 1 || rack.c < 0) continue;
      const cols = freeColumns(b.mosaic, r, rack.c);
      if (cols.length === 0) this._breakRack(seat, r);
      else if (cols.length === 1) this._setRack(seat, r, cols[0]);
      else { b.pending = r; return; }
    }
    b.pending = -1;
  }

  /** Free mosaic only: the actor picks the column for their pending rack. */
  setTile(actorId, { row, col } = {}) {
    if (this.phase !== PHASES.SETTING) return fail('Nothing to set right now.');
    if (!isFree(this.config)) return fail('This mosaic sets itself.');
    const seat = this.seatOf(actorId);
    if (seat < 0) return fail('You are not in this game.');
    const b = this.players[seat].board;
    if (b.pending < 0) return fail('You have nothing to set.');
    if (row !== b.pending) return fail('That is not the rack waiting to be set.');
    const rack = b.racks[row];
    if (!Number.isInteger(col) || !freeColumns(b.mosaic, row, rack.c).includes(col)) {
      return fail(`${colourName(rack.c)} cannot go in column ${Number.isInteger(col) ? col + 1 : '?'} of row ${row + 1}.`);
    }
    const colour = rack.c;
    const points = this._setRack(seat, row, col);
    this._act({ type: 'set', seat, colour, row, col, points });
    this._advanceSetting(seat, row + 1);
    if (this.players.every((p) => p.board.pending < 0)) this._finishRound();
    return OK;
  }

  // --- Round end -----------------------------------------------------------

  _finishRound() {
    const rows = [];
    const scores = [];
    for (let seat = 0; seat < this.players.length; seat++) {
      const b = this.players[seat].board;
      // The Lamp counts as a slot, so it is paid for like any other piece.
      const penalty = BREAKAGE_CUM[Math.min(BREAKAGE_SLOTS, b.breakage.length)];
      b.score = Math.max(0, b.score - penalty);
      for (const t of b.breakage) if (t !== LAMP) this.scrap[t]++;
      const breakageCount = b.breakage.length;
      b.breakage = [];
      rows.push({
        placements: this.roundLog[seat],
        penalty,
        breakageCount,
        before: this.roundStartScores[seat] || 0,
        after: b.score,
      });
      scores.push(`${this._name(seat)} ${b.score}`);
    }
    const finished = this.round;
    this.lastRound = cleanRound({ round: finished, rows }, this.players.length);
    this._act({ type: 'round', round: finished });
    this._log(`Round ${finished} scored: ${scores.join(', ')}.`);
    this.roundLog = this.players.map(() => []);

    if (this.players.some((p) => hasFullRow(p.board.mosaic))) {
      this._finishGame('row');
      return;
    }
    this.round = finished + 1;
    this.starter = this.nextStarter ?? this.starter;
    this.nextStarter = null;
    this.poolLamp = true;
    this.roundStartScores = this.players.map((p) => p.board.score);
    this.movesThisRound = 0;
    this.turn = this.starter;
    this.phase = PHASES.DRAFT;
    if (this.fireKilns()) this._log(`${this._name(this.starter)} leads round ${this.round}.`, this.starter);
  }

  /**
   * Refills the kilns from the Bag, four each. When the Bag runs dry the Scrap
   * is shuffled back in; when both are dry the remaining kilns stay short. If
   * nothing at all could be dealt the game ends ('supply'). Returns false in
   * that case.
   */
  fireKilns() {
    const kilns = Array.from({ length: KILNS_FOR[this.players.length] || 0 }, () => []);
    outer:
    for (const kiln of kilns) {
      for (let i = 0; i < KILN_SIZE; i++) {
        if (this.bag.length === 0) {
          if (sum(this.scrap) === 0) break outer;
          const loose = [];
          for (let k = 0; k < COLOURS; k++) for (let j = 0; j < this.scrap[k]; j++) loose.push(k);
          this.bag = shuffle(loose, this.rng);
          this.scrap = zeros();
        }
        kiln.push(this.bag.pop());
      }
    }
    for (const kiln of kilns) kiln.sort((a, b) => a - b);
    this.kilns = kilns;
    if (kilns.every((k) => k.length === 0) && sum(this.pool) === 0) {
      this._finishGame('supply');
      return false;
    }
    return true;
  }

  // --- Game end ------------------------------------------------------------

  _finishGame(reason) {
    const rows = this.players.map((p) => {
      const bonus = endBonus(p.board.mosaic);
      return { id: p.id, base: p.board.score, ...bonus, total: p.board.score + bonus.bonus };
    });
    for (let i = 0; i < rows.length; i++) this.players[i].board.score = rows[i].total;

    const better = (a, b) => a.total > b.total || (a.total === b.total && a.rows > b.rows);
    for (const r of rows) r.rank = 1 + rows.filter((o) => better(o, r)).length;
    const best = rows.filter((r) => r.rank === 1);
    const winners = best.map((r) => r.id);
    // The tiebreak mattered when someone matched the winner's total with fewer rows.
    const topTotal = best[0].total;
    const tiebreak = rows.some((r) => r.total === topTotal && r.rank > 1);

    const standings = [...rows]
      .sort((a, b) => a.rank - b.rank || b.total - a.total)
      .map(({ id, base, rows: nr, cols, sets, bonus, total, rank }) => ({ id, base, rows: nr, cols, sets, bonus, total, rank }));
    this.final = { reason, standings, winners, shared: winners.length > 1, tiebreak };
    for (const w of winners) this.playerById(w).wins++;
    this.phase = PHASES.GAME_OVER;
    this.gamesPlayed++;
    this._act({ type: 'end', round: this.round });
    const names = winners.map((id) => this.playerById(id).name);
    this._log(winners.length > 1 ? `Shared victory: ${names.join(' & ')}.` : `${names[0]} wins.`, null);
  }

  // Owner escape hatch: stops a game that is running. Nothing is tallied, no
  // bonuses are paid and nobody wins.
  endGame() {
    if (this.phase !== PHASES.DRAFT && this.phase !== PHASES.SETTING) return fail('Nothing to end.');
    const rows = this.players.map((p) => ({
      id: p.id, base: p.board.score, rows: 0, cols: 0, sets: 0, bonus: 0, total: p.board.score,
    }));
    for (const r of rows) r.rank = 1 + rows.filter((o) => o.total > r.total).length;
    const standings = [...rows].sort((a, b) => a.rank - b.rank);
    this.final = { reason: 'ended', standings, winners: [], shared: false, tiebreak: false };
    this.endedEarly = true;
    this.phase = PHASES.GAME_OVER;
    for (const p of this.players) p.board.pending = -1;
    this._act({ type: 'end', round: this.round });
    this._log('Game ended early.', null);
    return OK;
  }

  backToLobby() {
    // Seats held for absent players only make sense while a game is on. Back
    // in the lobby they would block the room and let a game start against
    // nobody, so release them.
    this.players = this.players.filter((p) => p.isBot || p.connected !== false);
    this._reassignOwner();
    this.phase = PHASES.LOBBY;
    this._resetTable();
    this.lastAction = null;
    this.lastRound = null;
    this.final = null;
    this.endedEarly = false;
    this.log = [];
    return OK;
  }

  // --- Persistence ---------------------------------------------------------

  // A plain, JSON-safe object: this is the HOST'S snapshot, and it includes
  // the Bag's order and every clientId. publicState() is what leaves the host.
  serialize() {
    return {
      v: STATE_VERSION,
      phase: this.phase,
      config: { ...this.config },
      ownerId: this.ownerId,
      idCounter: this.idCounter,
      botCounter: this.botCounter,
      players: this.players.map((p) => ({
        id: p.id, name: p.name, isBot: p.isBot, botLevel: p.botLevel, connected: p.connected,
        standIn: p.standIn, clientId: p.clientId, wins: p.wins,
        board: {
          score: p.board.score,
          mosaic: p.board.mosaic.slice(),
          racks: p.board.racks.map((r) => ({ c: r.c, n: r.n })),
          breakage: p.board.breakage.slice(),
          pending: p.board.pending,
        },
      })),
      kilns: this.kilns.map((k) => k.slice()),
      pool: this.pool.slice(),
      poolLamp: this.poolLamp,
      bag: this.bag.slice(),
      scrap: this.scrap.slice(),
      round: this.round,
      turn: this.turn,
      starter: this.starter,
      nextStarter: this.nextStarter,
      movesThisRound: this.movesThisRound,
      seq: this.seq,
      roundStartScores: this.roundStartScores.slice(),
      roundLog: this.roundLog.map((l) => l.map((x) => ({ ...x }))),
      lastAction: this.lastAction ? { ...this.lastAction, mix: this.lastAction.mix.slice() } : null,
      lastRound: this.lastRound ? JSON.parse(JSON.stringify(this.lastRound)) : null,
      final: this.final ? JSON.parse(JSON.stringify(this.final)) : null,
      log: this.log.map((e) => ({ ...e })),
      endedEarly: this.endedEarly,
      gamesPlayed: this.gamesPlayed,
    };
  }

  // Copies ONLY the fields serialize() writes, each validated, and falls back
  // to the reset() default for anything malformed. A blanket Object.assign
  // would let a corrupt or stale snapshot overwrite methods or hit the
  // __proto__ setter, and a snapshot that bricks the engine on every reload is
  // worse than one that quietly loses a field.
  //
  // A game in progress is only resumed if it still makes sense (2-4 players,
  // the right number of kilns, exactly twenty of every colour in play).
  // Otherwise the engine falls back to the lobby with the players kept.
  restore(snap) {
    this.reset();
    if (!isPlainObject(snap)) return this;

    this.config = normalizeConfig(snap.config);
    this.players = cleanPlayers(snap.players);
    this.ownerId = cleanOwner(snap.ownerId, this.players);
    let maxId = 0;
    for (const p of this.players) {
      const m = /^P(\d+)$/.exec(p.id);
      if (m) maxId = Math.max(maxId, Number(m[1]));
    }
    this.idCounter = Math.max(count(snap.idCounter), maxId);
    this.botCounter = count(snap.botCounter);
    this.seq = count(snap.seq);
    this.endedEarly = snap.endedEarly === true;
    this.gamesPlayed = count(snap.gamesPlayed);
    this.log = cleanLog(snap.log);
    this.lastAction = cleanAction(snap.lastAction);

    const phase = Object.values(PHASES).includes(snap.phase) ? snap.phase : PHASES.LOBBY;
    const n = this.players.length;

    const kilns = cleanKilns(snap.kilns, n);
    const pool = cleanCounts(snap.pool);
    const scrap = cleanCounts(snap.scrap);
    const bag = cleanBag(snap.bag);
    const live = phase !== PHASES.LOBBY && n >= MIN_PLAYERS && kilns && pool && scrap && bag
      && Number.isInteger(snap.turn) && snap.turn >= 0 && snap.turn < n
      && Number.isInteger(snap.starter) && snap.starter >= 0 && snap.starter < n;

    if (live) {
      this.kilns = kilns;
      this.pool = pool;
      this.scrap = scrap;
      this.bag = bag;
      this.poolLamp = snap.poolLamp === true;
      this.round = Math.max(1, count(snap.round));
      this.turn = snap.turn;
      this.starter = snap.starter;
      this.nextStarter = Number.isInteger(snap.nextStarter) && snap.nextStarter >= 0 && snap.nextStarter < n
        ? snap.nextStarter : null;
      this.movesThisRound = count(snap.movesThisRound);
      this.roundStartScores = this.players.map((_, i) =>
        (Array.isArray(snap.roundStartScores) ? count(snap.roundStartScores[i]) : 0));
      this.roundLog = this.players.map((_, i) =>
        (Array.isArray(snap.roundLog) ? cleanPlacements(snap.roundLog[i]) : []));
      this.lastRound = cleanRound(snap.lastRound, n);
      this.final = cleanFinal(snap.final, this.players);
      this.phase = phase;

      // Conservation: a hundred tiles, twenty of each colour, wherever they are.
      const have = tileCounts(this);
      const intact = have.every((c) => c === PER_COLOUR);
      const needsFinal = phase !== PHASES.GAME_OVER || this.final;
      if (!intact || !needsFinal) this._dropToLobby();
      return this;
    }

    // Lobby (or a game that cannot be resumed): the players stay, the table is clean.
    this._dropToLobby();
    return this;
  }

  _dropToLobby() {
    this.phase = PHASES.LOBBY;
    this._resetTable();
    this.lastAction = null;
    this.lastRound = null;
    this.final = null;
    this.endedEarly = false;
    this.log = [];
  }

  // Everything a device may see: serialize() minus the Bag's order and minus
  // the clientIds (which are the secrets seats are bound to). All of the
  // game's information is public, so there is no per-player view.
  publicState() {
    const s = this.serialize();
    delete s.bag;
    for (const p of s.players) delete p.clientId;
    return {
      ...s,
      bagCounts: this._bagCounts(),
      kilnCount: this.kilns.length,
      currentActors: this.currentActors(),
      protocol: 1,
    };
  }

  _bagCounts() {
    const c = zeros();
    for (const t of this.bag) c[t]++;
    return c;
  }
}
