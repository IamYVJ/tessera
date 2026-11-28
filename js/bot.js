// ============================================================================
// bot.js — The bots. Pure choosers over a public state, plus the driver that
// paces them.
//
// The choosers read a publicState()-shaped object and an rng and return a move.
// They never mutate their input (the Hard level simulates on copies made by
// applyTakePure) and they only ever pick from legalTakes() / freeColumns(), so
// a bot cannot make an illegal move. The driver owns the clock: choosers take
// no time argument and the engine has no timers.
//
// How a bot thinks, in one paragraph: every legal take is scored as
//   value (points if it completes a rack, the pattern progress that earns,
//   or how far it fills a rack) + a small bonus for the Lamp - the Breakage
//   it would cost.
// Easy blurs that, Medium takes the best, Hard also subtracts half of what the
// next player could do with the market it leaves behind.
// ============================================================================

import {
  BREAKAGE_CUM, BREAKAGE_SLOTS, EMPTY, SIZE,
  idx, columnFor, colourCount, colTileCount, rowTileCount, mosaicRowHas, freeColumns,
  scorePlacement, endBonus, isFree, legalTakes, tilesIn, applyTakePure, placementIfFull,
  randInt, botLevelFor,
} from './rules.js';
import { applyGameIntent } from './intents.js';
import { PHASES } from './state.js';

export const BOT_THINK_MS = 900;          // pause before a draft move
export const BOT_ROUND_START_MS = 2200;   // first move of a round after the first: time to read the summary
export const BOT_SET_MS = 500;            // pause per setting choice

function neighbours(mosaic, r, c) {
  let n = 0;
  if (r > 0 && mosaic[idx(r - 1, c)] !== EMPTY) n++;
  if (r < SIZE - 1 && mosaic[idx(r + 1, c)] !== EMPTY) n++;
  if (c > 0 && mosaic[idx(r, c - 1)] !== EMPTY) n++;
  if (c < SIZE - 1 && mosaic[idx(r, c + 1)] !== EMPTY) n++;
  return n;
}

/**
 * Scores one take for the player at `seat`. Returns the pieces so each level
 * can weight them: { gain, potential, fill, lamp, floorCost, endsRow }.
 */
export function evaluateTake(pub, seat, take) {
  const board = pub.players[seat].board;
  const { source, colour: k, dest } = take;
  const n = tilesIn(pub, source, k);
  const mode = pub.config && pub.config.mosaic;
  const tookLamp = source === 'pool' && pub.poolLamp === true;
  const out = { gain: 0, potential: 0, fill: 0, lamp: tookLamp ? 0.8 : 0, floorCost: 0, endsRow: false };

  let placed = 0, existing = 0, cap = 0;
  if (dest !== 'break') {
    cap = dest + 1;
    existing = board.racks[dest].n;
    placed = Math.min(n, cap - existing);
  }
  const over = n - placed + (tookLamp ? 1 : 0);
  const len = board.breakage.length;
  out.floorCost = BREAKAGE_CUM[Math.min(BREAKAGE_SLOTS, len + over)] - BREAKAGE_CUM[Math.min(BREAKAGE_SLOTS, len)];
  if (dest === 'break') return out;

  const have = existing + placed;
  if (have === cap) {
    const sim = placementIfFull(board, dest, k, mode);
    if (sim.broke) {
      out.gain = -cap;
    } else {
      out.gain = sim.points;
      const cAfter = colTileCount(sim.mosaic, sim.col);
      const sAfter = colourCount(sim.mosaic, k);
      const cBefore = cAfter - 1, sBefore = sAfter - 1;
      out.endsRow = rowTileCount(sim.mosaic, dest) === SIZE;
      out.potential = 7 * ((cAfter * cAfter - cBefore * cBefore) / 25)
        + 10 * ((sAfter * sAfter - sBefore * sBefore) / 25)
        + (out.endsRow ? 2 : 0);
    }
    return out;
  }

  // Not complete: how promising is the rack?
  let near = 0;
  if (isFree(pub.config)) {
    for (const c of freeColumns(board.mosaic, dest, k)) near = Math.max(near, neighbours(board.mosaic, dest, c));
  } else {
    near = neighbours(board.mosaic, dest, columnFor(dest, k));
  }
  out.fill = 0.6 * (have / cap) * (1 + near);

  // Will enough of this colour be left to finish the rack this round?
  let left = 0;
  for (let i = 0; i < pub.kilns.length; i++) if (i !== source) left += tilesIn(pub, i, k);
  if (source !== 'pool') left += pub.pool[k] || 0;
  if (left < cap - have) out.fill -= 0.4 * (cap - have);
  return out;
}

