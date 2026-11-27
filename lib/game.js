// Reine Spiellogik: Zustand, Aktionen, Zeitabläufe und Sichten pro Rolle.
// Alle Funktionen arbeiten auf einem einfachen JSON-Objekt (wird in Redis bzw. Datei gespeichert).
import crypto from 'node:crypto';
import { fillName, entryValid, normName } from './def.js';

// Bild-Runde: Bonus je früher erraten (Stufe 1–4) – Faktor auf die Grundpunkte
export const INTRO_MS = 10000;
export const MAX_SKIPS = 2;
export const GUESS_FACTORS = [2, 1.5, 1.25, 1];

const rid = (n = 10) => crypto.randomBytes(16).toString('base64url').replace(/[-_]/g, '').slice(0, n);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export class GameError extends Error {}
const fail = (msg) => {
  throw new GameError(msg);
};

// ---------------------------------------------------------------- Zustand

/** Spieloptionen aus dem Setup-Bildschirm (pro Spiel) überschreiben die Einstellungen */
export function withOptions(state, config) {
  return state?.options ? { ...config, ...state.options } : config;
}

export function newGame(config, options) {
  return {
    options: options || {},
    _v: 0,
    gameId: rid(8),
    phase: 'lobby',
    gamePin: String(Math.floor(1000 + Math.random() * 9000)),
    createdAt: Date.now(),
    players: [],
    scores: Object.fromEntries(config.teams.map((t) => [t.id, 0])),
    teamNames: {}, // selbst gewählte Teamnamen (überschreiben config.json)
    turn: { teamIdx: 0, ptr: Object.fromEntries(config.teams.map((t) => [t.id, 0])) },
    usedSugg: [], // bereits gespielte Vorschläge (jeder nur einmal pro Spiel)
    played: [], // Verlauf: { col, teamId, points }
    round: null,
    lastResult: null,
  };
}

const teamIds = (config) => config.teams.map((t) => t.id);
const activeTeamIdsAll = (config) => config.teams.map((t) => t.id);
const teamPlayers = (state, teamId) => state.players.filter((p) => p.teamId === teamId).sort((a, b) => a.joinedAt - b.joinedAt);
const activeTeams = (state, config) => teamIds(config).filter((id) => teamPlayers(state, id).length > 0);

/** Wer ist gerade am Zug (wählt das nächste Feld)? */
export function currentTurn(state, config) {
  const ids = teamIds(config);
  for (let i = 0; i < ids.length; i++) {
    const teamId = ids[(state.turn.teamIdx + i) % ids.length];
    const list = teamPlayers(state, teamId);
    if (list.length) {
      const p = list[(state.turn.ptr[teamId] || 0) % list.length];
      return { playerId: p.id, teamId };
    }
  }
  return { playerId: null, teamId: null };
}

function advanceTurn(state, config) {
  const cur = currentTurn(state, config);
  if (!cur.teamId) return;
  const ids = teamIds(config);
  state.turn.ptr[cur.teamId] = ((state.turn.ptr[cur.teamId] || 0) + 1) % Math.max(1, teamPlayers(state, cur.teamId).length);
  state.turn.teamIdx = (ids.indexOf(cur.teamId) + 1) % ids.length;
}

/** Nächstes Team (mit Spieler:innen) nach teamId in Zugreihenfolge. */
function nextTeam(state, config, teamId) {
  const ids = teamIds(config);
  const start = ids.indexOf(teamId);
  for (let i = 1; i < ids.length; i++) {
    const id = ids[(start + i) % ids.length];
    if (teamPlayers(state, id).length) return id;
  }
  return null;
}

/** Team, das klauen dürfte (sieht darum während der Runde keine Lösung). */
function stealTeamFor(state, config) {
  if (!config.klauen || !state.round) return null;
  return nextTeam(state, config, state.round.activeTeamId);
}

// ---------------------------------------------------------------- Timer

export const timerRemaining = (t, now) => (!t ? 0 : t.endsAt ? Math.max(0, t.endsAt - now) : t.remainingMs);
const timerStart = (ms, now) => ({ durMs: ms, endsAt: now + ms, remainingMs: ms });
const timerPause = (t, now) => {
  if (t && t.endsAt) {
    t.remainingMs = Math.max(0, t.endsAt - now);
    t.endsAt = null;
  }
};
const timerResume = (t, now) => {
  if (t && !t.endsAt) t.endsAt = now + t.remainingMs;
};

