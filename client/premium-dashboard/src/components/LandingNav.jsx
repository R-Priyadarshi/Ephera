import { installApp, useInstallOffer } from '../installOffer.js';
import LanguageSwitch from './LanguageSwitch.jsx';

export default function LandingNav({ onLaunchDashboard, scrollToSection }) {
  const installOffered = useInstallOffer();
  const scroll = (id) => {
    if (typeof scrollToSection === 'function') scrollToSection(id);
  };

  return (
    <header className="landing-nav-shell">
      <div className="landing-container">
        <div className="landing-nav-surface px-4 py-3 sm:px-5">
          <div className="flex items-center justify-between gap-4">
            {/* Where the name and the buttons do not both fit, the name wraps out of sight and the
                mark stays: the buttons never break a word. */}
            <div className="flex h-11 min-w-0 flex-1 flex-wrap content-start items-center gap-x-3 overflow-hidden">
              <div className="grid h-11 w-11 place-items-center overflow-hidden rounded-2xl border border-cyan-300/20 bg-cyan-300/[0.12] shadow-[0_0_18px_rgba(103,232,249,0.08)]">
                <img src="/favicon.svg" alt="" className="h-9 w-9" />
              </div>
              <p className="landing-card-title">Ephera</p>
            </div>

            <div className="flex flex-none items-center gap-2 sm:gap-3">
              <button type="button" onClick={() => scroll('how-to-use')} className="landing-button landing-button-secondary hidden md:inline-flex">
                How it works
              </button>
              <button type="button" onClick={() => scroll('trust')} className="landing-button landing-button-secondary hidden md:inline-flex">
                Privacy
              </button>
              {installOffered ? (
                // Not on phones, where the browser offers it itself, nor where the bar also holds How it
                // works and Privacy but is too narrow for a fourth button (768 to 1023 px).
                <button type="button" id="landing-install-app" onClick={installApp} className="landing-button landing-button-secondary hidden sm:inline-flex md:hidden lg:inline-flex">
                  Install app
                </button>
              ) : null}
              <LanguageSwitch className="landing-button landing-button-secondary" />
              <button type="button" onClick={onLaunchDashboard} className="landing-button landing-button-primary">
                <span className="sm:hidden">Start</span>
                <span className="hidden sm:inline">Start a transfer</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
}
