import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { guessStage, postAction, useGame, useNow, GUESS_FACTORS, stealInfo } from '../api';
import { AnimatedNumber, BackButton, Background, Confetti, DrawView, GuessImage, TimerRing, modeOf, playerOf, teamOf } from '../components';
import { HOW_TEXT, modeInfo } from '../modes';
import { audioReady, sfx, unlockAudio } from '../sound';
import type { Round, View } from '../types';

function useStageScale() {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const f = () => setScale(Math.min(window.innerWidth / 1920, window.innerHeight / 1080));
    f();
    window.addEventListener('resize', f);
    return () => window.removeEventListener('resize', f);
  }, []);
  return scale;
}

export function joinUrl(view: View) {
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
  const base = local && view.lanUrl ? view.lanUrl : location.origin;
  return `${base}/join?pin=${view.gamePin}`;
}

export default function Tv() {
  const params = new URLSearchParams(location.search);
  const test = params.get('test') === '1';
  const { view, act, offline } = useGame({ role: 'tv' }, 500);
  const scale = useStageScale();
  const [soundOn, setSoundOn] = useState(audioReady());
  const [resumeOk, setResumeOk] = useState<string | null>(() => sessionStorage.getItem('leagame.resumeOk'));
  const testDone = useRef(false);

  useEffect(() => {
    if (test && view && view.phase === 'lobby' && !view.players.some((p) => p.fake) && !testDone.current) {
      testDone.current = true;
      act('createTestPlayers').catch(() => {});
    }
  }, [test, view, act]);

  // "Fortsetzen?" nur fragen, wenn beim Öffnen schon ein Spiel mit Fortschritt existiert
  useEffect(() => {
    if (view && view.gameId !== resumeOk && !(view.started || view.players.some((p) => !p.fake))) {
      sessionStorage.setItem('leagame.resumeOk', view.gameId);
      setResumeOk(view.gameId);
    }
  }, [view?.gameId]);

  if (!view) return <div className="tv-viewport"><Background /></div>;

  const needResume = view.gameId !== resumeOk && (view.started || view.players.some((p) => !p.fake)) && view.phase !== 'final';

  const confirmResume = () => {
    sessionStorage.setItem('leagame.resumeOk', view.gameId);
    setResumeOk(view.gameId);
  };
  const newGame = async () => {
    const pin = window.prompt('Neues Spiel starten: Admin-PIN eingeben');
    if (!pin) return;
    try {
      const res = await postAction({ role: 'admin', pin }, 'newGame');
      sessionStorage.setItem('leagame.resumeOk', res.view.gameId);
      setResumeOk(res.view.gameId);
    } catch (e: any) {
      alert(e.message);
    }
  };

  return (
    <div className="tv-viewport" onClick={() => { unlockAudio(); setSoundOn(true); }}>
      <Background count={14} />
      <div className="tv-stage" style={{ transform: `translate(-50%, -50%) scale(${scale})` }}>
        {view.phase === 'lobby' && <Lobby view={view} act={act} />}
        {view.phase === 'lobby' && <BackButton style={{ position: 'absolute', left: 24, top: 20, zIndex: 40, fontSize: 22 }} />}
        {view.phase === 'board' && <BoardScreen view={view} />}
        {view.practice && view.phase === 'board' && (
          <div className="practice-bar">
            <span>🧪 Testspiel</span>
            <button
              className="btn small"
              onClick={async () => {
                if (!confirm('Testspiel beenden und zurück zum Setup?')) return;
                try {
                  await act('endPractice');
                } catch (e: any) {
                  alert(e.message);
                }
              }}
            >
              ⏹ Beenden
            </button>
          </div>
        )}
        {view.phase === 'final' && <Final view={view} />}
        <TvSounds view={view} />
        {needResume && (
          <div className="overlay-msg" onClick={(e) => e.stopPropagation()}>
            <div className="panel" style={{ padding: 60, textAlign: 'center', width: 1100 }}>
              <div className="big-text" style={{ fontSize: 72 }}>Gespeichertes Spiel fortsetzen?</div>
              <p className="mid-text muted" style={{ fontSize: 36 }}>
                {view.players.length} Spieler:innen · {view.playedCount} Runden gespielt
              </p>
              <div style={{ display: 'flex', gap: 30, justifyContent: 'center' }}>
                <button className="btn big" style={{ width: 420 }} onClick={() => { unlockAudio(); setSoundOn(true); confirmResume(); }}>
                  ▶️ Fortsetzen
                </button>
                <button className="btn big ghost" style={{ width: 420 }} onClick={newGame}>
                  🆕 Neues Spiel
                </button>
              </div>
            </div>
          </div>
        )}
        {!soundOn && !needResume && (
          <div style={{ position: 'absolute', ...(view.phase === 'lobby' ? { left: 30, bottom: 20 } : { left: 30, top: 20 }), zIndex: 40, fontSize: 24 }} className="pill">
            🔇 Klicke irgendwo, um den Ton einzuschalten
          </div>
        )}
        {offline && (
          <div style={{ position: 'absolute', left: 30, bottom: 24, zIndex: 40, background: '#FF4D5E' }} className="pill">
            ⚠️ Keine Verbindung zum Server …
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Lobby
// ---------------------------------------------------------------- Lobby = Setup vor dem Spiel
const ROUND_TIMES = [30, 45, 60, 90, 120];

function Lobby({ view, act }: { view: View; act: (type: string, payload?: any) => Promise<any> }) {
  const url = joinUrl(view);
  const [svg, setSvg] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    QRCode.toString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#2A1E5C', light: '#FFFFFF' } }).then(setSvg);
  }, [url]);
  const shown = url.replace(/^https?:\/\//, '').replace(/\?pin=\d+$/, '');
  const run = async (type: string, payload: any = {}) => {
    try {
      await act(type, payload);
      setMsg(null);
    } catch (e: any) {
      setMsg(e.message);
    }
  };
  const nextTeam = (teamId: string) => {
    const i = view.teams.findIndex((t) => t.id === teamId);
    return view.teams[(i + 1) % view.teams.length].id;
  };
  const o = view.options;
  const emptyTeam = view.teams.find((t) => !view.players.some((p) => p.teamId === t.id));
  return (
    <div className="tv-setup">
      <div className="setup-left">
        <h1 className="title" style={{ fontSize: 64, margin: 0, textAlign: 'center', lineHeight: 1.05 }}>
          {view.title}
        </h1>
        <div className="qr-box" style={{ width: 400, height: 400 }} dangerouslySetInnerHTML={{ __html: svg }} />
        <div style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 32 }} className="muted">
            Scannen oder öffnen:
          </div>
          <div style={{ fontSize: 36, fontWeight: 800, wordBreak: 'break-all' }}>{shown}</div>
        </div>
        <div className="panel" style={{ textAlign: 'center', padding: '10px 48px' }}>
          <div style={{ fontSize: 32 }}>Game-PIN</div>
          <div className="pin-big" style={{ fontSize: 104 }}>
            {view.gamePin}
          </div>
        </div>
      </div>

      <div className="setup-right">
        <div className="setup-box" style={{ flex: 1, minHeight: 0 }}>
          <div className="setup-head">
            <span>
              👥 Teams ({view.players.filter((p) => p.teamId).length} dabei)
              {view.players.some((p) => p.host && !p.teamId) && (
                <span style={{ fontSize: 30, color: '#FFCB2D', marginLeft: 20 }}>👑 Host: {view.players.filter((p) => p.host && !p.teamId).map((p) => p.name).join(', ')}</span>
              )}
            </span>
            <button className="btn ghost setup-btn" onClick={() => run('shuffleTeams')} disabled={view.players.length < 2}>
              🔀 Zufällig verteilen
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.min(view.teams.length, 4)}, 1fr)`, gap: 20, flex: 1, minHeight: 0 }}>
            {view.teams.map((t) => (
              <div className="team-col" key={t.id} style={{ '--tc': t.farbe, padding: '14px 18px' } as any}>
                <h2 style={{ fontSize: 40 }}>
                  <span>{t.name}</span>
                  <span>{view.players.filter((p) => p.teamId === t.id).length}</span>
                </h2>
                <div className="chips" style={{ overflowY: 'auto' }}>
                  {view.players
                    .filter((p) => p.teamId === t.id)
                    .map((p) => (
                      <span key={p.id} className={`pill setup-chip ${p.online ? '' : 'offline'}`} style={{ borderColor: t.farbe }} onClick={() => run('movePlayer', { playerId: p.id, teamId: nextTeam(t.id) })} title="Klicken = ins nächste Team">
                        {p.name}
                        <button
                          className={`bday-toggle ${p.bday ? 'on' : ''}`}
                          title="Geburtstagskind"
                          onClick={(e) => {
                            e.stopPropagation();
                            run('setBirthday', { playerId: p.id, value: !p.bday });
                          }}
                        >
                          🎂
                        </button>

                      </span>
                    ))}
                  {!view.players.some((p) => p.teamId === t.id) && <span className="muted" style={{ fontSize: 30 }}>noch niemand</span>}
                </div>
              </div>
            ))}
          </div>
          <div className="muted" style={{ fontSize: 26 }}>
            Name anklicken = ins andere Team · 🎂 = Geburtstagskind markieren
          </div>
        </div>

        <div className="setup-box">
          <div className="setup-row">
            <span className="setup-label">⏱️ Rundenzeit</span>
            {ROUND_TIMES.map((t) => (
              <button key={t} className={`btn setup-btn ${o.rundendauerSekunden === t ? '' : 'ghost'}`} onClick={() => run('setOptions', { rundendauerSekunden: t })}>
                {t}s
              </button>
            ))}
          </div>
          <div className="setup-row">
            <span className="setup-label">🗂️ Kategorien</span>
            <button className={`btn setup-btn ${o.kategorieModus !== 'zufall' ? '' : 'ghost'}`} onClick={() => run('setOptions', { kategorieModus: 'waehlen' })}>
              👆 Selbst wählen
            </button>
            <button className={`btn setup-btn ${o.kategorieModus === 'zufall' ? '' : 'ghost'}`} onClick={() => run('setOptions', { kategorieModus: 'zufall' })}>
              🎲 Zufällig
            </button>
          </div>
          <div className="setup-row">
            <span className="setup-label">🦝 Klauen</span>
            <button className={`btn setup-btn ${o.klauen ? '' : 'ghost'}`} onClick={() => run('setOptions', { klauen: true })}>
              An
            </button>
            <button className={`btn setup-btn ${!o.klauen ? '' : 'ghost'}`} onClick={() => run('setOptions', { klauen: false })}>
              Aus
            </button>
          </div>
        </div>

        <div className="setup-start">
          <div style={{ fontSize: 30, flex: 1 }}>
            {view.totalRemaining > 0 ? `🎯 ${view.totalRemaining} Vorschläge bereit` : <span style={{ color: '#FFB3BB' }}>⚠️ Noch keine angenommenen Vorschläge</span>}
            {emptyTeam && view.players.length > 0 && <div style={{ color: '#FFE08A' }}>{emptyTeam.name} ist noch leer</div>}
            {msg && <div style={{ color: '#FFB3BB' }}>{msg}</div>}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: 520 }}>
            <button className="btn huge" style={{ width: '100%' }} disabled={view.players.length === 0} onClick={() => run('startGame')}>
              ▶️ Spiel starten
            </button>
            <button className="btn ghost setup-btn" style={{ width: '100%' }} disabled={view.players.length === 0} onClick={() => run('startGame', { practice: true })}>
              🧪 Testspiel mit Testwörtern
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Board
function ScoreBar({ view }: { view: View }) {
  return (
    <div className="scorebar">
      {view.teams.map((t) => (
        <div key={t.id} className={`score-card ${view.current.teamId === t.id && !view.round ? 'turn' : ''}`} style={{ '--tc': t.farbe } as any}>
          <span className="name">{t.name}</span>
          <span className="pts">
            <AnimatedNumber value={t.score} />
          </span>
        </div>
      ))}
    </div>
  );
}

function BoardScreen({ view }: { view: View }) {
  const modes = modeInfo(view.bdayName);
  const cur = playerOf(view, view.current.playerId);
  const curTeam = teamOf(view, view.current.teamId);
  const cols = view.board.columns;
  // Kacheln in 1–3 Reihen anordnen, damit alles ohne Scrollen passt
  const perRow = cols.length <= 4 ? cols.length : Math.ceil(cols.length / (cols.length <= 8 ? 2 : 3));
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <ScoreBar view={view} />
      <div className="tv-cats" style={{ gridTemplateColumns: `repeat(${perRow}, 1fr)` }}>
        {cols.map((col) => (
          <div key={col.id} data-cell={col.id} className={`tv-cat ${col.remaining ? '' : 'empty'} ${view.round?.col === col.id ? 'picked' : ''}`} style={{ '--mc': modes[col.mode].color } as any}>
            <span className="ic">{modes[col.mode].icon}</span>
            <span className="t">{col.title}</span>
            <span className="n">{col.remaining ? `noch ${col.remaining}` : 'leer'}</span>
          </div>
        ))}
      </div>
      <div className="turnbar">
        {cur ? (
          <>
            Runde {view.playedCount + 1} · Am Zug: <b>{cur.name}</b> <span style={{ color: curTeam?.farbe }}>({curTeam?.name})</span> {view.options.kategorieModus === 'zufall' ? 'zieht eine Kategorie' : 'wählt eine Kategorie'}
          </>
        ) : (
          'Warte auf Spieler:innen …'
        )}
      </div>
      {view.round && <RoundOverlay view={view} round={view.round} />}
    </div>
  );
}

// ---------------------------------------------------------------- Runde
function RoundOverlay({ view, round }: { view: View; round: Round }) {
  const mode = modeOf(view, round.mode);
  const active = playerOf(view, round.activeId);
  const team = teamOf(view, round.activeTeamId);
  const cardRef = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState(false);

  // Feld fliegt vom Board in die Mitte
  useLayoutEffect(() => {
    const card = cardRef.current;
    const cell = document.querySelector(`[data-cell="${round.cellId}"]`) as HTMLElement | null;
    if (!card || !cell) return;
    const a = cell.getBoundingClientRect();
    const b = card.getBoundingClientRect();
    const k = b.width / card.offsetWidth; // Bildschirm-Skalierung
    const dx = (a.left + a.width / 2 - (b.left + b.width / 2)) / k;
    const dy = (a.top + a.height / 2 - (b.top + b.height / 2)) / k;
    card.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${a.width / b.width})`, borderRadius: '24px', opacity: 0.6 },
        { transform: 'translate(0,0) scale(1)', borderRadius: '40px', opacity: 1 },
      ],
      { duration: 650, easing: 'cubic-bezier(.3,1.25,.5,1)' },
    );
    if (round.double) {
      setFlash(true);
      const t = setTimeout(() => setFlash(false), 1500);
      return () => clearTimeout(t);
    }
  }, [round.id]);

  const success = round.stage === 'reveal' && !!round.result?.points;

  return (
    <div className="round-overlay">
      <div className="round-card" ref={cardRef} style={{ '--mc': mode.color } as any}>
        <div className="round-head">
          <span className="icon-box" style={{ width: 80, height: 80, fontSize: 52 }}>
            {mode.icon}
          </span>
          <span>{round.title || mode.label}</span>
          <span className="val">
            {round.mode === 'guess' ? `bis ${round.value * 2}` : round.value} Punkte
          </span>
        </div>
        <div className="round-body">
          <RoundContent view={view} round={round} />
          {['running', 'violation', 'quizConfirm', 'timeup'].includes(round.stage) && (
            <div className="round-side">
              <TimerRing timer={round.timer} sounds={round.stage === 'running'} paused={round.paused} />
              {round.mode === 'guess' && <GuessPoints round={round} />}
              <div style={{ fontSize: 34, textAlign: 'center' }}>
                <b style={{ color: team?.farbe }}>{team?.name}</b>
                <br />
                {round.mode === 'quiz' ? `${active?.name} wählt` : `${active?.name} ist dran`}
              </div>
            </div>
          )}
        </div>
        {round.stage === 'violation' && (
          <Banner color="#FF4D5E">
            🚨 Regelverstoss gemeldet von {round.violation?.byName}! Die Spielleitung entscheidet …
          </Banner>
        )}
        {round.stage === 'quizConfirm' && <Banner color="#B57BFF">🎂 {view.bdayName} prüft die Antwort …</Banner>}
        {round.stage === 'timeup' ? <Banner color="#FF4D5E">⏰ Zeit um! Der Host entscheidet …</Banner> : <StealBanner view={view} round={round} />}
        <Confetti fire={success ? round.id : null} />
      </div>
      {flash && (
        <div className="double-flash">
          <div>DOPPELT!</div>
        </div>
      )}
    </div>
  );
}