export function guessStage(timer, now) {
  if (!timer) return 1;
  const elapsed = timer.durMs - timerRemaining(timer, now);
  return Math.min(4, Math.floor(elapsed / (timer.durMs / 4)) + 1);
}

// ---------------------------------------------------------------- Runde

/** Angenommene, noch nicht gespielte Vorschläge einer Kategorie */
function openSuggestions(state, colId, suggestions) {
  const used = state.usedSugg || [];
  return (suggestions || []).filter((s) => s.status === 'angenommen' && s.col === colId && !used.includes(s.id) && entryValid(s.mode, s.entry));
}

/**
 * Vorschläge, die ein Team ziehen darf: nie die eigenen. Wenn möglich auch nicht die vom Team,
 * das klauen dürfte (bei 2 Teams wären Vorschläge sonst nie spielbar, darum nur "wenn möglich").
 */
function fairPool(state, config, list, teamId) {
  const namesOf = (teams) => new Set(state.players.filter((p) => teams.includes(p.teamId)).map((p) => normName(p.name)));
  const allowed = (names) => list.filter((x) => !names.has(normName(x.von)));
  const stealTeam = config.klauen ? nextTeam(state, config, teamId) : null;
  const strict = allowed(namesOf([teamId, stealTeam]));
  return strict.length ? strict : allowed(namesOf([teamId]));
}

/** Pro Kategorie: wie viele Vorschläge übrig sind und wie viele das Team am Zug ziehen darf */
export function availability(state, config, def, suggestions) {
  const cur = currentTurn(state, config);
  const out = {};
  for (const col of def.columns) {
    const open = openSuggestions(state, col.id, suggestions);
    out[col.id] = { remaining: open.length, available: cur.teamId ? fairPool(state, config, open, cur.teamId).length : open.length };
  }
  return out;
}

function chooseEntry(state, config, colId, suggestions, teamId) {
  const open = openSuggestions(state, colId, suggestions);
  if (!open.length) fail('In dieser Kategorie gibt es keine angenommenen Vorschläge mehr. Bitte eine andere wählen.');
  const pool = fairPool(state, config, open, teamId);
  if (!pool.length) fail('In dieser Kategorie gibt es nur noch Vorschläge vom eigenen Team. Bitte eine andere Kategorie wählen.');
  const s = pick(pool);
  state.usedSugg = [...(state.usedSugg || []), s.id];
  return { idx: s.id, entry: fillName(s.entry, config.geburtstagskind), von: s.von };
}

export function columnTitle(def, colId, config) {
  const col = def.columns.find((c) => c.id === colId);
  return col ? fillName(col.title, config.geburtstagskind) : '';
}

function startRound(state, config, def, colId, now, suggestions) {
  if (state.phase !== 'board') fail('Das Spiel läuft gerade nicht.');
  if (state.round) fail('Es läuft bereits eine Runde.');
  const col = def.columns.find((c) => c.id === colId);
  if (!col) fail('Unbekannte Kategorie.');
  const cell = { col: col.id, mode: col.mode };
  const cur = currentTurn(state, config);
  if (!cur.playerId) fail('Es sind keine Spieler:innen da.');
  const { idx, entry, von } = chooseEntry(state, config, col.id, suggestions, cur.teamId);

  let activeId = cur.playerId;
  let substitutedFor = null;
  const activePlayer = state.players.find((p) => p.id === activeId);
  if (cell.mode === 'quiz' && activePlayer?.bday) {
    // Sonderregel: Geburtstagskind darf nicht mitraten, nächste Person im Team übernimmt
    const list = teamPlayers(state, cur.teamId);
    const others = list.filter((p) => !p.bday);
    if (others.length) {
      const pos = list.findIndex((p) => p.id === activeId);
      for (let i = 1; i <= list.length; i++) {
        const cand = list[(pos + i) % list.length];
        if (!cand.bday) {
          substitutedFor = activeId;
          activeId = cand.id;
          break;
        }
      }
    }
  }

  let focus = null;
  if (cell.mode === 'guess') {
    const fx = Number(entry.fokusX);
    const fy = Number(entry.fokusY);
    const ok = (v) => entry && v !== undefined && Number.isFinite(v) && v >= 0 && v <= 1;
    focus = {
      x: ok(fx) && entry.fokusX !== '' && entry.fokusX !== null ? fx : 0.2 + Math.random() * 0.6,
      y: ok(fy) && entry.fokusY !== '' && entry.fokusY !== null ? fy : 0.2 + Math.random() * 0.6,
    };
  }

  state.round = {
    id: rid(10),
    cellId: col.id,
    col: col.id,
    title: columnTitle(def, col.id, config),
    mode: col.mode,
    value: config.punkteProRunde,
    double: false,
    entryIdx: idx,
    entry,
    von,
    turnPlayerId: cur.playerId,
    activeId,
    activeTeamId: cur.teamId,
    substitutedFor,
    stage: 'ready',
    // Kurze Info (Kategorie + wer dran ist) mit Countdown, dann startet die Runde von selbst
    readyUntil: now + INTRO_MS,
    createdAt: now,
    timer: null,
    emojis: [],
    violation: null,
    steal: null,
    quizChoice: null,
    result: null,
    revealUntil: null,
    focus,
  };
}

