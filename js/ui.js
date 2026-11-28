// ============================================================================
// ui.js — Rendering. Builds fresh DOM from `app` on every draw and PATCHES it
// into #app (util.patch), so focused inputs, scroll positions and a running
// animation survive. Nothing here mutates the engine: every click is handed to
// the controller (main.js) through `I`, the intents object.
//
// `app` is the controller's state; the pieces this file reads:
//   app.screen  'home' | 'lobby' | 'game'      app.mode  'hotseat'|'bots'|'p2p'
//   app.pub     the engine's public state (null on home)
//   app.me      { id (a playerId), name, isHost, isOwner }
//   app.net / app.code / app.notice / app.thinking / app.copied / app.joinCode
//   app.ui      local-only view state: sel, sheet, seenRound, expanded, logOpen,
//               newBotLevel. Never sent anywhere.
//
// Colour is never the only cue: every tile has a glyph, a name or a label.
// ============================================================================

import { el, patch } from './util.js';
import { tileEl, slotEl, lampEl } from './tiles.js';
import { howToPlay } from './howto.js';
import {
  COLOURS, LAMP, EMPTY, SIZE, BREAKAGE, BREAKAGE_CUM, KILNS_FOR, MIN_PLAYERS, MAX_PLAYERS,
  BOT_LEVELS, DEFAULT_BOT_LEVEL, colourAt, freeColumns, tilesIn, rackRefusal,
  placementIfFull, previewRound, isFree, previewsOn, idx, colourName,
} from './rules.js';

// What the connection is doing, in the player's words.
const NET_TEXT = Object.freeze({
  opening: 'Opening the room…',
  waiting: 'Waiting for players to join…',
  dialling: 'Looking for that game…',
  retrying: 'Connection dropped. Trying again…',
  broker: 'Matchmaking is unreachable. A game already under way is unaffected.',
  lost: 'Connection lost. Go back home and try the code again.',
});

const MODE_NAME = { hotseat: 'Pass & play', bots: 'Against bots', p2p: 'Online' };

// --- Small helpers -------------------------------------------------------------

export function levelName(id) {
  return (BOT_LEVELS.find((l) => l.id === id) || BOT_LEVELS[1]).name;
}

function playerOf(pub, id) { return pub.players.find((p) => p.id === id) || null; }
function seatOf(pub, id) { return pub.players.findIndex((p) => p.id === id); }

/** Which player's board the "Your board" area shows, and whether it is really "you". */
export function viewedPlayer(app) {
  const pub = app.pub;
  if (!pub || !pub.players.length) return null;
  if (app.mode === 'hotseat') {
    const actors = pub.currentActors || [];
    const id = actors.find((a) => {
      const p = playerOf(pub, a);
      return p && !p.isBot;
    }) || app.ui.lastViewed;
    return playerOf(pub, id) || pub.players.find((p) => !p.isBot) || pub.players[0];
  }
  return playerOf(pub, app.me.id) || pub.players[0];
}

function netLine(app) {
  if (app.mode !== 'p2p') return null;
  const text = NET_TEXT[app.net];
  if (!text) return null;
  return el('p', { class: `net-line is-${app.net}`, role: 'status' }, text);
}

function seg(options, value, onPick, { ro = false, label = '' } = {}) {
  return el('div', { class: 'seg', role: 'group', 'aria-label': label || null, 'data-ro': ro },
    options.map(([v, text]) => el('button', {
      type: 'button', 'aria-pressed': String(v === value), disabled: ro && v !== value ? true : null,
      onClick: () => { if (!ro && v !== value) onPick(v); },
    }, text)));
}

function noticeBar(app, I) {
  if (!app.notice) return null;
  return el('div', { class: 'notice', role: 'alert' },
    el('span', {}, app.notice),
    el('button', { type: 'button', 'aria-label': 'Dismiss', onClick: I.dismissNotice }, '×'));
}

// --- Home --------------------------------------------------------------------------

function fiveTiles() {
  return el('div', { class: 'rule', 'aria-hidden': 'true' },
    [0, 1, 2, 3, 4].map((c) => tileEl(c)));
}