function StealBanner({ view, round }: { view: View; round: Round }) {
  const now = useNow(4);
  const st = stealInfo(view, round, now);
  const prev = useRef(false);
  useEffect(() => {
    if (st.open && !prev.current) sfx.steal();
    prev.current = st.open;
  }, [st.open]);
  if (!st.open) return null;
  const others = view.teams.filter((t) => t.id !== round.activeTeamId);
  return <Banner color="#FFCB2D">🦝 Klauen erlaubt! {others.map((t) => t.name).join(' & ')} {others.length > 1 ? 'dürfen' : 'darf'} jetzt mitraten</Banner>;
}

function Banner({ children, color }: { children: any; color: string }) {
  return (
    <div style={{ background: color, padding: '18px 30px', fontSize: 46, fontWeight: 700, textAlign: 'center', textShadow: '0 3px 0 rgba(0,0,0,.25)', animation: 'popin .4s' }}>
      {children}
    </div>
  );
}

function GuessPoints({ round }: { round: Round }) {
  const now = useNow(4);
  const stage = guessStage(round.timer, now);
  const pts = Math.round(round.value * GUESS_FACTORS[stage - 1]);
  return (
    <div className="panel blue" style={{ textAlign: 'center', padding: '12px 24px' }}>
      <div style={{ fontSize: 30 }}>Stufe {stage}/4</div>
      <div style={{ fontSize: 72, fontWeight: 700 }}>{pts}</div>
      <div style={{ fontSize: 26 }}>Punkte</div>
    </div>
  );
}

