import { useRef } from 'react';
import usePlay from '../usePlay';

// The year Ephera was first published, which is the year a copyright notice names. A year read
// from the clock would also differ between the page drawn at build time and the browser's.
const FIRST_PUBLISHED = 2026;

// The mark of the app, drawn wide: two devices, and the way between them.
function Lane() {
  const ref = useRef(null);
  const play = usePlay(ref, 1);
  return (
    <svg ref={ref} className="lane" data-play={play} viewBox="0 0 480 48" aria-hidden="true" focusable="false">
      <path className="lane-half" d="M10 24H222" pathLength="1" />
      <path className="lane-half" d="M470 24H258" pathLength="1" />
      <circle className="lane-end" cx="10" cy="24" r="7" />
      <circle className="lane-end" cx="470" cy="24" r="7" />
      <circle className="lane-ring" cx="240" cy="24" r="18" pathLength="1" />
      <path className="lane-plus" d="M233 24h14M240 17v14" />
    </svg>
  );
}

export default function FinalCta({ onLaunchDashboard, scrollToSection }) {
  const scroll = (id) => {
    if (typeof scrollToSection === 'function') scrollToSection(id);
  };

  return (
    <section className="landing-section pt-14">
      <div className="landing-container">
        <div className="final-cta" data-reveal>
          <Lane />
          <div className="mx-auto max-w-3xl text-center">
            <h2 className="landing-title">Two devices are enough.</h2>
            <p className="landing-copy-soft mx-auto mt-6 max-w-xl text-center">
              Create a room and open the invite on the other device. Then send, write, talk or show your screen. It takes about a minute.
            </p>
            <div className="mt-9 flex flex-col items-center justify-center gap-4 sm:flex-row">
              <button type="button" onClick={onLaunchDashboard} className="landing-button landing-button-primary">
                Start a private room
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