function homeScreen(app, I) {
  return el('main', { class: 'shell', 'data-k': 'home' },
    el('header', { class: 'hero' },
      el('span', { class: 'eyebrow' }, 'Draft · Set · Score'),
      el('h1', { class: 'display title' }, 'Tessera'),
      fiveTiles(),
      el('p', { class: 'lede' },
        'Draft coloured tiles from the kilns, set them into your mosaic, and score the patterns you build. Two to four players.')),
    noticeBar(app, I),
    el('div', { class: 'panel' },
      el('label', { class: 'panel-title', for: 'my-name' }, 'Your name'),
      el('input', {
        id: 'my-name', class: 'field name', type: 'text', maxlength: 16, autocomplete: 'nickname',
        placeholder: 'Player', value: app.me.name || '',
        onInput: (e) => I.setMyName(e.target.value),
      })),
    el('section', { class: 'modes' },
      el('div', { class: 'panel mode' },
        el('h3', {}, 'Pass & play'),
        el('p', {}, 'Two to four people sharing this screen. Each turn shows the player on the move.'),
        el('button', { type: 'button', class: 'btn primary', onClick: I.startHotseat }, 'Pass & play')),
      el('div', { class: 'panel mode' },
        el('h3', {}, 'Against bots'),
        el('p', {}, 'You and up to three bots, at Easy, Medium or Hard.'),
        el('button', { type: 'button', class: 'btn primary', onClick: I.startBots }, 'Play bots')),
      el('div', { class: 'panel mode' },
        el('h3', {}, 'Online'),
        el('p', {}, 'Host a game and share the four-letter code, or join a friend’s. No accounts, no server.'),
        el('button', { type: 'button', class: 'btn primary', onClick: I.startP2P }, 'Host a game'),
        el('hr', { class: 'hair' }),
        el('label', { class: 'eyebrow', for: 'join-code' }, 'Join with a code'),
        el('input', {
          id: 'join-code', class: 'field code', type: 'text', maxlength: 4, autocomplete: 'off',
          autocapitalize: 'characters', spellcheck: 'false', placeholder: 'ABCD', value: app.joinCode || '',
          'aria-label': 'Room code',
          onInput: (e) => I.setJoinCode(e.target.value),
          onKeydown: (e) => { if (e.key === 'Enter') I.joinRoom(app.joinCode); },
        }),
        el('button', {
          id: 'join-game', type: 'button', class: 'btn', onClick: () => I.joinRoom(app.joinCode),
        }, 'Join'))),
    el('button', { type: 'button', class: 'linkbtn', onClick: () => I.openSheet('how') }, 'How to play'));
}

// --- Lobby -------------------------------------------------------------------------

function seatRow(app, I, p, i) {
  const pub = app.pub;
  const canEditName = app.mode === 'p2p' ? p.id === app.me.id : !p.isBot;
  const lobbyOwner = app.me.isOwner;
  const draft = app.nameDrafts[p.id];
  const nameNode = canEditName
    ? el('input', {
      id: `name-${p.id}`, class: 'field name nm', type: 'text', maxlength: 16,
      'aria-label': `Name for seat ${i + 1}`, value: draft !== undefined ? draft : p.name,
      onInput: (e) => I.setPlayerName(p.id, e.target.value),
      onChange: () => I.commitPlayerName(p.id),
      onBlur: () => I.commitPlayerName(p.id),
      onKeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
    })
    : el('span', { class: 'nm' }, p.name);
  const ctl = [];
  if (p.isBot) {
    ctl.push(seg(BOT_LEVELS.map((l) => [l.id, l.name]), p.botLevel || DEFAULT_BOT_LEVEL,
      (level) => I.send({ type: 'setBotLevel', playerId: p.id, level }),
      { ro: !lobbyOwner, label: `Level for ${p.name}` }));
  }
  if (lobbyOwner) {
    ctl.push(
      el('button', {
        type: 'button', class: 'iconbtn', 'aria-label': `Move ${p.name} up`, disabled: i === 0 ? true : null,
        onClick: () => I.send({ type: 'moveSeat', playerId: p.id, dir: -1 }),
      }, '▲'),
      el('button', {
        type: 'button', class: 'iconbtn', 'aria-label': `Move ${p.name} down`,
        disabled: i === pub.players.length - 1 ? true : null,
        onClick: () => I.send({ type: 'moveSeat', playerId: p.id, dir: 1 }),
      }, '▼'));
    if (p.id !== pub.ownerId) {
      ctl.push(el('button', {
        type: 'button', class: 'iconbtn', 'aria-label': `Remove ${p.name}`,
        onClick: () => I.send({ type: 'removePlayer', playerId: p.id }),
      }, '✕'));
    }
  }
  return el('div', { class: 'seat', 'data-k': `seat-${p.id}` },
    el('span', { class: 'no' }, String(i + 1)),
    nameNode,
    p.isBot ? el('span', { class: 'tag' }, 'bot') : null,
    p.id === pub.ownerId && app.mode === 'p2p' ? el('span', { class: 'tag' }, 'host') : null,
    p.connected === false && !p.isBot ? el('span', { class: 'tag away' }, 'away') : null,
    el('div', { class: 'ctl' }, ctl));
}