const basePoints = (r) => r.value;

/** Ein einzelnes Emoji (Graphem mit Bildzeichen), keine Buchstaben oder Ziffern */
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
function isEmoji(x) {
  if (typeof x !== 'string' || !x || x.length > 24) return false;
  const parts = [...new Intl.Segmenter('de', { granularity: 'grapheme' }).segment(x)];
  return parts.length === 1 && EMOJI_RE.test(x) && !/[A-Za-z0-9]/.test(x);
}

function beginRound(r, config, now) {
  r.stage = 'running';
  r.readyUntil = null;
  r.timer = timerStart(config.rundendauerSekunden * 1000, now);
}

function toReveal(state, config, now, result) {
  const r = state.round;
  timerPause(r.timer, now);
  if (r.steal) timerPause(r.steal.timer, now);
  r.stage = 'reveal';
  r.result = result;
  r.revealUntil = now + config.aufloesungSekunden * 1000;
  if (result.teamId && result.points) state.scores[result.teamId] = (state.scores[result.teamId] || 0) + result.points;
}

function success(state, config, now) {
  const r = state.round;
  let points = basePoints(r);
  let stage = null;
  if (r.mode === 'guess') {
    stage = guessStage(r.timer, now);
    points = Math.round(points * GUESS_FACTORS[stage - 1]);
  }
  toReveal(state, config, now, { teamId: r.activeTeamId, points, how: 'erraten', guessStage: stage });
}

function failed(state, config, now, how) {
  const r = state.round;
  timerPause(r.timer, now);
  // Geklaut wird während der Runde (ab Hälfte der Zeit), darum hier direkt zur Auflösung
  toReveal(state, config, now, { teamId: null, points: 0, how });
}

/** Klauen erlaubt? Nur mit Klauen an und ab der Hälfte der Rundenzeit. */
export function stealOpen(r, config, now) {
  if (!config.klauen || !r || !r.timer) return false;
  if (r.stage === 'timeup') return true;
  if (r.stage !== 'running') return false;
  return r.timer.durMs - timerRemaining(r.timer, now) >= r.timer.durMs / 2;
}

function finishRound(state, config) {
  const r = state.round;
  if (!r) return;
  state.played = [...(state.played || []), { col: r.col, teamId: r.result?.teamId || null, points: r.result?.points || 0 }];
  state.lastResult = { col: r.col, ...r.result };
  state.round = null;
  advanceTurn(state, config);
}

const hasBirthday = (state) => state.players.some((p) => p.bday);

function evaluateQuiz(state, config, now) {
  const r = state.round;
  if (r.quizChoice === Number(r.entry.richtig)) success(state, config, now);
  else failed(state, config, now, r.quizChoice === null ? 'zeit' : 'falsch');
}

// ---------------------------------------------------------------- Zeitabläufe

