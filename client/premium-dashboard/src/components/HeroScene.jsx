import DeviceScene from './DeviceScene';

const PROMISES = [
  'No account, and nothing stored',
  'Encrypted end to end, quantum-safe',
  'The same security code on both screens',
  'Picks up again after a dropped connection'
];

// The two devices stand at the sides with one line from the first to the second, and the only
// thing in between is what the page has to say: the promise above the line, how it is kept
// below it.
export default function HeroScene({ onLaunchDashboard }) {
  return (
    <section id="hero" className="landing-hero landing-scroll-anchor">
      <div className="landing-container">
        <div className="hero">
          <div className="hero-promise">
            <p className="hero-what landing-enter">Private file transfer, calls and screen sharing</p>
            <h1 className="landing-display landing-enter">{'Nobody in\u00a0between.'}</h1>
          </div>
          <div className="hero-proof landing-enter landing-enter-1">
            <p className="hero-lead">
              Files, calls, your screen, a message: all of it goes from your browser to theirs, encrypted from end to end.
            </p>
            <p className="hero-lead hero-vow">Ephera cannot read it, and keeps none of it.</p>
            <div className="hero-actions">
              <button type="button" onClick={onLaunchDashboard} className="landing-button landing-button-primary landing-button-lg">
                Start a private room
              </button>
              <button type="button" onClick={() => onLaunchDashboard({ join: true })} className="landing-button landing-button-quiet landing-button-lg">
                Join with a code
              </button>
            </div>
          </div>
          <DeviceScene />
        </div>
        <ul className="hero-promises landing-enter landing-enter-3">
          {PROMISES.map((promise) => <li key={promise}>{promise}</li>)}
        </ul>
      </div>
    </section>
  );
}
