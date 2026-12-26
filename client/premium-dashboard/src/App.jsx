import { useEffect, useMemo, useRef } from 'react';
import CompareSection from './components/CompareSection';
import { Shades } from './components/Drawings';
import FinalCta from './components/FinalCta';
import HeroScene from './components/HeroScene';
import HowToUseSection from './components/HowToUseSection';
import LandingNav from './components/LandingNav';
import LiveSection from './components/LiveSection';
import PrivacySection from './components/PrivacySection';

// Parts of the page marked data-reveal rise into place the first time they are reached. Only
// once the page works, so the HTML drawn at build time shows everything; never where motion
// is turned down; and whatever is already on screen is simply shown.
function useReveal(rootRef) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof IntersectionObserver !== 'function') return undefined;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.setAttribute('data-shown', '');
        observer.unobserve(entry.target);
      }
    }, { rootMargin: '0px 0px -6% 0px' });
    for (const item of root.querySelectorAll('[data-reveal]')) {
      if (item.getBoundingClientRect().top < window.innerHeight) item.setAttribute('data-shown', '');
      else observer.observe(item);
    }
    root.setAttribute('data-motion', '');
    return () => observer.disconnect();
  }, [rootRef]);
}

export default function App({ onLaunchDashboard, scrollToSection }) {
  const rootRef = useRef(null);
  useReveal(rootRef);

  const scroll = useMemo(() => {
    return typeof scrollToSection === 'function'
      ? scrollToSection
      : (id) => {
          const target = document.getElementById(id);
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        };
  }, [scrollToSection]);

  const launchDashboard = useMemo(() => {
    return typeof onLaunchDashboard === 'function' ? onLaunchDashboard : () => scroll('how-to-use');
  }, [onLaunchDashboard, scroll]);

  return (
    <div ref={rootRef} className="landing-root ephera-premium-landing">
      <Shades />
      <LandingNav onLaunchDashboard={launchDashboard} scrollToSection={scroll} />

      <main className="relative z-10">
        <HeroScene onLaunchDashboard={launchDashboard} />
        <LiveSection />
        <HowToUseSection onLaunchDashboard={launchDashboard} />
        <PrivacySection />
        <CompareSection />
        <FinalCta onLaunchDashboard={launchDashboard} scrollToSection={scroll} />
      </main>
    </div>
  );
}