function weigh(parts, level) {
  if (level === 'easy') return parts.gain + parts.fill + parts.lamp - 0.5 * parts.floorCost;
  return parts.gain + parts.potential + parts.fill + parts.lamp - parts.floorCost;
}

function bestOf(scored, rng) {
  let best = -Infinity;
  for (const s of scored) if (s.score > best) best = s.score;
  const ties = scored.filter((s) => s.score > best - 1e-9);
  return ties[randInt(rng, ties.length)];
}

// Estimated standing: score now plus what the mosaic would earn at the end.
function standing(player) {
  return player.board.score + endBonus(player.board.mosaic).bonus;
}

/**
 * Picks a draft move for `seat`. Pure: `pub` is not changed.
 * Returns { source, colour, dest } or null if there is no legal take.
 */
export function chooseTake(pub, seat, level, rng) {
  level = botLevelFor(level);
  const takes = legalTakes(pub, seat);
  if (!takes.length) return null;
  const scored = takes.map((take) => {
    const parts = evaluateTake(pub, seat, take);
    return { take, parts, score: weigh(parts, level === 'hard' ? 'medium' : level) };
  });

  if (level === 'easy') {
    if (rng() < 0.25) {
      const racks = takes.filter((t) => t.dest !== 'break');
      if (racks.length) return racks[randInt(rng, racks.length)];
    }
    let best = -Infinity;
    for (const s of scored) if (s.score > best) best = s.score;
    const near = scored.filter((s) => s.score >= best - 2.5);
    return near[randInt(rng, near.length)].take;
  }

  if (level === 'medium') return bestOf(scored, rng).take;

  // Hard: re-rank the best eight by what they leave the next player.
  scored.sort((a, b) => b.score - a.score);
  const mine = standing(pub.players[seat]);
  let leader = -Infinity;
  pub.players.forEach((p, i) => { if (i !== seat) leader = Math.max(leader, standing(p)); });
  const finals = scored.slice(0, 8).map((s) => {
    let score = s.score;
    const next = applyTakePure(pub, seat, s.take);
    if (!next.roundOver) {
      const nextSeat = next.turn;
      let vOpp = -Infinity;
      for (const t of legalTakes(next, nextSeat)) {
        vOpp = Math.max(vOpp, weigh(evaluateTake(next, nextSeat, t), 'medium'));
      }
      if (vOpp > -Infinity) score -= 0.5 * vOpp;
    }
    if (s.parts.endsRow) {
      if (leader - mine > 12) score -= 6;
      else if (mine >= leader) score += 2;
    }
    return { take: s.take, score };
  });
  return bestOf(finals, rng).take;
}

/**
 * Free mosaic: picks the column for `seat`'s pending rack. Returns a column
 * index, or null if nothing is pending.
 */
export function chooseColumn(pub, seat, row, level, rng) {
  level = botLevelFor(level);
  const board = pub.players[seat].board;
  const rack = board.racks[row];
  if (!rack || rack.n === 0) return null;
  const k = rack.c;
  const cols = freeColumns(board.mosaic, row, k);
  if (!cols.length) return null;
  if (level === 'easy') return cols[randInt(rng, cols.length)];

  let bestCol = cols[0], best = -Infinity;
  for (const c of cols) {
    const m = board.mosaic.slice();
    m[idx(row, c)] = k;
    const cAfter = colTileCount(m, c);
    const delta = (cAfter * cAfter - (cAfter - 1) * (cAfter - 1)) / 25;
    let placeable = 0;
    for (let r = 0; r < SIZE; r++) {
      if (r !== row && !mosaicRowHas(m, r, k) && freeColumns(m, r, k).length > 0) placeable++;
    }
    const v = scorePlacement(m, row, c).points + 7 * delta + 0.5 * placeable;
    if (v > best + 1e-9) { best = v; bestCol = c; }
  }
  return bestCol;
}

