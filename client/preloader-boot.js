(function bootEphera() {
  'use strict';

  // Runs before the page is drawn and decides what this visit needs first.
  //
  // A visit that goes straight to the dashboard (a join link, a dashboard link, a test page)
  // gets no intro and does not fetch the landing page's script: app.js fetches that only if
  // "About Ephera" is pressed. Every other visit starts on the landing page, behind the
  // intro. Its script and its heading font are asked for here, so that they arrive alongside
  // everything else and not after it. app.js decides the same thing the same way
  // (defaultDashboardView); the two must agree.
  //
  // How a browser is driven makes no difference. Search engines read the page with automated
  // browsers, and they have to be shown what a person is shown.
  const root = document.documentElement;
  const params = new URLSearchParams(window.location.search);
  const joinLink = params.get('autojoin') === '1' || Boolean(String(params.get('roomId') || '').trim());
  const opensDashboard = joinLink
    || params.get('dashboard') === '1'
    || params.get('view') === 'dashboard'
    || params.has('e2e');

  if (joinLink) {
    // A join link opens one room for a short while. It is not a page for a search engine to
    // keep, and it is not another address for the home page either.
    let robots = document.head.querySelector('meta[name="robots"]');
    if (!robots) {
      robots = document.createElement('meta');
      robots.setAttribute('name', 'robots');
      document.head.appendChild(robots);
    }
    robots.setAttribute('content', 'noindex');
    const canonical = document.head.querySelector('link[rel="canonical"]');
    if (canonical) canonical.remove();
  }

  if (opensDashboard) {
    // The landing page is in the HTML, so that it can be read without running anything. Keep
    // it out of sight until app.js has put the dashboard in its place.
    root.classList.add('ephera-opens-dashboard');
    return;
  }

  function hint(attributes) {
    const link = document.createElement('link');
    for (const name of Object.keys(attributes)) link.setAttribute(name, attributes[name]);
    document.head.appendChild(link);
  }
  hint({ rel: 'modulepreload', href: 'landing-react/landing-react.js' });
  hint({ rel: 'preload', href: 'fonts/sora-latin-wght-normal.woff2', as: 'font', type: 'font/woff2', crossorigin: '' });

  // Tests of the landing page itself can ask for it without the intro in front.
  if (window.__EPHERA_TEST_SKIP_PRELOADER__ !== true) {
    root.classList.add('ephera-preloader-enabled');
  }
}());