function RoundContent({ view, round }: { view: View; round: Round }) {
  const active = playerOf(view, round.activeId);
  const team = teamOf(view, round.activeTeamId);
  const now = useNow(4);
  const sub = playerOf(view, round.substitutedFor);

  if (round.stage === 'ready') {
    const left = round.readyUntil ? Math.max(0, Math.ceil((round.readyUntil - now) / 1000)) : null;
    const m = modeOf(view, round.mode);
    return (
      <div className="round-main" style={{ gap: 14 }}>
        <div className="mid-text" style={{ fontSize: 44 }}>
          Kategorie
        </div>
        <div className="big-text" style={{ fontSize: 110 }}>
          {m.icon} {round.title || m.label}
        </div>
        <div className="mid-text">
          dran ist <b style={{ color: '#FFCB2D' }}>{active?.name}</b> <span style={{ color: team?.farbe }}>({team?.name})</span>
        </div>
        {sub && (
          <div className="mid-text" style={{ fontSize: 40 }}>
            🎂 {sub.name} darf hier nicht mithelfen – {active?.name} übernimmt!
          </div>
        )}
        <div style={{ fontSize: 36 }} className="muted">
          {m.rule}
        </div>
        {left !== null && (
          <div className="intro-count" key={left}>
            {left}
          </div>
        )}
      </div>
    );
  }

  if (round.stage === 'reveal') return <Reveal view={view} round={round} />;

  switch (round.mode) {
    case 'malen':
      return (
        <div className="round-main">
          <DrawView roundId={round.id} live />
        </div>
      );
    case 'emoji':
      return (
        <div className="round-main">
          {round.emojis.length === 0 && <div className="mid-text muted">{active?.name} tippt Emojis …</div>}
          <div className="emoji-row">
            {round.emojis.map((e, i) => (
              <span key={i}>{e}</span>
            ))}
          </div>
        </div>
      );
    case 'guess':
      return (
        <div className="round-main" style={{ gap: 12 }}>
          <div className="mid-text" style={{ fontSize: 64, fontWeight: 700 }}>
            Guess the {round.guess?.kategorie}
          </div>
          <GuessImage roundId={round.id} focus={round.guess!.focus} stage={round.stage === 'steal' ? 4 : guessStage(round.timer, now)} maxH={640} maxW={1240} />
        </div>
      );
    case 'quiz':
      return (
        <div className="round-main" style={{ alignItems: 'stretch' }}>
          <div className="mid-text" style={{ fontWeight: 700, fontSize: 60 }}>
            {round.quiz?.frage}
          </div>
          <div className="quiz-grid">
            {round.quiz?.optionen.map((o, i) => (
              <div key={i} className={`quiz-opt ${round.quiz?.choice === i ? 'chosen' : ''}`}>
                <span className="letter">{'ABCD'[i]}</span>
                {o}
              </div>
            ))}
          </div>
        </div>
      );
    default:
      return (
        <div className="round-main">
          <div className="big-text">{round.mode === 'tabu' ? `${active?.name} erklärt` : round.mode === 'summen' ? `${active?.name} summt` : `${active?.name} spielt vor`}</div>
          <div className="mid-text" style={{ color: team?.farbe }}>
            {team?.name}: Rate laut!
          </div>
          <div style={{ fontSize: 120 }}>{round.mode === 'tabu' ? '🗣️' : round.mode === 'summen' ? '🎵' : '🙊'}</div>
        </div>
      );
  }
}

