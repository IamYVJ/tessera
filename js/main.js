// ============================================================================
// main.js — The controller. Owns `app` (what ui.js draws), the engine (on the
// tab that runs it), the network, and every user intent.
//
// Three ways to play share ONE path: an intent goes through dispatchIntent(),
// which either applies it locally (applyGameIntent) or, for an online guest,
// sends it to the host. After any change the host calls hostSync(): take the
// public state, save it, broadcast it, draw it.
//
//   isHost   this tab runs the engine (hotseat, bots, and an online host)
//   isOwner  this player holds the room's controls (read from pub.ownerId)
//
// Online, the host is the authority. A guest never mutates anything: it sends
// intents and draws whatever public state the host sends back. Tessera has no
// hidden information, so every device receives the same state.
// ============================================================================

import { GameEngine, PHASES } from './state.js';
import { applyGameIntent } from './intents.js';
import { createBotDriver } from './bot.js';
import { createHost, joinHost, describePeerError, isFatalPeerError } from './net.js';
import { validEnvelope, validClientId, validNameField, validPlayerId, validPublicState } from './guards.js';
import { render, viewedPlayer } from './ui.js';
import {
  clientId, saveSession, loadSession, clearSession, saveEngineSnapshot, loadEngineSnapshot,
  generateRoomCode, normalizeCode, CODE_LENGTH, copyText, inviteUrl, loadName, saveName,
  loadCode, saveCode, readRoomParam, captureFocus, restoreFocus,
} from './util.js';
import {
  PROTOCOL_VERSION, DEFAULT_BOT_LEVEL, SIZE, describeTake, cleanName, colourName,
  freeColumns, rackRefusal, tilesIn, isFree,
} from './rules.js';
import { serverConfigured } from './config.js';
import { keepAwake } from './wakelock.js';

const BOT_TICK_MS = 120;
const RECLAIM_DELAYS_MS = [2000, 4000, 8000, 8000];

// Shown in the banner while a game is on screen (the lobby has its own line).
const NET_NOTE = {
  retrying: 'Connection dropped. Trying again…',
  lost: 'Connection lost. Open the menu and leave to go back home.',
};

const VERSION_TEXT = 'This game is on a different version. Refresh the page (Ctrl+Shift+R) and try again.';
const REFUSED_TEXT = {
  full: 'That game is full.',
  'in-progress': 'That game has already started.',
  version: VERSION_TEXT,
  removed: 'The host removed you from the game.',
  own: 'That is your own game. Open the link on another device or in another browser.',
};

// --- State ------------------------------------------------------------------------

const app = {
  screen: 'home',            // 'home' | 'lobby' | 'game'
  mode: null,                // 'hotseat' | 'bots' | 'p2p'
  pub: null,
  me: { id: null, name: loadName(), isHost: false, isOwner: false },
  net: '',
  code: '',
  notice: '',
  thinking: false,
  copied: '',
  joinCode: '',
  nameDrafts: {},
  ui: {},
};

function resetUi() {
  app.ui = {
    sel: null, sheet: null, seenRound: undefined, expanded: {}, logOpen: true,
    newBotLevel: DEFAULT_BOT_LEVEL, lastViewed: null, freshSeq: null,
  };
}
resetUi();

let engine = null;             // only on the tab that runs the game
let host = null;               // online host: the createHost handle
let guest = null;              // online guest: the joinHost handle
const connPlayer = new Map();  // host: connId -> playerId
const botDriver = createBotDriver();
let botTimer = null;
let lastSeenSeq;               // undefined until the first state is adopted
let reclaiming = false;
let reclaimAttempt = 0;
let rerolled = false;
let reclaimTimer = null;
let lastPeerError = null;
let welcomed = false;
let netNotice = '';
let freshTimer = null;
let sheetReturn = null;
let wasSheet = false;
let wasScreen = '';

const root = () => document.getElementById('app');

// --- Drawing --------------------------------------------------------------------------

function announce(text) {
  const n = document.getElementById('announce');
  if (n && text) n.textContent = text;
}

function markFresh() {
  const r = root();
  if (!r) return;
  r.classList.add('fresh');
  clearTimeout(freshTimer);
  freshTimer = setTimeout(() => r.classList.remove('fresh'), 450);
}

