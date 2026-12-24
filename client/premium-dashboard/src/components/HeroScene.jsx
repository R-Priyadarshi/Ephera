import DeviceScene from './DeviceScene';

const proofPoints = [
  'Nothing stored, on a server or in the browser',
  'Encrypted end to end, with quantum-safe keys',
  'Checked on both screens: nobody in between',
  'Picks up again after a dropped connection'
];

export default function HeroScene({ onLaunchDashboard, scrollToSection }) {
  const scroll = (id) => {
    if (typeof scrollToSection === 'function') scrollToSection(id);
  };

  return (
    <section id="hero" className="landing-section landing-hero landing-scroll-anchor">
      <div className="landing-container">
        <div className="grid items-center gap-10 lg:grid-cols-12 lg:gap-12 xl:gap-16">
          <div className="lg:col-span-6">
            <p className="landing-kicker landing-enter">Private sharing and calls, browser to browser</p>
            <h1 className="landing-display landing-enter mt-4 max-w-[14ch]">
              Send files straight from one device to another.
            </h1>

            <p className="landing-body landing-enter landing-enter-1 mt-6 max-w-[34rem]">
              No account and no upload. Files go from your browser straight to the other one, encrypted all the way, and the two devices can also write, talk and share a screen. Ephera keeps nothing once you leave.
            </p>

            <div className="landing-enter landing-enter-2 mt-8 flex flex-col gap-3 sm:flex-row sm:flex-wrap">
              <button type="button" onClick={onLaunchDashboard} className="landing-button landing-button-primary landing-button-lg">
                Start a transfer
              </button>
              <button type="button" onClick={() => scroll('how-to-use')} className="landing-button landing-button-secondary landing-button-lg">
                How it works
              </button>
            </div>

            <ul className="landing-proof landing-enter landing-enter-3 mt-9">
              {proofPoints.map((point) => (
                <li key={point}>
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" /></svg>
                  {point}
                </li>
              ))}
            </ul>
          </div>

          <div className="landing-enter landing-enter-scene lg:col-span-6">
            <DeviceScene />
          </div>
        </div>
      </div>
    </section>
  );
}