/** Prüft zeitgesteuerte Übergänge. Gibt true zurück, wenn sich etwas geändert hat. */
export function tick(state, config0, now) {
  const config = withOptions(state, config0);
  const r = state.round;
  if (!r) return false;
  if (r.stage === 'ready' && r.readyUntil && now >= r.readyUntil) {
    beginRound(r, config, now);
    return true;
  }
  if (r.stage === 'running' && r.timer?.endsAt && now >= r.timer.endsAt) {
    timerPause(r.timer, now);
    if (r.mode === 'quiz') evaluateQuiz(state, config, now);
    // Sonst: anhalten, bis der Host entscheidet (Erraten, Geklaut, Regelverstoss, Niemand)
    else r.stage = 'timeup';
    return true;
  }
  if (r.stage === 'reveal' && r.revealUntil && now >= r.revealUntil) {
    finishRound(state, config);
    return true;
  }
  return false;
}

export function needsTick(state, now) {
  const r = state?.round;
  if (!r) return false;
  return (r.stage === 'ready' && r.readyUntil && now >= r.readyUntil) || (r.stage === 'running' && r.timer?.endsAt && now >= r.timer.endsAt) || (r.stage === 'reveal' && r.revealUntil && now >= r.revealUntil);
}

// ---------------------------------------------------------------- Aktionen

/**
 * Führt eine Aktion aus. actor = { role: 'tv'|'admin'|'player', playerId?, isAdmin }
 * Gibt optional ein Ergebnis-Objekt zurück (z.B. neue playerId).
 */
