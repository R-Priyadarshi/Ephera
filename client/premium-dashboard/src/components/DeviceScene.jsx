import { useEffect, useReducer, useRef } from 'react';
import { Photo } from './Drawings';
import { Call, Messages, Screen } from './SceneLive';
import usePlay, { useEffectBeforePaint } from '../usePlay';

// An example, shown the way the two real screens show it: the same words, the same line, the
// same rows. Nothing here is read from a session.
const FILES = [
  { name: 'coast-1.jpg', mb: 2.4, photo: 'coast' },
  { name: 'coast-2.jpg', mb: 3.1, photo: 'light' },
  { name: 'contract.pdf', mb: 0.6 },
  { name: 'letter.docx', mb: 0.4 },
  { name: 'interview.mp4', mb: 46, film: true }
];
const CODE = '4V97\u00a0GNC8';
const TOTAL_MB = FILES.reduce((sum, file) => sum + file.mb, 0);
const TICK_MS = 250;
const RUN_TICKS = 40;
const HOLD_TICKS = 14;

// The four things two connected devices do, shown in turn: each for as many ticks as here.
const SCENES = [
  {
    id: 'files',
    name: 'Files',
    ticks: RUN_TICKS + HOLD_TICKS,
    label: 'An example: five files going from a computer to a phone. Both screens show how many files have arrived and how far the rest has got.'
  },
  {
    id: 'messages',
    name: 'Messages',
    ticks: 36,
    label: 'An example: a computer and a phone writing to each other. Each message shows on both screens.'
  },
  {
    id: 'call',
    name: 'Talk live',
    ticks: 40,
    label: 'An example: a video call between a computer and a phone. Each screen shows the other person, how long the call has lasted, and the button to hang up.'
  },
  {
    id: 'screen',
    name: 'Show my screen',
    ticks: 32,
    label: 'An example: a computer showing its screen to a phone. The phone sees the same picture at the same moment.'
  }
];

// The scenes take turns. One that a visitor picks plays once and stays. `starts` counts how
// often each has begun: a scene is drawn afresh when it begins, so nothing runs backwards.
// The first of all waits until the two devices have connected (`way-open` in index.css).
const FIRST = { on: 0, tick: -5, picked: false, starts: [1, 0, 0, 0] };

function advance(state, pick) {
  const { on, tick, picked, starts } = state;
  const picking = pick !== undefined;
  if (!picking && (picked || tick + 1 < SCENES[on].ticks)) return { ...state, tick: tick + 1 };
  const next = picking ? pick : (on + 1) % SCENES.length;
  return {
    on: next,
    tick: 0,
    picked: picked || picking,
    starts: starts.map((count, index) => (index === next ? count + 1 : count))
  };
}

const megabytes = (value) => `${value.toFixed(1)} MB`;

function describe(progress) {
  const moved = Math.min(TOTAL_MB, progress * TOTAL_MB);
  let before = 0;
  const rows = FILES.map(({ mb, ...file }) => {
    const start = before;
    before += mb;
    if (moved >= before) return { ...file, state: 'done', percent: 100 };
    if (moved > start) return { ...file, state: 'live', percent: Math.floor(((moved - start) / mb) * 100) };
    return { ...file, state: 'wait', percent: 0 };
  });
  const done = rows.filter((row) => row.state === 'done').length;
  return {
    rows,
    done,
    finished: done === FILES.length,
    percent: Math.floor((moved / TOTAL_MB) * 100),
    moved
  };
}

// A line that fills from its left end. What it reaches is set from here rather than as a
// style attribute: this part is drawn into the HTML at build time, and the page's Content
// Security Policy refuses style attributes written there.
function Line({ className, reach }) {
  const line = useRef(null);
  useEffectBeforePaint(() => {
    if (line.current) line.current.style.transform = `translateX(${(reach - 1) * 100}%)`;
  }, [reach]);
  return <span className={className} aria-hidden="true"><i ref={line} /></span>;
}

function Progress({ label, text, percent, finished }) {
  return (
    <div className="scene-progress" data-tone={finished ? 'done' : 'live'}>
      <p>
        <strong>{label}</strong>
        <span>{text}</span>
      </p>
      <Line className="scene-track" reach={finished ? 1 : percent / 100} />
    </div>
  );
}

// The sending device lists every file it was given. The receiving one lists a file once it has
// started to arrive, as the dashboard does: until then its row only keeps the room for it.
function Rows({ rows, first }) {
  const words = first ? { done: 'Delivered', live: 'Sending', wait: 'Waiting' } : { done: 'Saved', live: 'Receiving', wait: 'Waiting' };
  return (
    <ul className="scene-rows" data-way={first ? 'out' : 'in'}>
      {rows.map((row) => (
        <li key={row.name} data-state={row.state}>
          {row.photo ? <Photo of={row.photo} /> : <FileSign film={row.film} />}
          <span className="scene-name" translate="no">{row.name}</span>
          <span className="scene-status">
            {row.state === 'live' ? `${words.live} · ${row.percent}%` : words[row.state]}
          </span>
        </li>
      ))}
    </ul>
  );
}