function lobbyScreen(app, I) {
  const pub = app.pub;
  const owner = app.me.isOwner;
  const n = pub.players.length;
  const away = pub.players.find((p) => !p.isBot && p.connected === false);
  let why = '';
  if (!owner) why = 'Waiting for the host to start.';
  else if (n < MIN_PLAYERS) why = 'Add at least one more player.';
  else if (away) why = `Waiting for ${away.name} to reconnect.`;
  const cfg = pub.config;

  const room = app.mode === 'p2p' && app.code
    ? el('section', { class: 'panel' },
      el('h2', { class: 'panel-title' }, 'Room'),
      el('div', { class: 'row between' },
        el('span', { class: 'code-chip' }, el('span', { class: 'eyebrow' }, 'Code'),
          el('b', { 'aria-label': `Room code ${[...app.code].join(' ')}` }, app.code)),
        el('div', { class: 'row' },
          app.me.isHost ? el('button', { type: 'button', class: 'btn sm', onClick: I.copyCode },
            app.copied === 'code' ? 'Copied' : 'Copy code') : null,
          app.me.isHost ? el('button', { type: 'button', class: 'btn sm', onClick: I.copyLink },
            app.copied === 'link' ? 'Copied' : 'Copy link') : null)),
      netLine(app))
    : null;

  const seatsPanel = el('section', { class: 'panel' },
    el('h2', { class: 'panel-title' }, `Seats (${n} of ${MAX_PLAYERS})`),
    el('div', {}, pub.players.map((p, i) => seatRow(app, I, p, i))),
    owner ? el('div', { class: 'row' },
      app.mode !== 'p2p' ? el('button', {
        type: 'button', class: 'btn sm', disabled: n >= MAX_PLAYERS ? true : null, onClick: I.addLocalHuman,
      }, '+ Player') : null,
      el('button', {
        type: 'button', class: 'btn sm', disabled: n >= MAX_PLAYERS ? true : null,
        onClick: () => I.send({ type: 'addBot', level: app.ui.newBotLevel }),
      }, '+ Bot'),
      seg(BOT_LEVELS.map((l) => [l.id, l.name]), app.ui.newBotLevel, (v) => I.setNewBotLevel(v), { label: 'Level for a new bot' }),
      el('button', {
        type: 'button', class: 'btn sm ghost', disabled: n < 2 ? true : null,
        onClick: () => I.send({ type: 'shuffleSeats' }),
      }, 'Shuffle')) : null,
    el('p', { class: 'lede small' },
      `Seat order is turn order. The leader of round one is chosen at random. ${n} players means ${KILNS_FOR[n] || '5 to 9'} kilns.`));

  const settings = el('section', { class: 'panel' },
    el('h2', { class: 'panel-title' }, 'Settings'),
    el('div', { class: 'setting' },
      el('span', { class: 'name' }, 'Mosaic'),
      seg([['patterned', 'Patterned'], ['free', 'Free']], cfg.mosaic,
        (v) => I.send({ type: 'setConfig', config: { mosaic: v } }), { ro: !owner, label: 'Mosaic' }),
      el('span', { class: 'desc' }, cfg.mosaic === 'free'
        ? 'Free: you choose the column when a rack is set. A colour can appear once per row and once per column.'
        : 'Patterned: each colour has its own place in every row, so a full rack sets itself.')),
    el('div', { class: 'setting' },
      el('span', { class: 'name' }, 'Previews'),
      seg([['on', 'On'], ['off', 'Off']], cfg.previews ? 'on' : 'off',
        (v) => I.send({ type: 'setConfig', config: { previews: v === 'on' } }), { ro: !owner, label: 'Previews' }),
      el('span', { class: 'desc' }, 'Shows what a rack would score and what the round is worth so far. Only changes what is drawn.')));

  return el('main', { class: 'shell', 'data-k': 'lobby' },
    el('header', { class: 'row between' },
      el('div', { class: 'stack' },
        el('span', { class: 'eyebrow' }, MODE_NAME[app.mode] || 'Lobby'),
        el('h1', { class: 'display h2' }, 'Game setup')),
      el('button', { type: 'button', class: 'btn sm ghost', onClick: I.goHome }, 'Leave')),
    noticeBar(app, I),
    room,
    seatsPanel,
    settings,
    el('button', { type: 'button', class: 'linkbtn', onClick: () => I.openSheet('how') }, 'How to play'),
    el('div', { class: 'startbar' },
      why ? el('p', { class: 'why', role: 'status' }, why) : null,
      el('button', {
        type: 'button', class: 'btn primary big', disabled: why ? true : null,
        onClick: () => I.send({ type: 'startGame' }),
      }, 'Start game')));
}

// --- Board pieces ------------------------------------------------------------------

function holdsLamp(pub, seat) {
  return pub.nextStarter === seat || pub.players[seat].board.breakage.includes(LAMP);
}

// The mosaic: 25 cells. `legal` is a Set of columns in the pending row when the
// player is choosing a column (free mosaic), otherwise null.
function mosaicEl(app, I, player, { legal = null, pendingRow = -1, interactive = false, fresh = null } = {}) {
  const pub = app.pub;
  const free = isFree(pub.config);
  const board = player.board;
  const cells = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const v = board.mosaic[idx(r, c)];
      const pos = `Row ${r + 1}, column ${c + 1}`;
      let node;
      if (v !== EMPTY) {
        const isFresh = fresh && fresh.has(`${r}:${c}`);
        node = tileEl(v, {
          label: `${pos}: ${colourName(v)}`,
          cls: isFresh ? 'pop' : '',
          key: isFresh ? `pop-${pub.seq}-${r}-${c}` : null,
        });
        if (isFresh) node.style.setProperty('--i', String(fresh.get(`${r}:${c}`)));
      } else if (interactive && legal && r === pendingRow && legal.has(c)) {
        const k = board.racks[r].c;
        node = el('button', {
          type: 'button', class: 'cellbtn', 'data-row': r, 'data-col': c,
          'aria-label': `Set ${colourName(k)} at row ${r + 1}, column ${c + 1}`,
          onClick: () => I.send({ type: 'setTile', row: r, col: c, playerId: player.id }),
        }, tileEl(k, { ghost: true }));
      } else if (!free) {
        node = tileEl(colourAt(r, c), { ghost: true, label: `${pos}: empty (${colourName(colourAt(r, c))})` });
      } else {
        node = el('span', { class: 'tile slot', role: 'img', 'aria-label': `${pos}: empty` });
      }
      cells.push(node);
    }
  }
  return el('div', { class: `mosaic${free ? ' free' : ''}`, role: 'group', 'aria-label': `${player.name}’s mosaic` }, cells);
}

