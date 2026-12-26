(function startEpheraPreloader() {
  'use strict';

  const root = document.documentElement;
  const preloader = document.getElementById('ephera-preloader');
  const app = document.querySelector('main.app');

  if (!preloader || !root.classList.contains('ephera-preloader-enabled')) {
    if (preloader) preloader.hidden = true;
    return;
  }

  const status = document.getElementById('ephera-preloader-status');
  const skip = document.getElementById('ephera-preloader-skip');
  const mark = document.getElementById('ephera-preloader-enter');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // How long the intro plays when nobody skips it.
  const playDuration = reducedMotion ? 180 : 1700;
  // The intro is also the loading screen: it stays until the landing page is there. This is
  // the limit for a page that never arrives, so that the intro cannot stay for good.
  const maximumWait = 12000;
  let pageReady = false;
  let introPlayed = false;
  let skipRequested = false;
  let isDismissing = false;
  let isFinished = false;

  if (app) {
    app.inert = true;
    app.setAttribute('aria-hidden', 'true');
  }

  function delay(milliseconds) {
    return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
  }

  function waitForWindowLoad() {
    if (document.readyState === 'complete') return Promise.resolve();
    return new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
  }

  // The landing page's HTML is in the page from the start; it works once its script has taken
  // it over and marked the root data-ready (premium-dashboard/src/embed.jsx).
  function landingReady() {
    return !!document.querySelector('#landing-react-root[data-ready]');
  }

  function waitForLanding() {
    if (landingReady()) return Promise.resolve();
    const landingRoot = document.getElementById('landing-react-root');
    if (!landingRoot) return new Promise(() => {});
    return new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        if (!landingReady()) return;
        observer.disconnect();
        resolve();
      });
      observer.observe(landingRoot, { attributes: true, attributeFilter: ['data-ready'] });
    });
  }

  // The font of the page's headline, asked for by name: a browser may leave it alone while the
  // text that uses it is hidden, and the headline would change its shape on opening.
  function waitForFonts() {
    if (!document.fonts || !document.fonts.load) return Promise.resolve();
    return document.fonts.load('700 1em Sora').catch(() => {});
  }

  function finishDismissal() {
    if (isFinished) return;
    isFinished = true;
    preloader.hidden = true;
    root.classList.remove('ephera-preloader-enabled', 'ephera-preloader-revealing');
    if (app) {
      app.inert = false;
      app.removeAttribute('aria-hidden');
    }
    window.dispatchEvent(new CustomEvent('ephera:preloader-complete'));
  }

  // The mark goes to its place in the page's bar, which shows its own once the intro is gone.
  // With no landing page to go to, it fades with the rest.
  function sendMarkHome() {
    if (!mark) return;
    const home = document.querySelector('.landing-nav-surface img');
    const to = home ? home.getBoundingClientRect() : null;
    if (!to || !to.width) {
      mark.style.opacity = '0';
      return;
    }
    const from = mark.getBoundingClientRect();
    mark.style.transform = `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${to.width / from.width})`;
  }

  function dismiss() {
    if (isDismissing) return;
    isDismissing = true;
    if (status) status.textContent = 'Ready';
    root.classList.add('ephera-preloader-revealing');
    preloader.classList.add('is-exiting');
    sendMarkHome();
    // The page's pictures begin to move from here (premium-dashboard/src/usePlay.js).
    window.dispatchEvent(new CustomEvent('ephera:preloader-opening'));

    if (reducedMotion) {
      window.setTimeout(finishDismissal, 120);
      return;
    }

    // What goes last is the intro's own ground. Transitions of its children bubble up here
    // too and must not end it early; the timer covers a browser that reports none, with time
    // to spare for a slow device whose animation starts late.
    const fallback = window.setTimeout(finishDismissal, 1100);
    const onTransitionEnd = (event) => {
      if (event.target !== preloader) return;
      preloader.removeEventListener('transitionend', onTransitionEnd);
      window.clearTimeout(fallback);
      finishDismissal();
    };
    preloader.addEventListener('transitionend', onTransitionEnd);
  }

  // The intro opens by itself: when the page is there and the intro has played, or, for a
  // visitor who asked to skip it, as soon as the page is there. Nobody has to click.
  function openWhenDue() {
    if (pageReady && (introPlayed || skipRequested)) dismiss();
  }

  function requestSkip() {
    skipRequested = true;
    openWhenDue();
  }

  if (mark) mark.addEventListener('click', requestSkip);
  if (skip) skip.addEventListener('click', requestSkip);

  const loaded = Promise.all([waitForWindowLoad(), waitForLanding(), waitForFonts()]).catch(() => {});
  Promise.race([loaded, delay(maximumWait)]).then(() => {
    // Still no working landing page after all that time. The app itself does not need it:
    // show the app, not a page whose buttons do nothing.
    if (!landingReady()) {
      window.dispatchEvent(new CustomEvent('ephera:open-dashboard'));
    }
    pageReady = true;
    openWhenDue();
  });
  delay(playDuration).then(() => {
    introPlayed = true;
    openWhenDue();
  });
}());