// A file with no picture of its own: a film, or a page of writing.
const FileSign = ({ film }) => (
  <svg className="scene-file" viewBox="0 0 30 30" focusable="false">
    <path d={film ? 'M6.5 8.5h17v13h-17zM13 12v6l5-3z' : 'M9 5.5h7.5l4.5 4.5v14.5H9zM16.5 5.5V10H21M12 15.5h6M12 19h6'} />
  </svg>
);

// A device: its frame, the app's own bar, what is on the screen, and the code both must share.
function Device({ kind, children }) {
  return (
    <div className="scene-device" data-kind={kind} aria-hidden="true">
      <div className="scene-screen">
        {kind === 'computer' && (
          <p className="scene-address" translate="no">
            <svg viewBox="0 0 12 14" focusable="false"><path d="M2.5 6.5h7V12h-7zM4 6.5V4.2a2 2 0 0 1 4 0v2.3" /></svg>
            ephera.pages.dev
            <svg className="scene-window" viewBox="0 0 46 10" focusable="false"><path d="M1 5h8M19.5 1.5h7v7h-7zM37 1.5l7 7M44 1.5l-7 7" /></svg>
          </p>
        )}
        <div className="scene-bar">
          <img src="/favicon.svg" alt="" className="scene-logo" />
          <span className="scene-brand">Ephera</span>
          <span className="scene-state"><i />Connected directly</span>
        </div>
        <div className="scene-stage">{children}</div>
        <p className="scene-code"><span>Security code</span> <b translate="no">{CODE}</b></p>
      </div>
    </div>
  );
}

export default function DeviceScene() {
  const sceneRef = useRef(null);
  const play = usePlay(sceneRef);
  const [{ on, tick, picked, starts }, step] = useReducer(advance, FIRST);

  useEffect(() => {
    if (play !== 'on') return undefined;
    const timer = window.setInterval(() => step(), TICK_MS);
    return () => window.clearInterval(timer);
  }, [play]);

  // Without motion: one moment of the transfer, mid-way.
  const transfer = describe(!play ? 0.45 : on === 0 ? Math.min(1, Math.max(0, tick) / RUN_TICKS) : 1);
  const count = `${transfer.done} of ${FILES.length} files`;
  const progress = transfer.finished ? `${count} · ${megabytes(TOTAL_MB)}` : `${count} · ${transfer.percent}%`;
  // The call has been going for a while.
  const talked = 250 + Math.floor((tick * TICK_MS) / 1000);
  const clock = `${Math.floor(talked / 60)}:${String(talked % 60).padStart(2, '0')}`;

  const files = (first) => {
    const words = first ? ['Sending', 'Sent'] : ['Receiving', 'Received'];
    return (
      <>
        <p className="scene-title">{!transfer.finished ? 'Transferring…' : first ? 'Done. Send more, or leave the room' : 'Done. Ready for more'}</p>
        <Progress label={words[+transfer.finished]} text={progress} percent={transfer.percent} finished={transfer.finished} />
        <Rows rows={transfer.rows} first={first} />
      </>
    );
  };
  // Both screens are always in the same scene.
  const screen = (first) => [files(first), <Messages first={first} />, <Call first={first} clock={clock} />, <Screen first={first} />].map((act, index) => (
    <div key={`${SCENES[index].id}-${starts[index]}`} className="scene-act" data-on={on === index ? '' : undefined}>{act}</div>
  ));

  return (
    <>
      {/* Each scene's name over a line that fills while it plays. */}
      <div className="scene-picks landing-enter landing-enter-2" role="group" aria-label="Choose an example">
        {SCENES.map(({ id, name, ticks }, index) => (
          <button key={id} type="button" aria-pressed={on === index} onClick={() => step(index)}>
            {name}
            <Line key={starts[index]} className="scene-turn" reach={on !== index ? 0 : !play || picked ? 1 : Math.max(0, tick + 1) / ticks} />
          </button>
        ))}
      </div>

      <div ref={sceneRef} className="scene" data-play={play} role="img" aria-label={SCENES[on].label}>
        <Device kind="computer">{screen(true)}</Device>
        {/* Light on the line goes the way of what is being sent, and rests when nothing is. */}
        <div className="scene-way" aria-hidden="true">
          <p key={`${on}-${starts[on]}`} data-of={tick < 0 || (on === 0 && transfer.finished) ? undefined : SCENES[on].id}><i /><i /><i /><i /><i /><i /></p>
        </div>
        <Device kind="phone">{screen(false)}</Device>
      </div>
    </>
  );
}
