import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// An example transfer, shown the way the two real screens show one: the same words, the
// same line, the same rows. Nothing here is read from a session.
const FILES = [
  { name: 'holiday-01.jpg', mb: 2.4 },
  { name: 'holiday-02.jpg', mb: 3.1 },
  { name: 'tickets.pdf', mb: 0.6 },
  { name: 'trip-video.mp4', mb: 46 }
];
const TOTAL_MB = FILES.reduce((sum, file) => sum + file.mb, 0);
const TICK_MS = 250;
const RUN_TICKS = 40;
const HOLD_TICKS = 14;

const megabytes = (value) => `${value.toFixed(1)} MB`;

function describe(progress) {
  const moved = Math.min(TOTAL_MB, progress * TOTAL_MB);
  let before = 0;
  const rows = FILES.map((file) => {
    const start = before;
    before += file.mb;
    if (moved >= before) return { name: file.name, state: 'done', percent: 100 };
    if (moved > start) return { name: file.name, state: 'live', percent: Math.floor(((moved - start) / file.mb) * 100) };
    return { name: file.name, state: 'wait', percent: 0 };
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

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

// An effect that runs before the browser paints. When the page is drawn at build time there
// is nothing to paint, and React wants the ordinary kind there.
const useEffectBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

// Whether this device asks for less motion, kept up to date if the setting changes.
//
// The landing page is drawn at build time, where no device has asked for anything, and the
// browser's first drawing must match it. Both show the example standing still. What the device
// asks for is read before the first paint, so the example a person sees is already the right one.
function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(true);

  useEffectBeforePaint(() => {
    if (typeof window.matchMedia !== 'function') {
      setReduced(false);
      return undefined;
    }
    const query = window.matchMedia(REDUCED_MOTION);
    const update = () => setReduced(query.matches);
    update();
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', update);
      return () => query.removeEventListener('change', update);
    }
    // Safari before 14 has only the older pair.
    query.addListener(update);
    return () => query.removeListener(update);
  }, []);

  return reduced;
}

function useExampleTransfer(sceneRef) {
  const still = usePrefersReducedMotion();
  const [tick, setTick] = useState(0);
  const [inView, setInView] = useState(false);

  // It plays only while it can be seen: not scrolled away, not behind the dashboard.
  useEffect(() => {
    const node = sceneRef.current;
    if (!node || typeof IntersectionObserver !== 'function') {
      setInView(true);
      return undefined;
    }
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { threshold: 0.1 });
    observer.observe(node);
    return () => observer.disconnect();
  }, [sceneRef]);

  useEffect(() => {
    if (still || !inView) return undefined;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      setTick((value) => (value + 1) % (RUN_TICKS + HOLD_TICKS));
    }, TICK_MS);
    return () => window.clearInterval(timer);
  }, [still, inView]);

  // Without motion: one moment of it, mid-way.
  return describe(still ? 0.45 : Math.min(1, tick / RUN_TICKS));
}

function Progress({ label, text, percent, finished }) {
  const fill = useRef(null);
  const width = `${finished ? 100 : percent}%`;
  // Set from here rather than as a style attribute: this part is drawn into the HTML at build
  // time, and the page's Content Security Policy refuses style attributes written there.
  useEffectBeforePaint(() => {
    if (fill.current) fill.current.style.width = width;
  }, [width]);
  return (
    <div className="scene-progress" data-tone={finished ? 'done' : 'live'}>
      <p>
        <strong>{label}</strong>
        <span>{text}</span>
      </p>
      <div className="scene-track">
        <div ref={fill} className="scene-fill" />
      </div>
    </div>
  );
}

function Rows({ rows, direction, limit }) {
  const words = direction === 'out'
    ? { done: 'Delivered', live: 'Sending', wait: 'Waiting' }
    : { done: 'Saved', live: 'Receiving' };
  // The sending device lists every file it was given. The receiving one lists a file once it
  // has started to arrive, as the dashboard does.
  const listed = direction === 'out' ? rows : rows.filter((row) => row.state !== 'wait');
  // The row that is moving, with its neighbours.
  const live = listed.findIndex((row) => row.state !== 'done');
  const first = Math.max(0, Math.min(listed.length - limit, (live < 0 ? listed.length : live) - 1));
  return (
    <ul className="scene-rows">
      {listed.slice(first, first + limit).map((row) => (
        <li key={row.name} data-state={row.state}>
          <span className="scene-tag">{direction === 'out' ? 'OUT' : 'IN'}</span>
          <span className="scene-name" translate="no">{row.name}</span>
          <span className="scene-status">
            {row.state === 'live' ? `${words.live} · ${row.percent}%` : words[row.state]}
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function DeviceScene() {
  const sceneRef = useRef(null);
  const transfer = useExampleTransfer(sceneRef);
  const count = `${transfer.done} of ${FILES.length} files`;
  const sendingText = transfer.finished
    ? `${count} · ${megabytes(TOTAL_MB)}`
    : `${count} · ${transfer.percent}% · ${megabytes(transfer.moved)} of ${megabytes(TOTAL_MB)}`;
  const receivingText = transfer.finished ? `${count} · ${megabytes(TOTAL_MB)}` : `${count} · ${transfer.percent}%`;

  return (
    <div
      ref={sceneRef}
      className="scene"
      role="img"
      aria-label="An example: four files going from a laptop to a phone. Both screens show how many files have arrived and how far the rest has got."
    >
      <div className="scene-laptop" aria-hidden="true">
        <div className="scene-bar">
          <img src="/favicon.svg" alt="" className="scene-logo" />
          <span className="scene-brand">Ephera</span>
          <span className="scene-pill">
            <i />
            Connected directly
          </span>
        </div>
        <p className="scene-title">{transfer.finished ? 'Done. Send more, or leave the room' : 'Transferring…'}</p>
        <Progress
          label={transfer.finished ? 'Sent' : 'Sending'}
          text={sendingText}
          percent={transfer.percent}
          finished={transfer.finished}
        />
        <Rows rows={transfer.rows} direction="out" limit={3} />
      </div>

      <div className="scene-phone" aria-hidden="true">
        <div className="scene-bar">
          <img src="/favicon.svg" alt="" className="scene-logo" />
          <span className="scene-brand">Ephera</span>
        </div>
        <p className="scene-title">{transfer.finished ? 'Done. Ready for more' : 'Transferring…'}</p>
        <Progress
          label={transfer.finished ? 'Received' : 'Receiving'}
          text={receivingText}
          percent={transfer.percent}
          finished={transfer.finished}
        />
        <Rows rows={transfer.rows} direction="in" limit={2} />
      </div>

      <p className="scene-caption">An example: the sender’s screen and the receiver’s phone during a transfer.</p>
    </div>
  );
}
