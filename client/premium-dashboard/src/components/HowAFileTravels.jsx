import { useEffect, useRef, useState } from 'react';
import Icon from './Icon';

// What happens when someone presses Send, in four steps, as the app does it: the server
// introduces the two (client/app.js, signalling), keys are agreed over the connection itself
// (client/pq-link.js, client/crypto.js), the file crosses in sealed pieces (client/sender.js),
// through Ephera's relay where there is no direct route (client/relay.js), and the receiver
// checks each one and answers with a receipt.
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
    sender: '7KQ2 M9XD',
    receiver: '7KQ2 M9XD',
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

const STEP_MS = 4200;
const PIECES = 4;

// The steps play by themselves while the panel can be seen, unless the device asks for less
// motion or the reader has taken over: choosing a step, or pausing, stops the playing.
function useSteps(panelRef) {
  // Steps played so far: the step shown, and how many times round, which picks the pair.
  const [tick, setTick] = useState(0);
  const [held, setHeld] = useState(true);
  const [inView, setInView] = useState(false);
  const [shown, setShown] = useState(true);

  useEffect(() => {
    const still = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!still) setHeld(false);
    const onVisibility = () => setShown(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    const node = panelRef.current;
    let observer = null;
    if (node && typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { threshold: 0.25 });
      observer.observe(node);
    } else {
      setInView(true);
    }
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      if (observer) observer.disconnect();
    };
  }, [panelRef]);

  // Only while it can be seen: not scrolled away, not in a tab in the background.
  const playing = !held && inView && shown;
  useEffect(() => {
    if (!playing) return undefined;
    const timer = window.setTimeout(() => setTick((value) => value + 1), STEP_MS);
    return () => window.clearTimeout(timer);
  }, [playing, tick]);

  return {
    step: tick % STEPS.length,
    pair: PAIRS[Math.floor(tick / STEPS.length) % PAIRS.length],
    playing,
    held,
    choose: (index) => {
      setTick((value) => value - (value % STEPS.length) + index);
      setHeld(true);
    },
    toggle: () => setHeld(!held)
  };
}

export default function HowAFileTravels() {
  const panelRef = useRef(null);
  const { step, pair, playing, held, choose, toggle } = useSteps(panelRef);
  const now = STEPS[step];

  return (
    <div ref={panelRef} className="landing-card mech" data-reveal>
      <div className="mech-head">
        <h3 id="mech-title" className="landing-card-title">What happens when you press Send</h3>
        <button
          type="button"
          className="landing-button landing-button-secondary mech-play"
          aria-label={held ? 'Play the steps' : 'Pause the steps'}
          onClick={toggle}
        >
          {held ? 'Play' : 'Pause'}
        </button>
      </div>
      <p className="mech-sub">From any device to any device: phone, tablet or computer.</p>

      <div className="mech-body">
        <div className="mech-stage" data-step={step} data-playing={playing ? '' : undefined} aria-hidden="true">
          <svg className="mech-wires" viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
            <path d="M44 34L18 56" vectorEffect="non-scaling-stroke" />
            <path d="M56 34L82 56" vectorEffect="non-scaling-stroke" />
          </svg>

          <div className="mech-box mech-server">
            <Icon name="server" small />
            <span className="mech-box-text">
              <span className="mech-name">Ephera&rsquo;s server</span>
              <span className="mech-state">{now.server}</span>
            </span>
          </div>

          <div className="mech-link">
            <span className="mech-beam" />
            {Array.from({ length: PIECES }, (_, index) => (
              <span key={index} className="mech-lane">
                <span className="mech-piece" />
              </span>
            ))}
            <span className="mech-link-label">{now.link || ''}</span>
          </div>

          <div className="mech-box mech-device mech-sender">
            <Icon name={pair.from[0]} small />
            <span className="mech-name">{pair.from[1]}</span>
            <span className="mech-state">{now.sender}</span>
          </div>
          <div className="mech-box mech-device mech-receiver">
            <Icon name={pair.to[0]} small />
            <span className="mech-name">{pair.to[1]}</span>
            <span className="mech-state">{now.receiver}</span>
          </div>
        </div>

        <ol className="mech-steps" aria-labelledby="mech-title">
          {STEPS.map((item, index) => (
            <li key={item.title} data-current={index === step ? '' : undefined}>
              <button type="button" aria-current={index === step ? 'step' : undefined} onClick={() => choose(index)}>
                <span className="mech-number" aria-hidden="true">{index + 1}</span>
                {item.title}
              </button>
              <p>{item.text}</p>
              {index === step && playing && <span key={step} className="mech-timer" aria-hidden="true" />}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
