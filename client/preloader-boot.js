(function bootEphera() {
  'use strict';

  // Runs before the page is drawn and decides what this visit needs first.
  //
  // A visit that goes straight to the dashboard (a join link, a dashboard link, an automated
  // browser) gets no intro and does not fetch the landing page: app.js fetches that only if
  // "About Ephera" is pressed. Every other visit starts on the landing page, behind the
  // intro. Its script and its heading font are asked for here, so that they arrive alongside
  // everything else and not after it. app.js decides the same thing the same way
  // (defaultDashboardView); the two must agree.
  const params = new URLSearchParams(window.location.search);
  const opensDashboard = params.get('dashboard') === '1'
    || params.get('view') === 'dashboard'
    || params.get('autojoin') === '1'
    || Boolean(String(params.get('roomId') || '').trim())
    || Boolean(navigator.webdriver);
  if (opensDashboard) return;

  function hint(attributes) {
    const link = document.createElement('link');
    for (const name of Object.keys(attributes)) link.setAttribute(name, attributes[name]);
    document.head.appendChild(link);
  }
  hint({ rel: 'modulepreload', href: 'landing-react/landing-react.js' });
  hint({ rel: 'preload', href: 'fonts/sora-latin-wght-normal.woff2', as: 'font', type: 'font/woff2', crossorigin: '' });

  // Tests of the landing page itself can ask for it without the intro in front.
  if (window.__EPHERA_TEST_SKIP_PRELOADER__ !== true) {
    document.documentElement.classList.add('ephera-preloader-enabled');
  }
}());
