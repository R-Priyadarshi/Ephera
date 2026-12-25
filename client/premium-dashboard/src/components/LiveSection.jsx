import Icon from './Icon';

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
        <div className="live-head" data-reveal>
          <p className="landing-kicker">Live</p>
          <h2 className="landing-title mt-4">More than files.</h2>
          <p className="landing-body mt-6 max-w-[40rem]">
            Once two devices are connected, they can also write, talk and show a screen, encrypted all the way. Nothing of it is recorded or kept.
          </p>
        </div>

        <div className="live-grid">
          {parts.map(([icon, title, text]) => (
            <article key={title} className="landing-card" data-reveal>
              <Icon name={icon} />
              <h3>{title}</h3>
              <p>{text}</p>
            </article>
          ))}
        </div>

        <dl className="live-facts landing-card" data-reveal>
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
