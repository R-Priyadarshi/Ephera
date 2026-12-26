import { useRef } from 'react';
import { Person, TripMap, Voice } from './Drawings';
import usePlay from '../usePlay';

// A message, in the words and the order of the app's own row for it: which way it went, what it
// says, and what can be done with it.
const Message = ({ way, children }) => (
  <li>
    <span className="live-tag" data-way={way}>{way === 'in' ? 'IN' : 'OUT'}</span>
    {children}
  </li>
);

// A moment of each, from a trip two people are planning.
const PICTURES = {
  message: (
    <ul className="live-messages">
      <Message way="in"><span>Our train leaves at 6:40.</span><b>Copy</b></Message>
      <Message way="out"><span>Perfect. I will bring the map.</span><i /></Message>
      {/* One to be read once: it waits, it is read, and it is gone. */}
      <Message way="in">
        <span className="live-once">
          <span>A message to read once<b>Read</b></span>
          <span>The door code is 4821.<b>Close</b></span>
          <span>Read once. Nothing of it was kept.</span>
        </span>
      </Message>
    </ul>
  ),
  call: ['ana', 'dev'].map((who) => (
    <div key={who} className="live-face">
      <Person who={who} />
      <Voice who={who} />
    </div>
  )),
  // The screen, and the phone it is watched on.
  screen: (
    <>
      <TripMap />
      <div className="live-phone"><TripMap /></div>
    </>
  )
};

function Picture({ of }) {
  const ref = useRef(null);
  const play = usePlay(ref, 0.6);
  return <div ref={ref} className="live-picture" data-of={of} data-play={play} aria-hidden="true">{PICTURES[of]}</div>;
}

// What two connected devices can do besides sending files: the Live card. Every line here is
// something the app does today.
const parts = [
  ['message', 'Messages', 'Type or paste text or a link, and it arrives at once, with Copy, and Open link for a web address. Tick Read once and it is gone from their screen when they close it.'],
  ['call', 'Talk live', 'Voice or video, on a phone or a computer, with one device or several at once. Each one rings, and nothing is sent to it until it answers. Mute, turn the camera on, or switch between two cameras.'],
  ['screen', 'Show my screen', 'On a computer, a screen, a window or a tab, with its sound in Chrome and Edge. Nothing is sent until the other device presses Watch. A phone sends a recording of its screen instead, to be seen once.']
];

const facts = [
  ['Straight between the two', 'Sound and picture go from one device to the other. Where a network blocks that, Ephera\'s relay passes them on, sealed so that it can neither hear nor see them.'],
  ['Checked like the rest', 'Calls and screens travel inside the connection the security code checks, so nobody can sit in between.'],
  ['Your browser asks first', 'The microphone, the camera and the screen are used only once you allow it, and only while the call or the showing lasts.'],
  ['Nothing recorded', 'No copy of a call, a screen or a message is made, on a server or in the browser.']
];

export default function LiveSection() {
  return (
    <section id="live" className="landing-section landing-scroll-anchor">
      <div className="landing-container">
        <div className="section-head" data-reveal>
          <p className="landing-kicker">Live</p>
          <h2 className="landing-title mt-4">More than files.</h2>
          <p className="landing-body mt-6 max-w-[40rem]">
            Once two devices are connected, they can also write, talk and show a screen, encrypted all the way. Nothing of it is recorded or kept.
          </p>
        </div>

        <div className="live-grid">
          {parts.map(([of, title, text]) => (
            <article key={title} className="live-part" data-reveal>
              <Picture of={of} />
              <h3>{title}</h3>
              <p>{text}</p>
            </article>
          ))}
        </div>

        <dl className="fact-lines fact-lines-four" data-reveal>
          {facts.map(([term, text]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{text}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
