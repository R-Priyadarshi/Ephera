import { useRef } from 'react';
import Device, { edges } from './Devices';
import usePlay from '../usePlay';

// Four things worth knowing, each shown happening once, in the app's own words. What is
// written for them in index.css is how they end up.

// Two words in one place: the first gives way to the second.
const Turn = ({ first, then }) => <span className="fact-turn"><b>{first}</b><b>{then}</b></span>;
const Line = () => <span className="fact-line"><i /></span>;

const Tab = ({ first, then }) => (
  <div className="fact-tab">
    <p><img src="/favicon.svg" alt="" />Ephera</p>
    <div>
      <Turn first={first} then={then} />
      <Line />
    </div>
  </div>
);

// Every kind of device with every other. The four stand on one line, as far from one another
// as from the sides, and the lines between them start and end just above them.
const SCALE = 0.31;
const KINDS = [['phone', 35.3, 92], ['tablet', 90.4, 93], ['laptop', 164.4, 98], ['desktop', 249, 97]];
const ENDS = KINDS.map(([kind, x, y]) => [x, Math.round(y - edges(kind).top * SCALE - 6)]);
const LINES = ENDS.flatMap(([x, y], index) => ENDS.slice(index + 1).map(([toX, toY]) => {
  const over = Math.round(Math.min(y, toY) - (toX - x) * 0.32);
  return `M${x} ${y}C${x} ${over} ${toX} ${over} ${toX} ${toY}`;
}));

const PICTURES = {
  tabs: (
    <>
      <Tab first="Sending" then="Delivered" />
      <Tab first="Receiving" then="Saved" />
    </>
  ),
  reconnect: (
    <>
      <p className="fact-state">
        <span className="fact-pill"><i /><b>Connected directly</b></span>
        <span className="fact-pill"><i /><b>Reconnecting…</b></span>
      </p>
      <div className="fact-row">
        <p><span translate="no">trip-video.mp4</span><Turn first="Receiving" then="Saved" /></p>
        <Line />
      </div>
    </>
  ),
  devices: (
    <svg viewBox="0 0 300 126" focusable="false">
      {LINES.map((line) => <path key={line} className="fact-arc" d={line} pathLength="1" />)}
      {ENDS.map(([x, y]) => <circle key={x} className="fact-end" cx={x} cy={y} r="2.4" />)}
      {KINDS.map(([kind, x, y]) => (
        <g key={kind} transform={`translate(${x} ${y}) scale(${SCALE})`}><Device kind={kind} /></g>
      ))}
    </svg>
  ),
  noaccount: (
    <>
      <p className="fact-address" translate="no"><span>ephera.pages.dev</span></p>
      <p className="fact-start">Start a private room</p>
    </>
  )
};

export default function FactPicture({ of }) {
  const ref = useRef(null);
  const play = usePlay(ref, 0.6);
  return <div ref={ref} className="fact-picture" data-of={of} data-play={play} aria-hidden="true">{PICTURES[of]}</div>;
}