function Reveal({ view, round }: { view: View; round: Round }) {
  const r = round.result!;
  const info = round.reveal!;
  const winner = teamOf(view, r.teamId);
  const ok = !!r.points;
  return (
    <div className="round-main" style={{ gap: 16 }}>
      {round.mode === 'guess' && <GuessImage roundId={round.id} focus={round.guess!.focus} stage={4} maxH={480} maxW={900} />}
      {round.mode === 'emoji' && (
        <div className="emoji-row" style={{ fontSize: 80 }}>
          {round.emojis.map((e, i) => (
            <span key={i}>{e}</span>
          ))}
        </div>
      )}
      {round.mode === 'quiz' ? (
        <>
          <div className="mid-text" style={{ fontWeight: 700 }}>
            {info.frage}
          </div>
          <div className="quiz-grid">
            {info.optionen?.map((o, i) => (
              <div key={i} className={`quiz-opt ${i === info.richtig ? 'correct' : 'wrong'} ${round.quiz?.choice === i ? 'chosen' : ''}`}>
                <span className="letter">{'ABCD'[i]}</span>
                {o}
              </div>
            ))}
          </div>
        </>
      ) : (
        <div className="big-text" style={{ fontSize: round.mode === 'guess' ? 80 : 120 }}>
          {info.begriff}
        </div>
      )}
      {round.mode === 'tabu' && info.verboten && <div style={{ fontSize: 34 }} className="muted">Verboten: {info.verboten.join(' · ')}</div>}
      {info.von && <div style={{ fontSize: 34 }} className="muted">💡 Vorschlag von {info.von}</div>}
      <div className="result-badge" style={{ background: ok ? winner?.farbe : 'rgba(42,30,92,.6)' }}>
        {ok ? `${HOW_TEXT[r.how]} +${r.points} für ${winner?.name}` : `${HOW_TEXT[r.how]}${r.stealFailed ? ' – auch Klauen ging daneben' : ''} – keine Punkte`}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Finale
function Final({ view }: { view: View }) {
  const sorted = useMemo(() => [...view.teams].sort((a, b) => b.score - a.score), [view.teams]);
  const order = sorted.length >= 3 ? [sorted[1], sorted[0], sorted[2], ...sorted.slice(3)] : [sorted[1], sorted[0]];
  const heights = [480, 380, 300, 220]; // nach Rang
  const medal = ['🥇', '🥈', '🥉', '🎈'];
  const [burst, setBurst] = useState(1);
  useEffect(() => {
    const t = setInterval(() => setBurst((b) => b + 1), 5200);
    return () => clearInterval(t);
  }, []);
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '40px 60px', gap: 24 }}>
      <h1 className="title" style={{ fontSize: 96, margin: 0 }}>
        🏆 {sorted[0]?.score === sorted[1]?.score ? 'Unentschieden!' : `${sorted[0]?.name} gewinnt!`}
      </h1>
      <div style={{ display: 'flex', gap: 60, alignItems: 'flex-end', width: '100%', justifyContent: 'center', flex: 1, minHeight: 0 }}>
        <div className="podium">
          {order.map((t, i) => {
            const rank = sorted.filter((x) => x.score > t.score).length; // Gleichstand = gleicher Platz
            return (
              <div key={t.id} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                <div style={{ fontSize: 44, fontWeight: 700, marginBottom: 10 }}>{t.name}</div>
                <div className="step" style={{ '--tc': t.farbe, height: heights[rank] ?? 200, animationDelay: `${i * 0.15}s` } as any}>
                  <div className="place">{medal[rank]}</div>
                  <div style={{ fontSize: 72, fontWeight: 700 }}>
                    <AnimatedNumber value={t.score} duration={1500} />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        {view.hasFinalePhoto && <img src="/api/image?finale=1" alt="" style={{ maxHeight: 520, maxWidth: 620, borderRadius: 32, boxShadow: '0 20px 50px rgba(0,0,0,.4)', border: '10px solid #fff', transform: 'rotate(2deg)' }} />}
      </div>
      <div className="panel" style={{ fontSize: 44, textAlign: 'center', maxWidth: 1600, lineHeight: 1.25 }}>
        {view.finaltext}
      </div>
      <Confetti fire={burst} big />
    </div>
  );
}

// ---------------------------------------------------------------- Sounds bei Zustandswechseln
function TvSounds({ view }: { view: View }) {
  const prev = useRef<View | null>(null);
  const now = useNow(4);
  const lastStage = useRef(0);
  useEffect(() => {
    const p = prev.current;
    prev.current = view;
    if (!p) return;
    const r = view.round;
    const pr = p.round;
    if (view.players.length > p.players.length && view.phase === 'lobby') sfx.join();
    if (r && r.id !== pr?.id) {
      sfx.whoosh();
      if (r.double) setTimeout(() => sfx.double(), 350);
    }
    if (r && pr && r.id === pr.id && r.stage !== pr.stage) {
      if (r.stage === 'running' && pr.stage === 'ready') sfx.start();
      if (r.stage === 'violation') sfx.buzzer();
      if (r.stage === 'steal') sfx.steal();
      if (r.stage === 'reveal') (r.result?.points ? sfx.success : sfx.fail)();
    }
    if (r && pr && r.id === pr.id && r.emojis.length > pr.emojis.length) sfx.plop();
    if (view.phase === 'final' && p.phase !== 'final') sfx.victory();
  }, [view]);
  // Guess: Ton bei jeder neuen Aufdeck-Stufe
  const r = view.round;
  const stage = r && r.mode === 'guess' && r.stage === 'running' ? guessStage(r.timer, now) : 0;
  useEffect(() => {
    if (stage > 1 && stage !== lastStage.current) sfx.stage();
    lastStage.current = stage;
  }, [stage]);
  return null;
}