export function applyAction(state, config0, def, actor, type, payload = {}, now = Date.now(), suggestions = []) {
  const config = withOptions(state, config0);
  const me = actor.playerId ? state.players.find((p) => p.id === actor.playerId) : null;
  // Host-Spieler:in (👑 im Setup markiert) hat dieselben Rechte wie die Spielleitung
  const admin = actor.isAdmin || !!(me && me.host);
  // Setup vor Spielbeginn: direkt am TV (Laptop) ohne PIN, solange die Lobby offen ist
  const needSetup = () => {
    if (!admin && !(actor.role === 'tv' && state.phase === 'lobby')) fail('Das geht nur in der Lobby am TV oder in der Spielleitung.');
  };
  const r = state.round;
  const needAdmin = () => {
    if (!admin) fail('Nur die Spielleitung darf das.');
  };
  const isActive = () => admin || (me && r && me.id === r.activeId);
  const needActive = () => {
    if (!isActive()) fail('Das darf nur die aktive Person.');
  };
  const needStage = (...stages) => {
    if (!r || !stages.includes(r.stage)) fail('Das geht gerade nicht.');
  };

  switch (type) {
    // ---------- Lobby
    case 'join': {
      if (state.phase === 'final') fail('Das Spiel ist schon vorbei.');
      if (String(payload.pin || '').trim() !== state.gamePin) fail('Falscher Game-PIN.');
      const name = String(payload.name || '').trim().slice(0, 20);
      if (!name) fail('Bitte gib deinen Namen ein.');
      // Host: spielt nicht mit, ist in keinem Team; braucht die Admin-PIN
      if (payload.host) {
        if (!actor.isAdmin) fail('Falsche Admin-PIN.');
        const host = { id: rid(12), name, teamId: null, host: true, bday: false, fake: false, joinedAt: now };
        state.players.push(host);
        return { playerId: host.id };
      }
      if (!teamIds(config).includes(payload.teamId)) fail('Bitte wähle ein Team.');
      const player = { id: rid(12), name, teamId: payload.teamId, bday: false, fake: false, joinedAt: now };
      state.players.push(player);
      return { playerId: player.id };
    }
    case 'createTestPlayers': {
      if (!admin && state.phase !== 'lobby') fail('Testmodus nur in der Lobby.');
      if (state.players.some((p) => p.fake)) return;
      const names = ['Anna', 'Ben', 'Lea', 'Chris', 'Dana', 'Elias'];
      const ids = teamIds(config);
      names.forEach((name, i) => {
        state.players.push({ id: rid(12), name: name === 'Lea' ? config.geburtstagskind : name, teamId: ids[i % 2], bday: i === 2, fake: true, joinedAt: now + i });
      });
      return;
    }
    case 'renameTeam': {
      if (!teamIds(config).includes(payload.teamId)) fail('Unbekanntes Team.');
      if (!admin) {
        if (!me || me.teamId !== payload.teamId) fail('Du kannst nur den Namen deines eigenen Teams ändern.');
        if (state.phase !== 'lobby') fail('Teamnamen können nur vor dem Spielstart geändert werden.');
      }
      const name = String(payload.name || '').trim().slice(0, 24);
      if (!name) fail('Bitte gib einen Teamnamen ein.');
      state.teamNames = { ...(state.teamNames || {}), [payload.teamId]: name };
      return;
    }
    case 'movePlayer': {
      needSetup();
      const p = state.players.find((x) => x.id === payload.playerId);
      if (!p) fail('Unbekannte Person.');
      if (!teamIds(config).includes(payload.teamId)) fail('Unbekanntes Team.');
      p.teamId = payload.teamId;
      p.joinedAt = now; // ans Ende der Reihenfolge im neuen Team
      return;
    }
    case 'removePlayer': {
      needSetup();
      if (r && (r.activeId === payload.playerId)) fail('Die aktive Person kann während der Runde nicht entfernt werden.');
      state.players = state.players.filter((x) => x.id !== payload.playerId);
      return;
    }
    case 'renamePlayer': {
      needAdmin();
      const p = state.players.find((x) => x.id === payload.playerId);
      if (p && String(payload.name || '').trim()) p.name = String(payload.name).trim().slice(0, 20);
      return;
    }
    case 'setHost': {
      needSetup();
      const p = state.players.find((x) => x.id === payload.playerId);
      if (!p) fail('Unbekannte Person.');
      p.host = !!payload.value;
      return;
    }
    case 'setBirthday': {
      needSetup();
      const p = state.players.find((x) => x.id === payload.playerId);
      if (!p) fail('Unbekannte Person.');
      p.bday = !!payload.value;
      return;
    }
    case 'shuffleTeams': {
      needSetup();
      const ids = activeTeamIdsAll(config);
      const list = state.players.filter((p) => !(p.host && !p.teamId)).sort(() => Math.random() - 0.5);
      list.forEach((p, i) => {
        p.teamId = ids[i % ids.length];
        p.joinedAt = now + i;
      });
      return;
    }
    case 'setOptions': {
      needSetup();
      const o = { ...(state.options || {}) };
      const sec = Math.round(Number(payload.rundendauerSekunden));
      if (sec >= 10 && sec <= 600) o.rundendauerSekunden = sec;
      if (['waehlen', 'zufall'].includes(payload.kategorieModus)) o.kategorieModus = payload.kategorieModus;
      if (typeof payload.klauen === 'boolean') o.klauen = payload.klauen;
      state.options = o;
      return;
    }
    case 'startGame': {
      needSetup();
      if (state.phase !== 'lobby') fail('Das Spiel läuft schon.');
      if (activeTeams(state, config).length < 1) fail('Es hat noch niemand gejoint.');
      // Sauberer Start (auch nach einem Testspiel)
      state.practice = !!payload.practice;
      state.scores = Object.fromEntries(config.teams.map((t) => [t.id, 0]));
      state.usedSugg = [];
      state.played = [];
      state.turn = { teamIdx: 0, ptr: Object.fromEntries(config.teams.map((t) => [t.id, 0])) };
      state.phase = 'board';
      return;
    }
    case 'endPractice': {
      // Testspiel beenden: zurück ins Setup, Teams und Einstellungen bleiben
      if (!state.practice) fail('Es läuft kein Testspiel.');
      if (!admin && actor.role !== 'tv') fail('Nur am TV oder vom Host.');
      state.practice = false;
      state.round = null;
      state.phase = 'lobby';
      state.scores = Object.fromEntries(config.teams.map((t) => [t.id, 0]));
      state.usedSugg = [];
      state.played = [];
      state.turn = { teamIdx: 0, ptr: Object.fromEntries(config.teams.map((t) => [t.id, 0])) };
      return;
    }
    case 'newGame': {
      needAdmin();
      const fresh = newGame(config, state.options); // Setup-Optionen bleiben erhalten
      for (const k of Object.keys(state)) delete state[k];
      Object.assign(state, fresh);
      return;
    }
    case 'endGame': {
      needAdmin();
      state.round = null;
      state.phase = 'final';
      return;
    }
    case 'backToBoard': {
      needAdmin();
      if (state.phase === 'final') state.phase = 'board';
      return;
    }

    // ---------- Board
    case 'pick': {
      const cur = currentTurn(state, config);
      if (!admin && (!me || me.id !== cur.playerId)) fail('Du bist gerade nicht am Zug.');
      let colId = payload.colId;
      // Zufallsmodus (oder ausdrücklich gewünscht): Kategorie wird gezogen
      if (payload.random || (config.kategorieModus === 'zufall' && !admin)) {
        const avail = availability(state, config, def, suggestions);
        const options = def.columns.filter((c) => avail[c.id]?.available > 0);
        if (!options.length) fail('Es gibt keine Vorschläge mehr, die dein Team ziehen darf.');
        colId = pick(options).id;
      }
      startRound(state, config, def, colId, now, suggestions);
      return;
    }
    case 'skipPlayer': {
      needAdmin();
      if (r) fail('Zuerst die Runde beenden oder abbrechen.');
      advanceTurn(state, config);
      return;
    }
    case 'adjustScore': {
      needAdmin();
      if (!(payload.teamId in state.scores)) fail('Unbekanntes Team.');
      state.scores[payload.teamId] += Math.round(Number(payload.delta) || 0);
      return;
    }

    // ---------- Runde
    case 'start': {
      needStage('ready');
      needActive();
      beginRound(r, config, now);
      return;
    }
    case 'guessed': {
      needStage('running', 'timeup');
      needActive();
      if (r.stage === 'timeup') needAdmin(); // nach Ablauf entscheidet nur der Host
      if (r.mode === 'quiz') fail('Im Quiz bitte eine Antwort wählen.');
      success(state, config, now);
      return;
    }
    case 'giveUp': {
      needStage('running', 'ready');
      needActive();
      failed(state, config, now, 'aufgegeben');
      return;
    }
    case 'quizAnswer': {
      needStage('running');
      needActive();
      if (r.mode !== 'quiz') fail('Kein Quiz.');
      const choice = Number(payload.choice);
      if (!(choice >= 0 && choice <= 3)) fail('Ungültige Antwort.');
      r.quizChoice = choice;
      timerPause(r.timer, now);
      if (hasBirthday(state)) r.stage = 'quizConfirm';
      else evaluateQuiz(state, config, now);
      return;
    }
    case 'quizConfirm': {
      needStage('quizConfirm');
      if (!admin && !me?.bday) fail('Das bestätigt das Geburtstagskind.');
      evaluateQuiz(state, config, now);
      return;
    }
    case 'violation': {
      needStage('running');
      if (!admin) {
        if (!me) fail('Unbekannte Person.');
        if (me.teamId === r.activeTeamId) fail('Nur Gegner:innen können einen Regelverstoss melden.');
      }
      timerPause(r.timer, now);
      r.stage = 'violation';
      r.violation = { by: me?.id || null, byName: me?.name || 'Spielleitung', at: now };
      return;
    }
    case 'violationConfirm': {
      needAdmin();
      needStage('violation');
      failed(state, config, now, 'regelverstoss');
      return;
    }
    case 'violationReject': {
      needAdmin();
      needStage('violation');
      r.stage = 'running';
      r.violation = null;
      timerResume(r.timer, now);
      return;
    }
    case 'skipWord': {
      // Aktive Person kennt das Wort nicht: anderes Wort aus derselben Kategorie (max. 2x pro Runde)
      needStage('ready', 'running');
      needActive();
      if (r.mode === 'quiz' || r.mode === 'guess') fail('In diesem Modus gibt es kein nächstes Wort.');
      if ((r.skips || 0) >= MAX_SKIPS) fail('Du hast schon 2-mal gewechselt.');
      const skipped = [...(r.skipped || []), r.entryIdx];
      const open = openSuggestions(state, r.col, suggestions).filter((x) => !skipped.includes(x.id));
      const pool = fairPool(state, config, open, r.activeTeamId);
      if (!pool.length) fail('In dieser Kategorie gibt es kein anderes Wort mehr.');
      const next = pick(pool);
      // Altes Wort zurück in den Topf (kann später nochmal drankommen), neues als gespielt markieren
      state.usedSugg = [...(state.usedSugg || []).filter((id) => id !== r.entryIdx), next.id];
      r.skipped = skipped;
      r.skips = (r.skips || 0) + 1;
      r.entryIdx = next.id;
      r.entry = fillName(next.entry, config.geburtstagskind);
      r.von = next.von;
      r.emojis = [];
      return { skipped: true, mode: r.mode, roundId: r.id };
    }
    case 'noPoints': {
      // Host nach Ablauf der Zeit (oder jederzeit): Regelverstoss oder niemand hat's erraten
      needAdmin();
      needStage('running', 'timeup', 'violation');
      toReveal(state, config, now, { teamId: null, points: 0, how: payload.how === 'regelverstoss' ? 'regelverstoss' : 'zeit' });
      return;
    }
    case 'stolen': {
      // Spielleitung: ein Gegner-Team hat den Begriff ab der Hälfte der Zeit erraten
      needAdmin();
      needStage('running', 'timeup');
      if (!config.klauen) fail('Klauen ist ausgeschaltet.');
      if (!stealOpen(r, config, now)) fail('Klauen ist erst ab der Hälfte der Zeit erlaubt.');
      if (!teamIds(config).includes(payload.teamId) || payload.teamId === r.activeTeamId) fail('Bitte ein Gegner-Team wählen.');
      toReveal(state, config, now, { teamId: payload.teamId, points: Math.round(basePoints(r) / 2), how: 'geklaut' });
      return;
    }
    case 'pauseTimer': {
      needAdmin();
      if (!r) fail('Keine Runde aktiv.');
      if (r.stage === 'steal') timerPause(r.steal.timer, now);
      else timerPause(r.timer, now);
      r.paused = true;
      return;
    }
    case 'resumeTimer': {
      needAdmin();
      if (!r) fail('Keine Runde aktiv.');
      if (r.stage === 'steal') timerResume(r.steal.timer, now);
      else if (r.stage === 'running') timerResume(r.timer, now);
      r.paused = false;
      return;
    }
    case 'abortRound': {
      needAdmin();
      if (!r) fail('Keine Runde aktiv.');
      // Punkte einer bereits laufenden Auflösung zurücknehmen
      if (r.stage === 'reveal' && r.result?.teamId && r.result.points) state.scores[r.result.teamId] -= r.result.points;
      state.round = null; // Feld bleibt frei, Eintrag gilt als verbraucht
      return;
    }
    case 'next': {
      needStage('reveal');
      if (!admin && actor.role !== 'tv') fail('Nur Spielleitung oder TV.');
      finishRound(state, config);
      return;
    }
    case 'emoji': {
      needStage('running', 'violation');
      if (!isActive()) fail('Nur die aktive Person.');
      if (r.mode !== 'emoji') fail('Kein Emoji-Modus.');
      if (payload.op === 'add' && typeof payload.emoji === 'string' && payload.emoji.length <= 16 && r.emojis.length < 60) r.emojis.push(payload.emoji);
      if (payload.op === 'undo') r.emojis.pop();
      if (payload.op === 'clear') r.emojis = [];
      // Handy-Tastatur: ganzer Inhalt, nur echte Emojis (keine Buchstaben/Zahlen)
      if (payload.op === 'set' && Array.isArray(payload.emojis)) r.emojis = payload.emojis.filter(isEmoji).slice(0, 60);
      return;
    }
    default:
      fail(`Unbekannte Aktion: ${type}`);
  }
}