// One rack: r+1 slots, filled from the mosaic side (the right).
function rackEl(app, I, player, r, sel, canAct) {
  const pub = app.pub;
  const board = player.board;
  const rack = board.racks[r];
  const cap = r + 1;
  const slots = [];
  const fresh = pub.lastAction && pub.lastAction.type === 'take' && pub.lastAction.seat === seatOf(pub, player.id)
    && pub.lastAction.dest === r ? pub.lastAction.placed : 0;
  for (let i = 0; i < cap; i++) {
    const filled = i >= cap - rack.n;
    if (filled) {
      const isNew = fresh > 0 && i >= cap - rack.n && i < cap - rack.n + fresh && rack.n >= fresh;
      slots.push(tileEl(rack.c, isNew ? { cls: 'set', key: `t${pub.seq}-${r}-${i}` } : {}));
    } else slots.push(slotEl());
  }
  const holds = rack.n ? `holds ${rack.n}: ${rack.n} ${colourName(rack.c)}` : 'empty';
  let label = `Rack ${r + 1}, ${holds}.`;
  let preview = null;
  let cls = 'rack';
  let reason = null;

  if (sel && canAct) {
    const n = tilesIn(pub, sel.source, sel.colour);
    reason = rackRefusal(board, r, sel.colour);
    if (reason) {
      cls += ' no';
      label += ` ${reason}`;
    } else {
      const placed = Math.min(n, cap - rack.n);
      const broke = n - placed;
      const completes = rack.n + placed === cap;
      const bits = [];
      if (completes && previewsOn(pub.config)) {
        const sim = placementIfFull(board, r, sel.colour, pub.config.mosaic);
        bits.push(sim.broke ? 'no free column' : `+${sim.points}`);
        if (sim.broke) cls += ' warn';
      } else bits.push(`${rack.n + placed}/${cap}`);
      if (broke > 0) bits.push(`${broke} breaks`);
      preview = bits.join(' · ');
      label += ` Place ${placed} here${broke ? `, ${broke} breaks` : ''}.`;
      cls += ' ok';
    }
  }

  const inner = [
    el('span', { class: 'rack-no', 'aria-hidden': 'true' }, String(r + 1)),
    el('span', { class: 'rack-slots' }, slots),
    preview ? el('span', { class: 'rack-prev' }, preview) : null,
  ];
  if (sel && canAct) {
    return el('button', {
      type: 'button', class: cls, 'data-rack': r, 'aria-label': label, 'aria-disabled': reason ? 'true' : null,
      title: reason || null,
      onClick: () => { if (!reason) I.chooseDest(r); },
    }, inner);
  }
  return el('div', { class: cls, 'data-rack': r, role: 'group', 'aria-label': label }, inner);
}

function breakageEl(app, I, player, sel, canAct) {
  const pub = app.pub;
  const b = player.board;
  const fresh = pub.lastAction && pub.lastAction.type === 'take' && pub.lastAction.seat === seatOf(pub, player.id)
    ? pub.lastAction : null;
  const slots = BREAKAGE.map((pen, i) => {
    const code = b.breakage[i];
    const isNew = fresh && code !== undefined && i >= b.breakage.length - (fresh.broke + (fresh.tookLamp ? 1 : 0));
    return el('span', { class: 'bslot', 'data-k': `b${i}-${code === undefined ? 'x' : code}-${isNew ? pub.seq : 0}` },
      code === undefined ? slotEl() : (code === LAMP ? lampEl({ label: true }) : tileEl(code, isNew ? { cls: 'set' } : {})),
      el('span', { class: 'bpen', 'aria-hidden': 'true' }, `−${pen}`));
  });
  const owed = BREAKAGE_CUM[Math.min(7, b.breakage.length)];
  let label = `Breakage, ${b.breakage.length} of 7 filled, costs ${owed}.`;
  let preview = null;
  if (sel && canAct) {
    const n = tilesIn(pub, sel.source, sel.colour);
    const lamp = sel.source === 'pool' && pub.poolLamp ? 1 : 0;
    const cost = BREAKAGE_CUM[Math.min(7, b.breakage.length + n + lamp)] - owed;
    preview = `All ${n} to Breakage: −${cost}`;
    label += ` Put all ${n} ${colourName(sel.colour)} here: minus ${cost}.`;
    return el('button', {
      type: 'button', class: 'breakage ok', 'data-rack': 'break', 'aria-label': label, onClick: () => I.chooseDest('break'),
    }, el('span', { class: 'bslots' }, slots), el('span', { class: 'rack-prev' }, preview));
  }
  return el('div', { class: 'breakage', role: 'group', 'aria-label': label },
    el('span', { class: 'bslots' }, slots),
    owed ? el('span', { class: 'rack-prev' }, `−${owed}`) : null);
}

