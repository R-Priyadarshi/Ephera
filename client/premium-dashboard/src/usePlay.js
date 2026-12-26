import { useEffect, useLayoutEffect, useState } from 'react';

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

// An effect that runs before the browser paints. When the page is drawn at build time there
// is nothing to paint, and React wants the ordinary kind there.
export const useEffectBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

// Whether this device asks for less motion, kept up to date if the setting changes.
//
// The landing page is drawn at build time, where no device has asked for anything, and the
// browser's first drawing must match it. Both show every picture standing still. What the
// device asks for is read before the first paint, so the picture a person sees is already
// the right one.
function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(true);

  useEffectBeforePaint(() => {
    if (typeof window.matchMedia !== 'function') {
      setReduced(false);
      return undefined;
    }
    const query = window.matchMedia(REDUCED_MOTION);
    const update = () => setReduced(query.matches);
    update();
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', update);
      return () => query.removeEventListener('change', update);
    }
    // Safari before 14 has only the older pair.
    query.addListener(update);
    return () => query.removeListener(update);
  }, []);

  return reduced;
}

// Whether a person can see the element: this much of it is on screen, in the tab in front,
// and the intro no longer covers the page.
function useSeen(ref, part) {
  const [seen, setSeen] = useState(false);

  useEffect(() => {
    const page = document.documentElement.classList;
    let onScreen = typeof IntersectionObserver !== 'function';
    const update = () => {
      const covered = page.contains('ephera-preloader-enabled') && !page.contains('ephera-preloader-revealing');
      setSeen(onScreen && !covered && document.visibilityState === 'visible');
    };
    const observer = onScreen ? null : new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting;
      update();
    }, { threshold: part });
    if (observer) observer.observe(ref.current);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('ephera:preloader-opening', update);
    update();
    return () => {
      if (observer) observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('ephera:preloader-opening', update);
    };
  }, [ref, part]);

  return seen;
}

// How a picture on the page may move, for its `data-play` attribute: 'on' while it can be
// seen; 'held' while it cannot, so that it goes on from where it was; and nothing at all
// where it stands still, as drawn at build time and on a device that asks for less motion.
export default function usePlay(ref, part = 0.1) {
  const still = usePrefersReducedMotion();
  const seen = useSeen(ref, part);
  if (still) return undefined;
  return seen ? 'on' : 'held';
}