// --- Driver --------------------------------------------------------------------

/**
 * Paces the bots. `tick(engine, now)` is called on a short interval by the
 * tab that runs the engine; it acts for the first bot that is an actor, once
 * its pause has elapsed. The clock is a parameter so tests drive it by hand.
 *
 * The pause in progress is deliberately not serialized: a reload rebuilds it
 * from the engine's own state, so the worst a refresh mid-pause costs is that
 * the bot thinks again.
 */
export function createBotDriver({ rng = Math.random, thinkMs = BOT_THINK_MS, roundStartMs = BOT_ROUND_START_MS, setMs = BOT_SET_MS } = {}) {
  let pending = null;

  function target(engine) {
    if (!engine || (engine.phase !== PHASES.DRAFT && engine.phase !== PHASES.SETTING)) return null;
    for (const id of engine.currentActors()) {
      const p = engine.playerById(id);
      if (p && p.isBot) return { player: p, key: `${engine.seq}:${p.id}:${engine.phase}` };
    }
    return null;
  }

  function delayFor(engine) {
    if (engine.phase === PHASES.SETTING) return setMs;
    return engine.movesThisRound === 0 && engine.round > 1 ? roundStartMs : thinkMs;
  }

  function act(engine, player) {
    const seat = engine.seatOf(player.id);
    const pub = engine.publicState();
    if (engine.phase === PHASES.DRAFT) {
      let take = null;
      try { take = chooseTake(pub, seat, player.botLevel, rng); } catch (err) { console.warn('[bot] chooseTake threw', err); }
      if (!take) take = engine.legalTakes()[0] || null;
      if (!take) return false;
      const { result } = applyGameIntent(engine, player.id, { type: 'take', ...take });
      if (result && result.ok) return true;
      console.warn('[bot] take refused:', result && result.error);
      return false;
    }
    const row = player.board.pending;
    let col = null;
    try { col = chooseColumn(pub, seat, row, player.botLevel, rng); } catch (err) { console.warn('[bot] chooseColumn threw', err); }
    if (col === null) {
      const rack = player.board.racks[row];
      col = rack ? (freeColumns(player.board.mosaic, row, rack.c)[0] ?? null) : null;
    }
    if (col === null) return false;
    const { result } = applyGameIntent(engine, player.id, { type: 'setTile', row, col });
    if (result && result.ok) return true;
    console.warn('[bot] setTile refused:', result && result.error);
    return false;
  }

  return {
    /** @returns true if the engine changed and the caller should re-render. */
    tick(engine, now = Date.now()) {
      const t = target(engine);
      if (!t) { pending = null; return false; }
      if (!pending || pending.key !== t.key) pending = { key: t.key, dueAt: now + delayFor(engine), acted: false };
      if (pending.acted || now < pending.dueAt) return false;
      // Set before acting: whatever happens below (a refusal, a throw) this
      // turn gets exactly one attempt, so an unsatisfiable bot costs one tick
      // rather than spinning forever.
      pending.acted = true;
      return act(engine, t.player);
    },

    /** True while a bot is waiting out its pause: the UI's "thinking" cue. */
    isThinking(engine, now = Date.now()) {
      const t = target(engine);
      if (!t) return false;
      // The key has to be checked, not just the deadline: a pending left over
      // from the PREVIOUS bot turn is already past its due time.
      return !pending || pending.key !== t.key || now < pending.dueAt;
    },

    /** Forget the pause in progress. For a host that has just taken over. */
    reset() { pending = null; },
  };
}