// A full board: header, racks + mosaic, Breakage, and the "this round" line.
function boardEl(app, I, player, { you = false, sel = null, canAct = false, readonly = false } = {}) {
  const pub = app.pub;
  const seat = seatOf(pub, player.id);
  const b = player.board;
  const settingMine = pub.phase === 'setting' && b.pending >= 0 && canAct;
  let legal = null;
  if (settingMine) legal = new Set(freeColumns(b.mosaic, b.pending, b.racks[b.pending].c));

  // Cells placed by the round that just ended pop in, staggered.
  let fresh = null;
  if (pub.lastAction && pub.lastAction.type === 'round' && pub.lastRound && app.ui.freshSeq === pub.lastAction.seq) {
    const rows = pub.lastRound.rows[seat];
    if (rows) {
      fresh = new Map();
      rows.placements.forEach((pl, i) => { if (!pl.broke) fresh.set(`${pl.row}:${pl.col}`, i); });
    }
  }
  if (pub.lastAction && pub.lastAction.type === 'set' && pub.lastAction.seat === seat && app.ui.freshSeq === pub.lastAction.seq) {
    fresh = new Map([[`${pub.lastAction.row}:${pub.lastAction.col}`, 0]]);
  }

  const racks = [];
  for (let r = 0; r < SIZE; r++) {
    const node = rackEl(app, I, player, r, sel, canAct && !readonly);
    if (settingMine && b.pending === r) node.className += ' pulse';
    racks.push(node);
  }

  let line = null;
  if (previewsOn(pub.config) && pub.phase === 'draft') {
    const pr = previewRound(b, pub.config.mosaic);
    if (pr.gain || pr.penalty || pr.broken) {
      line = el('p', { class: 'preview-line', 'data-k': `pv-${you ? 'y' : player.id}` },
        'This round: ',
        el('b', {}, `+${pr.gain}`), ' ',
        el('b', { class: 'minus' }, `−${pr.penalty}`),
        pr.broken ? el('span', { class: 'muted' }, ` (${pr.broken} tiles find no column)`) : null);
    }
  }

  const banner = settingMine
    ? el('p', { class: 'set-banner', role: 'status' },
      `Set your ${colourName(b.racks[b.pending].c)} tile: pick a column in row ${b.pending + 1}.`)
    : null;

  return el('section', {
    class: `board${you ? ' you' : ''}${readonly ? ' readonly' : ''}`,
    'aria-label': `${player.name}’s board, score ${b.score}`,
  },
  el('header', { class: 'board-head' },
    el('h2', { class: 'board-name' }, you && app.mode !== 'hotseat' ? 'Your board' : `${player.name}’s board`),
    holdsLamp(pub, seat) ? el('span', { class: 'lamp-badge', title: 'Leads next round' }, lampEl({ label: false }), el('span', { class: 'sr-only' }, 'Has the Lamp')) : null,
    player.isBot ? el('span', { class: 'tag' }, 'bot') : null,
    el('span', { class: 'score', 'data-k': `score-${player.id}-${b.score}` }, String(b.score))),
  banner,
  el('div', { class: 'board-grid' },
    el('div', { class: 'racks', role: 'group', 'aria-label': 'Racks' }, racks),
    mosaicEl(app, I, player, { legal, pendingRow: b.pending, interactive: settingMine && !readonly, fresh })),
  el('div', { class: 'break-row' }, el('span', { class: 'eyebrow' }, 'Breakage'), breakageEl(app, I, player, sel, canAct && !readonly)),
  line);
}

// A compact opponent card.
function opponentEl(app, I, player) {
  const pub = app.pub;
  const seat = seatOf(pub, player.id);
  const b = player.board;
  const active = (pub.currentActors || []).includes(player.id);
  const open = !!app.ui.expanded[player.id];
  const rows = [];
  for (let r = 0; r < SIZE; r++) {
    rows.push(el('span', {
      class: 'rbar', 'data-c': b.racks[r].n ? b.racks[r].c : null,
      style: `--p:${b.racks[r].n / (r + 1)}; width:${(r + 1) * 14}%`,
      title: b.racks[r].n ? `Rack ${r + 1}: ${b.racks[r].n} ${colourName(b.racks[r].c)}` : `Rack ${r + 1}: empty`,
    }));
  }
  const mini = b.mosaic.map((v) => el('span', { class: 'tile mini', 'data-c': v === EMPTY ? null : v, 'data-e': v === EMPTY ? '1' : null }));
  const owed = BREAKAGE_CUM[Math.min(7, b.breakage.length)];
  const summary = `${player.name}${player.isBot ? ' (bot)' : ''}, score ${b.score}, `
    + `${b.mosaic.filter((v) => v !== EMPTY).length} tiles on the mosaic, ${b.racks.filter((r) => r.n).length} racks started`
    + `${owed ? `, ${owed} points of breakage` : ''}${holdsLamp(pub, seat) ? ', has the Lamp' : ''}${active ? ', on the move' : ''}.`;
  return el('div', { class: `opp${active ? ' active' : ''}`, 'data-k': `opp-${player.id}` },
    el('button', {
      type: 'button', class: 'opp-head', 'aria-expanded': String(open), 'aria-label': summary,
      onClick: () => I.toggleOpponent(player.id),
    },
    el('span', { class: 'opp-name' }, player.name),
    player.isBot ? el('span', { class: 'tag' }, 'bot') : null,
    player.connected === false && !player.isBot ? el('span', { class: 'tag away' }, 'away') : null,
    player.standIn ? el('span', { class: 'tag' }, 'stand-in') : null,
    holdsLamp(pub, seat) ? lampEl({ label: false }) : null,
    el('span', { class: 'score sm' }, String(b.score))),
    el('div', { class: 'opp-body', 'aria-hidden': 'true' },
      el('div', { class: 'mini-mosaic' }, mini),
      el('div', { class: 'rbars' }, rows),
      el('span', { class: 'pips' }, owed ? `−${owed}` : '', ' ', b.breakage.map((v) => (v === LAMP ? '◆' : '•')).join(''))),
    open && window.innerWidth >= 1024
      ? el('div', { class: 'opp-full' }, boardEl(app, I, player, { readonly: true }))
      : null);
}