// ---------------------------------------------------------------- Sichten

function revealInfo(r) {
  const e = r.entry || {};
  return {
    begriff: e.begriff || e.loesung || null,
    verboten: e.verboten || null,
    kategorie: e.kategorie || null,
    loesung: e.loesung || null,
    frage: e.frage || null,
    optionen: e.optionen || null,
    richtig: r.mode === 'quiz' ? Number(e.richtig) : null,
    von: r.von || null,
  };
}

function publicRound(r) {
  if (!r) return null;
  const e = r.entry || {};
  const out = {
    id: r.id,
    cellId: r.cellId,
    col: r.col,
    title: r.title,
    mode: r.mode,
    value: r.value,
    double: r.double,
    stage: r.stage,
    activeId: r.activeId,
    activeTeamId: r.activeTeamId,
    substitutedFor: r.substitutedFor,
    timer: r.timer,
    paused: !!r.paused,
    emojis: r.emojis,
    wordId: r.entryIdx, // wechselt bei "Nächstes Wort" (Handy leert dann Zeichnung/Emojis)
    skipsLeft: MAX_SKIPS - (r.skips || 0),
    violation: r.violation,
    steal: r.steal,
    result: r.result,
    revealUntil: r.revealUntil,
    readyUntil: r.readyUntil || null,
  };
  if (r.mode === 'guess') out.guess = { kategorie: e.kategorie || 'Bild', focus: r.focus };
  if (r.mode === 'quiz' && r.stage !== 'ready') out.quiz = { frage: e.frage, optionen: e.optionen, choice: r.quizChoice };
  if (r.stage === 'reveal') out.reveal = revealInfo(r);
  return out;
}

