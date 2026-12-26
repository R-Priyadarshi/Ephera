import { useEffect, useRef, useState } from 'react';
import Device, { edges } from './Devices';
import usePlay from '../usePlay';

// What happens when someone presses Send, in four steps, as the app does it: the server
// introduces the two (client/app.js, signalling), keys are agreed over the connection itself
// (client/pq-link.js, client/crypto.js), the file crosses in sealed pieces (client/sender.js),
// through Ephera's relay where there is no direct route (client/relay.js), and the receiver
// checks each one and answers with a receipt.
const CODE = '7KQ2 M9XD';
const STEPS = [
  {
    title: 'The server introduces them',
    text: "The two browsers find each other through Ephera's server. It passes on how to connect, and never learns a file name or the passphrase.",
    server: 'Introducing',
    sender: 'Joining',
    receiver: 'Joining'
  },
  {
    title: 'Keys are made on the two devices',
    text: 'Over the new connection they agree on keys, with X25519 and the quantum-safe ML\u2011KEM\u2011768, and both screens show the same security code: nobody is in between.',
    server: 'Stepped aside',
    sender: CODE,
    receiver: CODE,
    link: 'Keys agreed'
  },
  {
    title: 'The file goes straight across',
    text: 'In small pieces, each sealed with AES\u2011256\u2011GCM. If the two networks need a relay, it carries sealed pieces it cannot open.',
    server: 'Reads nothing',
    sender: 'Sending',
    receiver: 'Receiving',
    link: 'Sealed pieces'
  },
  {
    title: 'Checked, saved, forgotten',
    text: 'Their device checks every piece and tells yours it arrived. Both screens show the same fingerprint; the server never had a copy, and the browser keeps none.',
    server: 'Kept nothing',
    sender: 'Delivered',
    receiver: 'Saved',
    link: 'Fingerprints match'
  }
];

// Any device to any device: each time round, another pair.
const PAIRS = [
  { from: ['laptop', 'Your laptop'], to: ['phone', 'Their phone'] },
  { from: ['phone', 'Your phone'], to: ['desktop', 'Their computer'] },
  { from: ['phone', 'Your phone'], to: ['phone', 'Their phone'] },
  { from: ['tablet', 'Your tablet'], to: ['laptop', 'Their laptop'] }
];

const STEP_MS = 5400;

// The steps play by themselves while the panel can be seen, except where less motion is asked
// for: there Play starts them. Choosing a step plays that one and stays there; Pause stops the
// picture where it is.
function useSteps(panelRef) {
  // Steps begun so far: which one is on, and how many times round, which picks the pair.
  const [tick, setTick] = useState(0);
  // Another count, so that a step chosen again is drawn afresh.
  const [again, setAgain] = useState(0);
  const [mode, setMode] = useState('unasked');
  const seen = usePlay(panelRef, 0.25);
  const step = tick % STEPS.length;
  const running = mode === 'playing' || (mode === 'unasked' && seen !== undefined);
  // Out of sight or paused, a step's time stops; it starts again from the beginning.
  const timing = running && seen !== 'held';

  useEffect(() => {
    if (!timing) return undefined;
    const timer = window.setTimeout(() => setTick((value) => value + 1), STEP_MS);
    return () => window.clearTimeout(timer);
  }, [timing, tick]);

  return {
    step,
    run: `${tick}-${again}`,
    pair: PAIRS[Math.floor(tick / STEPS.length) % PAIRS.length],
    play: seen && mode === 'paused' ? 'held' : seen,
    running,
    timing,
    choose: (index) => {
      setTick(tick - step + index);
      setAgain(again + 1);
      setMode('chosen');
    },
    toggle: () => {
      // After a chosen step the next one follows; after a pause the same one goes on.
      if (mode === 'chosen') setTick(tick + 1);
      setMode(running ? 'paused' : 'playing');
    }
  };
}

const count = (number, draw) => Array.from({ length: number }, (_, index) => draw(index));

// The parts, each drawn around its own middle.
const Card = () => (
  <>
    <rect x="-27" y="-18" width="54" height="36" rx="6" fill="#eef6fc" />
    <circle className="mech-owner" cx="-13" cy="0" r="7" />
    <path d="M1 -5h17M1 5h11" stroke="#93a7b9" strokeWidth="4" strokeLinecap="round" />
  </>
);
const KeyRing = () => <circle className="mech-key-ring" cx="-24" r="15" />;
const KeyBlade = () => <path className="mech-key-blade" d="M-9 0h51v13M27 0v10" />;
const Tick = () => (
  <>
    <circle r="15" fill="#6ee7b7" />
    <path d="M-6.5 .5l4.5 4.5 8.5-9" fill="none" stroke="#04231a" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
  </>
);
const Lock = () => (
  <>
    <path className="mech-shackle" d="M-5 -2v-4a5 5 0 0 1 10 0v4" fill="none" strokeWidth="2.6" strokeLinecap="round" />
    <rect x="-8" y="-2" width="16" height="12" rx="3" />
  </>
);

// The photo as four by three pieces: what the receiving device has not got yet, and which one
// the sending device is on.
const COLUMNS = 4;
const PIECES = 12;
const Cells = ({ className }) => count(PIECES, (index) => (
  <rect
    key={index}
    className={className}
    x={(index % COLUMNS) * 30 - 60}
    y={Math.floor(index / COLUMNS) * 30 - 45}
    width="30"
    height="30"
  />
));