// --- The market ----------------------------------------------------------------------

function groupBtn(app, I, { source, colour, n, others }, sel, canAct) {
  const isSel = !!sel && sel.source === source && sel.colour === colour;
  const dimmed = !!sel && sel.source === source && sel.colour !== colour;
  const name = colourName(colour);
  let label;
  if (source === 'pool') {
    label = `Pool: ${n} ${name}. Take all ${name}${app.pub.poolLamp ? ' and the Lamp' : ''}.`;
  } else {
    label = `Kiln ${source + 1}: ${n} ${name}. Take all ${name}`;
    label += others.length ? `; ${others.join(' and ')} goes to the Pool.` : '.';
  }
  const tiles = [];
  for (let i = 0; i < n; i++) tiles.push(tileEl(colour));
  return el('button', {
    type: 'button',
    class: `group${isSel ? ' sel' : ''}${dimmed ? ' dim' : ''}${n > 2 ? ' wide' : ''}`,
    'data-src': source, 'data-colour': colour, 'aria-label': label, 'aria-pressed': String(isSel),
    'aria-disabled': canAct ? null : 'true',
    onClick: () => { if (canAct) I.select({ source, colour }); },
  }, tiles, source === 'pool' && n > 1 ? el('span', { class: 'times', 'aria-hidden': 'true' }, `×${n}`) : null);
}

function kilnEl(app, I, i, K, sel, canAct) {
  const pub = app.pub;
  const tiles = pub.kilns[i] || [];
  const groups = [];
  for (let c = 0; c < COLOURS; c++) {
    const n = tiles.filter((t) => t === c).length;
    if (!n) continue;
    const others = [];
    for (let k = 0; k < COLOURS; k++) {
      const m = tiles.filter((t) => t === k).length;
      if (k !== c && m) others.push(`${m} ${colourName(k)}`);
    }
    groups.push(groupBtn(app, I, { source: i, colour: c, n, others }, sel, canAct));
  }
  const caption = sel && sel.source === i && tiles.some((t) => t !== sel.colour)
    ? el('span', { class: 'caption' }, '→ Pool') : null;
  return el('div', {
    class: `kiln${tiles.length ? '' : ' empty'}`, role: 'group',
    'aria-label': tiles.length ? `Kiln ${i + 1}` : `Kiln ${i + 1}: empty`,
    style: `--a:${(i / K) * 360}deg`,
  }, el('span', { class: 'kiln-no', 'aria-hidden': 'true' }, String(i + 1)), groups, caption);
}

function marketEl(app, I, sel, canAct) {
  const pub = app.pub;
  const K = pub.kilns.length;
  const kilns = [];
  for (let i = 0; i < K; i++) kilns.push(kilnEl(app, I, i, K, sel, canAct));
  const poolGroups = [];
  if (pub.poolLamp) poolGroups.push(el('span', { class: 'pool-lamp' }, lampEl()));
  for (let c = 0; c < COLOURS; c++) {
    if (pub.pool[c]) poolGroups.push(groupBtn(app, I, { source: 'pool', colour: c, n: pub.pool[c], others: [] }, sel, canAct));
  }
  const empty = !poolGroups.length;
  const bag = pub.bagCounts.reduce((a, b) => a + b, 0);
  const scrap = pub.scrap.reduce((a, b) => a + b, 0);
  const counts = (arr) => arr.map((n, c) => `${colourName(c)} ${n}`).join(', ');
  const R = K <= 5 ? 190 : K <= 7 ? 215 : 235;
  return el('section', { class: 'market', 'aria-label': 'The market', 'data-k': 'market' },
    el('div', { class: 'kilns', style: `--R:${R}px; --K:${K}` },
      kilns,
      el('div', { class: 'pool', role: 'group', 'aria-label': 'The Pool' },
        el('span', { class: 'eyebrow' }, 'Pool'),
        el('div', { class: 'pool-tiles' }, poolGroups, empty ? el('span', { class: 'muted small' }, 'empty') : null))),
    el('p', { class: 'supply mono', title: `Bag: ${counts(pub.bagCounts)}. Scrap: ${counts(pub.scrap)}.` },
      `Bag ${bag} · Scrap ${scrap}`));
}

// --- Final standings ---------------------------------------------------------------------

