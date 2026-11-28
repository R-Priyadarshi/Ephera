import { useMemo } from 'react';
import CompareSection from './components/CompareSection';
import FinalCta from './components/FinalCta';
import HeroScene from './components/HeroScene';
import HowToUseSection from './components/HowToUseSection';
import LandingNav from './components/LandingNav';
import PrivacySection from './components/PrivacySection';

export default function App({ onLaunchDashboard, scrollToSection }) {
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
    <div className="landing-root ephera-premium-landing">
      <LandingNav onLaunchDashboard={launchDashboard} scrollToSection={scroll} />

      <main className="relative z-10">
        <HeroScene onLaunchDashboard={launchDashboard} scrollToSection={scroll} />
        <HowToUseSection onLaunchDashboard={launchDashboard} />
        <PrivacySection />
        <CompareSection />
        <FinalCta onLaunchDashboard={launchDashboard} scrollToSection={scroll} />
      </main>
    </div>
  );
}
