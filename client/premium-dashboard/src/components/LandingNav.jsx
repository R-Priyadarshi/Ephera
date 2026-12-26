import { installApp, useInstallOffer } from '../installOffer.js';
import LanguageSwitch from './LanguageSwitch.jsx';

export default function LandingNav({ onLaunchDashboard, scrollToSection }) {
  const installOffered = useInstallOffer();
  const scroll = (id) => {
    if (typeof scrollToSection === 'function') scrollToSection(id);
  };

  return (
    <header className="landing-nav-shell">
      <div className="landing-container landing-nav-surface">
        <div className="landing-nav-row">
          {/* Where the name and the buttons do not both fit, the name wraps out of sight and the
              mark stays: the buttons never break a word. */}
          <div className="landing-nav-brand">
            <img src="/favicon.svg" alt="" />
            <p className="landing-card-title">Ephera</p>
          </div>

          <button type="button" onClick={() => scroll('how-to-use')} className="landing-button landing-button-quiet hidden md:inline-flex">
            How it works
          </button>
          <button type="button" onClick={() => scroll('trust')} className="landing-button landing-button-quiet hidden md:inline-flex">
            Privacy
          </button>
          {installOffered ? (
            // Not on phones, where the browser offers it itself, nor where the bar also holds How it
            // works and Privacy but is too narrow for a fourth button (768 to 1023 px).
            <button type="button" id="landing-install-app" onClick={installApp} className="landing-button landing-button-quiet hidden sm:inline-flex md:hidden lg:inline-flex">
              Install app
            </button>
          ) : null}
          <LanguageSwitch className="landing-button landing-button-quiet" />
          <button type="button" onClick={onLaunchDashboard} className="landing-button landing-button-secondary">
            <span className="sm:hidden">Start</span>
            <span className="hidden sm:inline">Start a private room</span>
          </button>
        </div>
      </div>
    </header>
  );
}