function finalEl(app, I) {
  const pub = app.pub;
  const f = pub.final;
  if (!f) return null;
  const rows = f.standings.map((s) => {
    const p = playerOf(pub, s.id);
    return el('tr', { class: f.winners.includes(s.id) ? 'win' : '' },
      el('td', {}, p ? p.name : '?'),
      el('td', {}, String(s.base)),
      el('td', {}, f.reason === 'ended' ? '–' : `${s.rows} × 2`),
      el('td', {}, f.reason === 'ended' ? '–' : `${s.cols} × 7`),
      el('td', {}, f.reason === 'ended' ? '–' : `${s.sets} × 10`),
      el('td', { class: 'total' }, String(s.total)));
  });
  let headline;
  if (f.reason === 'ended') headline = 'Ended early: no winner';
  else if (f.shared) headline = `Shared victory: ${f.winners.map((id) => playerOf(pub, id).name).join(' & ')}`;
  else headline = `${playerOf(pub, f.winners[0]).name} wins`;
  const note = f.reason === 'supply' ? 'The tiles ran out.' : f.reason === 'row' ? 'A mosaic row was completed.' : '';
  return el('section', { class: 'final panel', 'data-k': 'final', 'aria-label': 'Final standings' },
    el('h2', { class: 'panel-title' }, 'Final standings'),
    el('p', { class: 'display h2 winner', role: 'status' }, headline),
    el('div', { class: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {},
        ['Player', 'Score', 'Rows', 'Columns', 'Sets', 'Total'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, rows))),
    f.tiebreak ? el('p', { class: 'lede small' }, 'Tiebreak: equal totals go to the player with more completed rows.') : null,
    note ? el('p', { class: 'lede small' }, note) : null,
    app.me.isOwner
      ? el('div', { class: 'row' },
        el('button', { type: 'button', class: 'btn primary', onClick: () => I.send({ type: 'playAgain' }) }, 'Play again'),
        el('button', { type: 'button', class: 'btn', onClick: () => I.send({ type: 'backToLobby' }) }, 'Back to lobby'))
      : el('div', { class: 'row' },
        el('span', { class: 'muted small' }, 'Waiting for the host…'),
        el('button', { type: 'button', class: 'btn sm ghost', onClick: I.goHome }, 'Leave')));
}

// --- Game screen -----------------------------------------------------------------------------

function turnText(app, viewer) {
  const pub = app.pub;
  const actors = (pub.currentActors || []).map((id) => playerOf(pub, id)).filter(Boolean);
  if (pub.phase === 'gameOver') return pub.final && pub.final.reason === 'ended' ? 'Ended early' : 'Game over';
  if (pub.phase === 'setting') {
    if (!actors.length) return 'Scoring the round…';
    if (app.mode !== 'hotseat' && actors.some((p) => p.id === app.me.id)) return 'Set your tiles';
    return `Waiting for ${actors.map((p) => p.name).join(', ')} to set tiles.`;
  }
  const p = actors[0];
  if (!p) return '';
  if (app.mode !== 'hotseat' && p.id === app.me.id) return 'Your turn';
  if (p.isBot && app.thinking) return `${p.name} is thinking…`;
  return `${p.name}’s turn`;
}

function topbar(app, I, viewer) {
  const pub = app.pub;
  const phase = pub.phase === 'draft' ? 'Drafting' : pub.phase === 'setting' ? 'Setting' : 'Game over';
  const mine = app.mode !== 'hotseat' && (pub.currentActors || []).includes(app.me.id);
  return el('header', { class: 'topbar' },
    el('span', { class: 'wordmark display' }, 'Tessera'),
    el('span', { class: 'round mono' }, pub.phase === 'gameOver' ? 'Final' : `Round ${pub.round} · ${phase}`),
    el('span', { class: `pill${mine ? ' mine' : ''}`, 'data-k': 'pill', role: 'status' }, turnText(app, viewer)),
    el('span', { class: 'bar-btns' },
      el('button', {
        type: 'button', class: 'btn sm ghost', disabled: pub.lastRound ? null : true,
        onClick: () => I.openSheet('round'),
      }, 'Last round'),
      el('button', { type: 'button', class: 'btn sm ghost', onClick: () => I.openSheet('how') }, 'How to play'),
      el('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Menu', onClick: () => I.openSheet('menu') }, '⋯')));
}

function logPanel(app, I) {
  const pub = app.pub;
  const open = app.ui.logOpen !== false;
  return el('section', { class: 'panel log', 'aria-label': 'Game log' },
    el('button', {
      type: 'button', class: 'panel-title logtoggle', 'aria-expanded': String(open), onClick: I.toggleLog,
    }, 'Log', el('span', { class: 'muted' }, open ? '▾' : '▸')),
    open ? el('ol', { class: 'loglist' }, [...pub.log].reverse().map((e, i) => el('li', { 'data-k': `log-${pub.log.length - i}` }, e.text))) : null);
}

