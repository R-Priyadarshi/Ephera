// The year Ephera was first published, which is the year a copyright notice names. A year read
// from the clock would also differ between the page drawn at build time and the browser's.
const FIRST_PUBLISHED = 2026;

export default function FinalCta({ onLaunchDashboard, scrollToSection }) {
  const scroll = (id) => {
    if (typeof scrollToSection === 'function') scrollToSection(id);
  };

  return (
    <section className="landing-section pt-14">
      <div className="landing-container">
        <div className="landing-panel-strong relative overflow-hidden px-6 py-14 sm:px-10 sm:py-16 lg:px-14">
          <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_50%,rgba(14,122,120,0.12),transparent_24%)]" />
          <div className="landing-grid-overlay absolute inset-0 opacity-[0.05]" />

          <div className="relative mx-auto max-w-3xl text-center">
            <p className="landing-kicker">Ready when you are</p>
            <h2 className="landing-title mt-5">Send your first file.</h2>
            <p className="landing-copy-soft mx-auto mt-6 max-w-xl text-center">
              Create a room, open the invite on the other device, and press Send. It takes about a minute.
            </p>
            <div className="mt-9 flex flex-col items-center justify-center gap-4 sm:flex-row">
              <button type="button" onClick={onLaunchDashboard} className="landing-button landing-button-primary">
                Start a transfer
              </button>
              <button type="button" onClick={() => scroll('how-to-use')} className="landing-button landing-button-secondary">
                How it works
              </button>
            </div>
          </div>
        </div>

        <footer className="landing-footer mt-8 flex flex-col gap-2 border-t border-white/10 pt-6 text-center font-mono text-[0.68rem] uppercase tracking-[0.16em] text-slate-400 sm:flex-row sm:items-center sm:justify-between sm:text-left">
          <p>Engineered by R. Priyadarshi</p>
          <p>Ephera &copy; {FIRST_PUBLISHED} All rights reserved.</p>
        </footer>
      </div>
    </section>
  );
}