function Screen({ step, side }) {
  const receiving = side === 'to';
  if (step === 0) {
    return (
      <>
        <g transform="translate(0 -24)"><g className="mech-own" data-of={side}><Card /></g></g>
        <g transform="translate(0 24)"><g className="mech-met" data-of={receiving ? 'from' : 'to'}><Card /></g></g>
      </>
    );
  }
  if (step === 1) {
    return (
      <g transform="translate(-6 0) scale(1.15)">
        <g className={receiving ? 'mech-met' : 'mech-own'}><KeyRing /></g>
        <g className={receiving ? 'mech-own' : 'mech-met'}><KeyBlade /></g>
      </g>
    );
  }
  return (
    <>
      <svg x="-60" y="-45" width="120" height="90" viewBox="0 0 120 90"><use href="#photo-coast" width="120" height="90" /></svg>
      {step === 2 && <Cells className={receiving ? 'mech-missing' : 'mech-taken'} />}
      {step === 3 && receiving && <rect className="mech-scan" x="-60" y="-45" width="120" height="6" />}
      {step === 3 && <g transform="translate(46 -31)"><g className={receiving ? 'mech-checked' : 'mech-told'}><Tick /></g></g>}
    </>
  );
}

// The first device stands at 118 across, the second at 522, and both at 222 down. The lines
// between them go from edge to edge.
function Picture({ step, run, pair }) {
  const from = edges(pair.from[0]);
  const to = edges(pair.to[0]);
  return (
    <svg className="mech-picture" viewBox="0 0 640 316" focusable="false">
      <path className="mech-pipe" d={`M118 ${222 - from.top}V116Q118 46 188 46H452Q522 46 522 116V${222 - to.top}`} />
      <path className="mech-line" d={`M${118 + from.half} 222H${522 - to.half}`} pathLength="1" />

      {/* What is on its way. It leaves from behind one device and goes in behind the other. */}
      <g key={run}>
        {step === 0 && ['from', 'to'].map((side) => <g key={side} className="mech-card" data-of={side}><Card /></g>)}
        {step === 1 && (
          <>
            <g className="mech-crossing" data-to="to"><g transform="scale(0.78)"><KeyRing /></g></g>
            <g className="mech-crossing" data-to="from"><g transform="scale(0.78)"><KeyBlade /></g></g>
            <g transform="translate(320 222)"><g className="mech-lock"><circle r="20" /><Lock /></g></g>
          </>
        )}
        {step === 2 && count(PIECES, (index) => (
          <g key={index} className="mech-piece"><rect x="-13" y="-13" width="26" height="26" rx="6" /><Lock /></g>
        ))}
        {step === 3 && <g className="mech-receipt"><Tick /></g>}
      </g>

      <g className="mech-server" transform="translate(320 46)">
        <rect className="device-shell" x="-60" y="-34" width="120" height="68" rx="10" />
        {[-16, 16].map((y) => (
          <g key={y} transform={`translate(0 ${y})`}>
            <rect className="device-screen" x="-51" y="-12" width="102" height="24" rx="5" />
            <circle className="mech-lamp" cx="-38" r="4" />
            <path className="mech-slot" d="M-20 0h56" />
          </g>
        ))}
      </g>

      {[[118, 'from'], [522, 'to']].map(([x, side]) => (
        <g key={`${side}-${pair[side][0]}`} transform={`translate(${x} 222)`}>
          <Device kind={pair[side][0]}>
            <g key={run} data-side={side}><Screen step={step} side={side} /></g>
          </Device>
        </g>
      ))}
    </svg>
  );
}

// A device's name and what it says at this step. The security code comes in letter by letter,
// at the same moment on both.
function Label({ side, name, state, run }) {
  return (
    <p className="mech-label" data-of={side}>
      <span className="mech-name">{name}</span>
      {state === CODE
        ? <span key={run} className="mech-state mech-code" translate="no">{[...CODE].map((letter, index) => <i key={index}>{letter}</i>)}</span>
        : <span key={run} className="mech-state">{state}</span>}
    </p>
  );
}

export default function HowAFileTravels() {
  const panelRef = useRef(null);
  const { step, run, pair, play, running, timing, choose, toggle } = useSteps(panelRef);
  const now = STEPS[step];

  return (
    <div ref={panelRef} className="landing-card mech" data-reveal>
      <div className="mech-head">
        <h3 id="mech-title" className="landing-card-title">What happens when you press Send</h3>
        <button
          type="button"
          className="landing-button landing-button-secondary mech-play"
          aria-label={running ? 'Pause the steps' : 'Play the steps'}
          onClick={toggle}
        >
          {running ? 'Pause' : 'Play'}
        </button>
      </div>
      <p className="mech-sub">From any device to any device: phone, tablet or computer.</p>

      <div className="mech-body">
        <div className="mech-stage" data-step={step} data-play={play} aria-hidden="true">
          <Label side="server" name="Ephera’s server" state={now.server} run={run} />
          <Picture step={step} run={run} pair={pair} />
          <div className="mech-labels">
            <Label side="from" name={pair.from[1]} state={now.sender} run={run} />
            <p key={run} className="mech-link">{now.link}</p>
            <Label side="to" name={pair.to[1]} state={now.receiver} run={run} />
          </div>
        </div>

        <ol className="mech-steps" aria-labelledby="mech-title">
          {STEPS.map((item, index) => (
            <li key={item.title} data-current={index === step ? '' : undefined}>
              {index === step && timing && <span key={run} className="mech-timer" aria-hidden="true" />}
              <button type="button" aria-current={index === step ? 'step' : undefined} onClick={() => choose(index)}>
                <span className="mech-number" aria-hidden="true">{index + 1}</span>
                {item.title}
              </button>
              <p>{item.text}</p>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