function gameScreen(app, I) {
  const pub = app.pub;
  const viewer = viewedPlayer(app);
  app.ui.lastViewed = viewer.id;
  const actors = pub.currentActors || [];
  const canAct = pub.phase === 'gameOver' ? false : actors.includes(viewer.id) && !viewer.isBot;
  const sel = canAct && pub.phase === 'draft' ? app.ui.sel : null;
  const others = pub.players.filter((p) => p.id !== viewer.id);

  let hint = null;
  if (sel) {
    const n = tilesIn(pub, sel.source, sel.colour);
    hint = el('div', { class: 'hintbar', role: 'status', 'data-k': 'hint' },
      el('span', {}, `${n} ${colourName(sel.colour)} selected. Choose a rack`),
      el('button', { type: 'button', class: 'btn sm', onClick: I.cancelSelect }, 'Cancel'));
  }

  return el('div', { class: 'game', 'data-k': 'game' },
    topbar(app, I, viewer),
    noticeBar(app, I),
    el('div', { class: 'layout' },
      el('div', { class: 'opps' },
        el('h2', { class: 'sr-only' }, 'Opponents'),
        others.map((p) => opponentEl(app, I, p))),
      el('div', { class: 'main' },
        pub.phase === 'gameOver' ? finalEl(app, I) : marketEl(app, I, sel, canAct),
        boardEl(app, I, viewer, { you: true, sel, canAct })),
      logPanel(app, I)),
    hint);
}

// --- Sheets ----------------------------------------------------------------------------------------

function sheetShell(title, body, I, label) {
  return el('div', { class: 'scrim', 'data-k': 'scrim', onClick: (e) => { if (e.target === e.currentTarget) I.closeSheet(); } },
    el('div', { class: 'sheet', id: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': label || title, tabindex: '-1' },
      el('div', { class: 'row between' },
        el('h2', { class: 'display h2' }, title),
        el('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Close', onClick: I.closeSheet }, '✕')),
      body));
}

function roundSheet(app, I) {
  const pub = app.pub;
  const lr = pub.lastRound;
  const blocks = lr.rows.map((row, seat) => {
    const p = pub.players[seat];
    const lines = row.placements.map((pl) => {
      if (pl.broke) return el('div', {}, `Rack ${pl.row + 1} broke (no free column): ${pl.count} tiles`);
      const bits = [];
      if (pl.h > 1) bits.push(`row ${pl.h}`);
      if (pl.v > 1) bits.push(`column ${pl.v}`);
      return el('div', {},
        `Rack ${pl.row + 1} → ${colourName(pl.colour)}, row ${pl.row + 1} col ${pl.col + 1}: `,
        el('b', {}, `+${pl.points}`), bits.length ? ` (${bits.join(', ')})` : '');
    });
    if (!lines.length) lines.push(el('div', { class: 'muted' }, 'Nothing was set.'));
    if (row.penalty) lines.push(el('div', { class: 'minus' }, `Breakage ${row.breakageCount}: −${row.penalty}`));
    lines.push(el('div', {}, `Score ${row.before} → `, el('b', {}, String(row.after))));
    return el('div', { class: 'rs-player' }, el('b', {}, p ? p.name : `Player ${seat + 1}`), lines);
  });
  const done = pub.phase === 'gameOver' ? 'See the final standings' : 'Continue';
  return sheetShell(`Round ${lr.round}`, el('div', { class: 'stack' }, blocks,
    el('button', { type: 'button', class: 'btn primary', onClick: I.closeSheet }, done)), I, `Round ${lr.round} summary`);
}

function menuSheet(app, I) {
  const pub = app.pub;
  const playing = pub.phase === 'draft' || pub.phase === 'setting';
  const away = pub.players.filter((p) => !p.isBot && p.connected === false);
  return sheetShell('Menu', el('div', { class: 'menu' },
    el('button', { type: 'button', onClick: () => I.openSheet('how') }, 'How to play'),
    app.me.isOwner && playing ? el('button', { type: 'button', onClick: () => { I.closeSheet(); I.send({ type: 'endGame' }); } }, 'End game for everyone') : null,
    app.me.isOwner ? away.map((p) => el('button', {
      type: 'button', onClick: () => { I.closeSheet(); I.send({ type: 'standIn', playerId: p.id }); },
    }, `Let a bot play for ${p.name}`)) : null,
    el('button', { type: 'button', onClick: () => { I.closeSheet(); I.goHome(); } }, 'Leave game')), I);
}

function opponentSheet(app, I, id) {
  const p = playerOf(app.pub, id);
  if (!p) return null;
  return sheetShell(p.name, boardEl(app, I, p, { readonly: true }), I, `${p.name}’s board`);
}

function sheetFor(app, I) {
  const s = app.ui.sheet;
  if (!s) return null;
  if (s === 'how') return sheetShell('How to play', howToPlay(), I);
  if (!app.pub) return null;
  if (s === 'round' && app.pub.lastRound) return roundSheet(app, I);
  if (s === 'menu') return menuSheet(app, I);
  if (s.startsWith('opp:')) return opponentSheet(app, I, s.slice(4));
  return null;
}

// --- Entry ----------------------------------------------------------------------------------------------

export function render(root, app, I) {
  const ui = app.ui;
  let view;
  if (app.screen === 'game' && app.pub) {
    // Once per new round, on every device, the summary opens by itself.
    const lr = app.pub.lastRound;
    if (!lr) ui.seenRound = 0;
    else if (ui.seenRound === undefined) ui.seenRound = lr.round;   // resumed mid-game: already seen
    else if (lr.round > ui.seenRound && !ui.sheet) ui.sheet = 'round';
    view = gameScreen(app, I);
  } else if (app.screen === 'lobby' && app.pub) {
    view = lobbyScreen(app, I);
  } else {
    view = homeScreen(app, I);
  }
  patch(root, [view, sheetFor(app, I)]);
}