export function buildView(state, config0, ctx) {
  const config = withOptions(state, config0);
  const { role, playerId, isAdmin, now, seen = {}, extra = {}, def, suggestions = [] } = ctx;
  const avail = availability(state, config, def, suggestions);
  const ONLINE_MS = 15000;
  const view = {
    v: state._v,
    gameId: state.gameId,
    now,
    role,
    phase: state.phase,
    gamePin: state.gamePin,
    title: config.spieltitel,
    bdayName: config.geburtstagskind,
    klauen: config.klauen,
    roundSeconds: config.rundendauerSekunden,
    teams: config.teams.map((t) => ({ ...t, name: state.teamNames?.[t.id] || t.name, score: state.scores[t.id] || 0 })),
    players: state.players.map((p) => ({ id: p.id, name: p.name, teamId: p.teamId, bday: p.bday, host: !!p.host, fake: p.fake, online: p.fake || now - (seen[p.id] || 0) < ONLINE_MS })),
    board: {
      columns: def.columns.map((c) => ({ id: c.id, mode: c.mode, title: fillName(c.title, config.geburtstagskind), ...avail[c.id] })),
    },
    points: config.punkteProRunde,
    practice: !!state.practice,
    options: { rundendauerSekunden: config.rundendauerSekunden, kategorieModus: config.kategorieModus || 'waehlen', klauen: config.klauen },
    playedCount: (state.played || []).length,
    totalRemaining: Object.values(avail).reduce((a, x) => a + x.remaining, 0),
    current: currentTurn(state, config),
    round: publicRound(state.round),
    started: state.phase !== 'lobby',
    ...extra,
  };
  if (state.phase === 'final') view.finaltext = config.finaltext;

  if (isAdmin) {
    view.isAdmin = true;
    if (state.round) {
      view.round.secret = revealInfo(state.round);
      view.round.stealTeamId = stealTeamFor(state, config);
    }
  }

  if (role === 'player') {
    const me = state.players.find((p) => p.id === playerId) || null;
    view.askedFor = playerId || null;
    view.me = me ? { id: me.id, name: me.name, teamId: me.teamId, bday: me.bday, host: !!me.host } : null;
    // Host-Spieler:in: Lösung nur, wenn ein anderes Team dran ist (sonst wäre es unfair)
    if (me?.host && state.round) {
      const canSee = me.teamId !== state.round.activeTeamId;
      view.hostInfo = { canSee, secret: canSee ? revealInfo(state.round) : null };
    }
    const r = state.round;
    if (me && r) {
      const e = r.entry || {};
      let sees = 'team';
      if (me.id === r.activeId) sees = 'active';
      else if (me.teamId === r.activeTeamId) sees = 'team';
      else sees = 'opponent';
      const secret = {};
      if (r.mode === 'quiz') {
        if (me.bday) {
          secret.richtig = Number(e.richtig);
          if (me.teamId === r.activeTeamId) secret.bench = true;
        }
      } else if (r.mode === 'guess') {
        // Bild: alle raten, niemand ausser dem Host kennt die Lösung
      } else if (sees === 'active') {
        // Nur die aktive Person sieht den Begriff; Teammates und Gegner sehen gleich viel (nichts)
        secret.begriff = e.begriff;
        if (r.mode === 'tabu') secret.verboten = e.verboten || [];
      }
      view.mySide = sees;
      view.secret = secret;
    }
  }
  return view;
}