function draw() {
  const r = root();
  if (!r) return;
  if (app.screen !== wasScreen) { wasScreen = app.screen; markFresh(); }
  const focus = captureFocus();
  const before = document.activeElement;
  if (app.ui.sheet && !wasSheet) sheetReturn = before && before !== document.body ? before : null;
  render(r, app, I);
  restoreFocus(focus);
  const open = !!app.ui.sheet;
  if (open && !wasSheet) {
    const s = document.getElementById('sheet');
    if (s) s.focus({ preventScroll: true });
  } else if (!open && wasSheet) {
    const back = sheetReturn && document.contains(sheetReturn) ? sheetReturn : null;
    if (back) { try { back.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }
    sheetReturn = null;
  }
  wasSheet = open;
  keepAwake(app.screen !== 'home');
}

// What a screen-reader user hears for each thing that happens at the table.
function announceFor(pub, la) {
  const name = (seat) => (pub.players[seat] && pub.players[seat].name) || `Player ${seat + 1}`;
  let text = '';
  switch (la.type) {
    case 'start': text = `Round 1. ${name(la.seat)} leads.`; break;
    case 'take': text = describeTake(name(la.seat), la); break;
    case 'set': text = `${name(la.seat)} set a ${colourName(la.colour)} tile for ${la.points} points.`; break;
    case 'round':
      if (pub.lastRound) {
        text = `Round ${la.round} scored: ${pub.lastRound.rows.map((r, i) => `${name(i)} ${r.after}`).join(', ')}.`;
      }
      break;
    case 'end': text = 'Game over.'; break;
    default: break;
  }
  const actors = pub.currentActors || [];
  if (pub.phase === PHASES.DRAFT || pub.phase === PHASES.SETTING) {
    if (app.mode === 'hotseat') {
      const p = pub.players.find((x) => x.id === actors[0]);
      if (p && pub.phase === PHASES.DRAFT) text += ` ${p.name}, your turn.`;
    } else if (actors.includes(app.me.id)) {
      text += pub.phase === PHASES.DRAFT ? ' Your turn.' : ' Set your tiles.';
    }
  }
  announce(text.trim());
}

// Take a new public state (own engine or from the host) and make it current.
function adopt(pub) {
  app.pub = pub;
  app.me.isOwner = !!app.me.id && pub.ownerId === app.me.id;
  const screen = pub.phase === PHASES.LOBBY ? 'lobby' : 'game';
  if (screen !== app.screen) {
    app.screen = screen;
    app.ui.sel = null;
    app.ui.sheet = null;
  }
  const la = pub.lastAction;
  const seq = la ? la.seq : null;
  if (seq !== lastSeenSeq) {
    const first = lastSeenSeq === undefined;
    lastSeenSeq = seq;
    app.ui.sel = null;
    if (!first && la) {
      if (la.type === 'round' || la.type === 'set') app.ui.freshSeq = la.seq;
      announceFor(pub, la);
    }
  }
  if (app.ui.sel) {
    const viewer = viewedPlayer(app);
    const actors = pub.currentActors || [];
    const live = pub.phase === PHASES.DRAFT && viewer && actors.includes(viewer.id)
      && tilesIn(pub, app.ui.sel.source, app.ui.sel.colour) > 0;
    if (!live) app.ui.sel = null;
  }
  if (app.notice && app.notice === netNotice && !NET_NOTE[app.net]) { app.notice = ''; netNotice = ''; }
}

// --- Bots -------------------------------------------------------------------------------

function botIsActor() {
  if (!engine) return false;
  if (engine.phase !== PHASES.DRAFT && engine.phase !== PHASES.SETTING) return false;
  return engine.currentActors().some((id) => {
    const p = engine.playerById(id);
    return !!(p && p.isBot);
  });
}

function stopBots() {
  if (botTimer) { clearInterval(botTimer); botTimer = null; }
  app.thinking = false;
}

function botTick() {
  if (!engine) { stopBots(); return; }
  if (botDriver.tick(engine, Date.now())) { hostSync(); return; }
  const thinking = botDriver.isThinking(engine, Date.now());
  if (thinking !== app.thinking) { app.thinking = thinking; draw(); }
}

function scheduleBots() {
  if (botIsActor()) {
    if (!botTimer) botTimer = setInterval(botTick, BOT_TICK_MS);
    app.thinking = botDriver.isThinking(engine, Date.now());
  } else stopBots();
}

// --- Host side: sync, dispatch --------------------------------------------------------------

function persist() {
  if (engine) saveEngineSnapshot(engine.serialize());
}

// A player who is gone from the engine (the host removed them from the lobby)
// is told so, and their channel is closed after the message has had time to go.
function sweepRemoved() {
  if (!host) return;
  for (const [connId, pid] of [...connPlayer]) {
    if (engine.playerById(pid)) continue;
    connPlayer.delete(connId);
    host.sendTo(connId, { type: 'refused', reason: 'removed' });
    const h = host;
    setTimeout(() => h.dropConnection(connId), 250);
  }
}

function hostSync() {
  if (!engine) return;
  const pub = engine.publicState();
  adopt(pub);
  persist();
  if (host) {
    sweepRemoved();
    host.broadcast({ type: 'state', pub });
  }
  scheduleBots();
  draw();
}

// Who is acting. Online, always this tab's own seat. Pass & play has several
// humans at one screen, so the move is made by whoever's turn it is, and a
// setting or a rename names its player.
function actorFor(msg) {
  if (msg.type === 'setTile' || msg.type === 'setName') {
    return (app.mode !== 'p2p' && msg.playerId) || app.me.id;
  }
  if (msg.type === 'take' && app.mode === 'hotseat') return engine.currentActors()[0] || app.me.id;
  return app.me.id;
}

function dispatchIntent(msg) {
  if (app.mode === 'p2p' && !app.me.isHost) {
    if (!guest || !guest.isOpen()) { app.notice = 'Not connected to the host right now.'; draw(); return; }
    guest.send(msg);
    return;
  }
  if (!engine) return;
  const { handled, result } = applyGameIntent(engine, actorFor(msg), msg);
  if (!handled) return;
  app.notice = result && !result.ok ? (result.error || 'That did not work.') : '';
  hostSync();
}

// --- Leaving ---------------------------------------------------------------------------------

function closeNetwork() {
  clearTimeout(reclaimTimer);
  reclaimTimer = null;
  if (host) { try { host.destroy(); } catch (_) { /* gone */ } host = null; }
  if (guest) { try { guest.destroy(); } catch (_) { /* gone */ } guest = null; }
  connPlayer.clear();
}

function leave(notice) {
  closeNetwork();
  stopBots();
  engine = null;
  botDriver.reset();
  clearSession();
  resetUi();
  lastSeenSeq = undefined;
  reclaiming = false; reclaimAttempt = 0; rerolled = false;
  welcomed = false; netNotice = '';
  app.screen = 'home';
  app.mode = null;
  app.pub = null;
  app.code = '';
  app.net = '';
  app.copied = '';
  app.nameDrafts = {};
  app.me.id = null;
  app.me.isHost = false;
  app.me.isOwner = false;
  app.notice = typeof notice === 'string' ? notice : '';
  draw();
}

// --- Local modes (this tab runs everything) ------------------------------------------------------

function beginLocal(mode) {
  leave();
  engine = new GameEngine();
  app.mode = mode;
  const first = engine.addPlayer(app.me.name || 'Player 1');
  if (mode === 'hotseat') engine.addPlayer('');
  else engine.addBot(DEFAULT_BOT_LEVEL);
  app.me.id = first.id;
  app.me.isHost = true;
  saveSession({ mode, role: 'host' });
  hostSync();
}

function resumeLocal(session) {
  const snap = loadEngineSnapshot();
  if (!snap) return false;
  const e = new GameEngine();
  e.restore(snap);
  if (e.players.length < 2) return false;
  engine = e;
  app.mode = session.mode;
  app.me.id = e.ownerId;
  app.me.isHost = true;
  hostSync();
  return true;
}

// --- Online: host -------------------------------------------------------------------------------

function openRoom(code) {
  app.code = code;
  app.net = 'opening';
  try {
    host = createHost(code, {
      onOpen: () => {
        reclaiming = false;
        app.net = 'waiting';
        saveCode(code);
        saveSession({ mode: 'p2p', role: 'host', code });
        draw();
      },
      onData: onHostData,
      onDisconnect: (connId) => {
        const pid = connPlayer.get(connId);
        connPlayer.delete(connId);
        if (pid && engine) { engine.removePlayer(pid); hostSync(); }
      },
      onBrokerDown: () => { app.net = 'broker'; draw(); },
      onBrokerUp: () => { app.net = 'waiting'; draw(); },
      onBrokerLost: () => { app.net = 'broker'; draw(); },
      onError: onHostError,
    });
  } catch (err) {
    host = null;
    app.net = 'lost';
    app.notice = err && err.message ? err.message : describePeerError(err);
    draw();
  }
}

function dropHostPeer() {
  if (host) { try { host.destroy(); } catch (_) { /* gone */ } host = null; }
  connPlayer.clear();
}

function onHostError(err) {
  if (err && err.type === 'unavailable-id') {
    // After a reload the broker may still hold the old peer id for a moment.
    // Wait it out before deciding the code is really taken.
    if (reclaiming && reclaimAttempt < RECLAIM_DELAYS_MS.length) {
      const delay = RECLAIM_DELAYS_MS[reclaimAttempt++];
      app.net = 'opening';
      dropHostPeer();
      clearTimeout(reclaimTimer);
      reclaimTimer = setTimeout(() => openRoom(app.code), delay);
      draw();
      return;
    }
    if (!rerolled) {
      rerolled = true;
      const was = reclaiming;
      reclaiming = false;
      dropHostPeer();
      openRoom(generateRoomCode());
      if (was) app.notice = 'The old code was taken, so this room has a new one. Share it again.';
      draw();
      return;
    }
  }
  if (isFatalPeerError(err)) {
    app.net = 'lost';
    app.notice = describePeerError(err);
  } else if (err && /^(network|server-error|socket-error|socket-closed)$/.test(err.type)) {
    app.net = 'broker';
  } else {
    app.notice = describePeerError(err);
  }
  draw();
}

function onHostData(connId, raw) {
  const msg = validEnvelope(raw);
  if (!msg || !engine) return;
  if (msg.type === 'hello') { handleJoin(connId, msg); return; }
  const pid = connPlayer.get(connId);
  if (!pid) return;
  const { handled, result } = applyGameIntent(engine, pid, msg);
  if (!handled) return;
  if (result && !result.ok) host.sendTo(connId, { type: 'notice', text: result.error || 'That did not work.' });
  else hostSync();
}

function handleJoin(connId, msg) {
  const cid = validClientId(msg.clientId);
  const name = validNameField(msg.name);
  if (!cid || name === null) return;
  if (msg.v !== PROTOCOL_VERSION) { host.sendTo(connId, { type: 'refused', reason: 'version' }); return; }
  if (cid === clientId()) { host.sendTo(connId, { type: 'refused', reason: 'own' }); return; }
  const res = engine.addPlayer(name, { clientId: cid });
  if (!res.ok) { host.sendTo(connId, { type: 'refused', reason: res.reason || 'full' }); return; }
  // The same player on a fresh connection (a reload): the old one is retired
  // first, with its mapping removed so closing it does not mark them away.
  for (const [other, pid] of [...connPlayer]) {
    if (pid === res.id && other !== connId) { connPlayer.delete(other); host.dropConnection(other); }
  }
  connPlayer.set(connId, res.id);
  host.sendTo(connId, { type: 'welcome', playerId: res.id });
  hostSync();
}

function startHosting() {
  leave();
  engine = new GameEngine();
  app.mode = 'p2p';
  const me = engine.addPlayer(app.me.name || 'Player 1', { clientId: clientId() });
  app.me.id = me.id;
  app.me.isHost = true;
  openRoom(generateRoomCode());
  hostSync();
}

function resumeHost(session) {
  const snap = loadEngineSnapshot();
  if (!snap || !session.code) return false;
  const e = new GameEngine();
  e.restore(snap);
  const me = e.players.find((p) => p.clientId === clientId());
  if (!me) return false;
  // Everyone else has to dial back in; until they do they are away.
  for (const p of e.players) if (p.id !== me.id && !p.isBot) p.connected = false;
  engine = e;
  app.mode = 'p2p';
  app.me.id = me.id;
  app.me.isHost = true;
  reclaiming = true;
  openRoom(session.code);
  botDriver.reset();
  hostSync();
  return true;
}

// --- Online: guest ---------------------------------------------------------------------------------

function setNet(state) {
  app.net = state;
  if (NET_NOTE[state] && app.screen === 'game') { app.notice = NET_NOTE[state]; netNotice = app.notice; }
}

function onGuestData(msg) {
  const m = validEnvelope(msg);
  if (!m) return;
  if (m.type === 'welcome') {
    const id = validPlayerId(m.playerId);
    if (!id) return;
    app.me.id = id;
    welcomed = true;
    app.notice = '';
    saveSession({ mode: 'p2p', role: 'guest', code: app.code });
    saveCode(app.code);
  } else if (m.type === 'state') {
    const pub = validPublicState(m.pub);
    if (!pub || !welcomed) return;
    if (!pub.players.some((p) => p.id === app.me.id)) { leave(REFUSED_TEXT.removed); return; }
    if (app.net === 'retrying' || app.net === 'lost') app.net = 'waiting';
    app.mode = 'p2p';
    adopt(pub);
    draw();
  } else if (m.type === 'notice') {
    app.notice = String(m.text || '').slice(0, 200);
    draw();
  } else if (m.type === 'refused') {
    leave(REFUSED_TEXT[m.reason] || String(m.reason || 'The host turned you away.').slice(0, 200));
  }
}

function joinRoom(raw) {
  const code = normalizeCode(raw || '');
  if (code.length !== CODE_LENGTH) { app.notice = 'Enter the four-letter code.'; draw(); return; }
  const name = app.me.name;
  leave();
  app.me.name = name;
  app.mode = 'p2p';
  app.me.isHost = false;
  app.code = code;
  app.net = 'dialling';
  lastPeerError = null;
  app.notice = 'Looking for that game…';
  netNotice = app.notice;
  draw();
  try {
    guest = joinHost(code, {
      onOpen: () => {
        app.net = 'waiting';
        guest.send({ type: 'hello', v: PROTOCOL_VERSION, clientId: clientId(), name: app.me.name || '' });
      },
      onData: onGuestData,
      onRetry: () => { setNet('retrying'); draw(); },
      onBrokerDown: () => { if (guest && !guest.isOpen()) { app.net = 'broker'; draw(); } },
      onBrokerUp: () => { if (guest && guest.isOpen()) { app.net = 'waiting'; draw(); } },
      onBrokerLost: () => { if (guest && !guest.isOpen()) { app.net = 'broker'; draw(); } },
      onError: (err) => { lastPeerError = err; },
      onClose: () => {
        if (!welcomed || !app.pub) {
          leave(describePeerError(lastPeerError || { type: 'peer-unavailable' }));
        } else {
          setNet('lost');
          app.notice = NET_NOTE.lost;
          netNotice = app.notice;
          draw();
        }
      },
    });
  } catch (err) {
    leave(err && err.message ? err.message : 'Peer-to-peer is not available here.');
  }
}

function resumeGuest(session) {
  if (!session.code) return false;
  joinRoom(session.code);
  return true;
}

// --- What the screen can ask for ---------------------------------------------------------------------

function flash(key) {
  app.copied = key;
  draw();
  setTimeout(() => { if (app.copied === key) { app.copied = ''; draw(); } }, 1600);
}

const I = {
  send: (msg) => dispatchIntent(msg),

  goHome: () => leave(),
  startHotseat: () => beginLocal('hotseat'),
  startBots: () => beginLocal('bots'),
  startP2P: () => {
    if (typeof globalThis.Peer !== 'function') {
      app.notice = 'Online play failed to load. Check your connection and reload the page.';
      draw();
      return;
    }
    startHosting();
  },
  joinRoom: (code) => joinRoom(code),
  setJoinCode: (v) => { app.joinCode = normalizeCode(v || ''); },

  setMyName: (v) => {
    app.me.name = String(v || '').slice(0, 16);
    saveName(app.me.name);
  },
  setPlayerName: (id, text) => { app.nameDrafts[id] = String(text || '').slice(0, 64); },
  commitPlayerName: (id) => {
    const draft = app.nameDrafts[id];
    if (draft === undefined) return;
    delete app.nameDrafts[id];
    if (app.mode === 'p2p' && id === app.me.id) {
      app.me.name = cleanName(draft);
      saveName(app.me.name);
    }
    dispatchIntent({ type: 'setName', name: draft, playerId: id });
    draw();
  },

  copyCode: async () => { if (await copyText(app.code)) flash('code'); },
  copyLink: async () => { if (await copyText(inviteUrl(app.code))) flash('link'); },
  setNewBotLevel: (level) => { app.ui.newBotLevel = level; draw(); },

  openSheet: (name) => { app.ui.sheet = name; draw(); },
  closeSheet: () => {
    app.ui.sheet = null;
    if (app.pub && app.pub.lastRound) app.ui.seenRound = app.pub.lastRound.round;
    draw();
  },

  select: ({ source, colour }) => {
    const s = app.ui.sel;
    app.ui.sel = s && s.source === source && s.colour === colour ? null : { source, colour };
    draw();
  },
  chooseDest: (dest) => {
    const s = app.ui.sel;
    if (!s) return;
    app.ui.sel = null;
    dispatchIntent({ type: 'take', source: s.source, colour: s.colour, dest });
    draw();
  },
  cancelSelect: () => { app.ui.sel = null; draw(); },

  toggleOpponent: (id) => {
    if (window.innerWidth >= 1024) app.ui.expanded[id] = !app.ui.expanded[id];
    else app.ui.sheet = `opp:${id}`;
    draw();
  },
  toggleLog: () => { app.ui.logOpen = app.ui.logOpen === false; draw(); },
  dismissNotice: () => { app.notice = ''; netNotice = ''; draw(); },
};

// "+ Player" in a local lobby: a plain engine call, not a game intent.
I.addLocalHuman = () => {
  if (!engine || app.mode === 'p2p') return;
  const res = engine.addPlayer('');
  app.notice = res.ok ? '' : res.error || '';
  hostSync();
};

// --- Keyboard ----------------------------------------------------------------------------------------
// 1-5 choose a rack (or a column, when setting in the free mosaic), 0 or B
// choose Breakage, Esc backs out. Typing in a field is never intercepted.

function trapTab(e) {
  const sheet = document.getElementById('sheet');
  if (!sheet) return;
  const items = [...sheet.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter((n) => !n.disabled && n.offsetParent !== null);
  if (!items.length) { e.preventDefault(); sheet.focus(); return; }
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === sheet)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  else if (!sheet.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
}

function onKey(e) {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  const tag = t && t.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;

  if (app.ui.sheet) {
    if (e.key === 'Escape') { e.preventDefault(); I.closeSheet(); }
    else if (e.key === 'Tab') trapTab(e);
    return;
  }
  if (app.screen !== 'game' || !app.pub) return;
  if (e.key === 'Escape') {
    if (app.ui.sel) { e.preventDefault(); I.cancelSelect(); }
    return;
  }
  const pub = app.pub;
  const viewer = viewedPlayer(app);
  if (!viewer || viewer.isBot || !(pub.currentActors || []).includes(viewer.id)) return;
  const board = viewer.board;
  const digit = /^[0-5]$/.test(e.key) ? Number(e.key) : -1;

  if (pub.phase === PHASES.SETTING && isFree(pub.config) && board.pending >= 0 && digit >= 1) {
    const row = board.pending;
    const col = digit - 1;
    if (col < SIZE && freeColumns(board.mosaic, row, board.racks[row].c).includes(col)) {
      e.preventDefault();
      dispatchIntent({ type: 'setTile', row, col, playerId: viewer.id });
    }
    return;
  }
  if (pub.phase !== PHASES.DRAFT || !app.ui.sel) return;
  if (e.key === '0' || e.key === 'b' || e.key === 'B') { e.preventDefault(); I.chooseDest('break'); return; }
  if (digit >= 1 && !rackRefusal(board, digit - 1, app.ui.sel.colour)) {
    e.preventDefault();
    I.chooseDest(digit - 1);
  }
}

// --- Boot ---------------------------------------------------------------------------------------------------

function boot() {
  const room = readRoomParam();
  app.joinCode = room || loadCode();
  if (room) {
    try { history.replaceState(null, '', location.pathname); } catch (_) { /* ignore */ }
  }
  document.addEventListener('keydown', onKey);

  let resumed = false;
  const session = loadSession();
  if (session && !room) {
    try {
      if (session.mode === 'hotseat' || session.mode === 'bots') resumed = resumeLocal(session);
      else if (session.mode === 'p2p' && session.role === 'host') resumed = resumeHost(session);
      else if (session.mode === 'p2p' && session.role === 'guest') resumed = resumeGuest(session);
    } catch (err) {
      console.warn('[tessera] could not resume', err);
      resumed = false;
    }
    if (!resumed) { clearSession(); engine = null; }
  } else if (session && room) {
    clearSession();
  }
  if (!resumed) draw();

  if (serverConfigured()) console.info('[tessera] a server is configured but this build has no server transport');

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => { /* offline mode is optional */ });
    });
  }
}

boot();
