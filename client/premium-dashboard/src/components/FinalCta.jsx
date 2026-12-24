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
        <div className="landing-card final-cta px-6 py-14 sm:px-10 sm:py-16 lg:px-14" data-reveal>
          <div className="mx-auto max-w-3xl text-center">
            <h2 className="landing-title">Send your first file.</h2>
            <p className="landing-copy-soft mx-auto mt-6 max-w-xl text-center">
              Create a room and open the invite on the other device. Then send, write, talk or show your screen. It takes about a minute.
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

        <footer className="landing-footer mt-8 flex flex-col gap-2 border-t border-white/10 pt-6 text-center text-sm text-slate-400 sm:flex-row sm:items-center sm:justify-between sm:text-left">
          <p className="flex justify-center gap-5">
            <a href="/privacy" target="_blank" data-keep-language="" className="landing-footer-link">Privacy</a>
            <a href="/terms" target="_blank" data-keep-language="" className="landing-footer-link">Terms of use</a>
          </p>
          <p>Ephera &copy; {FIRST_PUBLISHED} All rights reserved.</p>
        </footer>
      </div>
    </section>
  );
}
