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

  // The language of the page (client/i18n.js, whose LANGUAGES this list matches): the one the
  // address asks for (?lang=hi), or else the first of the device's own that the page has.
  // In another language than English, the page's words stay out of sight until they read in
  // it, and show after three seconds whatever happens. Nothing is remembered.
  const LANGUAGES = ['en', 'hi'];
  const language = [params.get('lang'), ...(navigator.languages || []), navigator.language]
    .map((tag) => String(tag || '').toLowerCase().split('-')[0])
    .find((code) => LANGUAGES.includes(code)) || 'en';
  if (language !== 'en') {
    root.lang = language;
    root.classList.add('translating');
    window.setTimeout(() => root.classList.remove('translating'), 3000);
    hint({ rel: 'modulepreload', href: `lang/${language}.js` });
  }
  // The Privacy and Terms pages (Stage 44) need the language and nothing else from here.
  if (root.hasAttribute('data-doc')) return;

  // The app is one script and the parts it imports. If one part does not arrive (a phone that
  // changes networks meanwhile is enough), none of it runs: the intro would say "Loading" for
  // good, and a join link would open a page whose buttons do nothing. Once every request has
  // ended, the app has shown one of its two views (renderShellView). If it has not, the page
  // says what happened. The translator is a part of the app, so the words are here.
  const NOT_LOADED = {
    en: [
      'Ephera did not load completely.',
      'Part of it did not arrive, so nothing here works yet. Check the connection and load it again. If that does not help, try a newer browser.',
      'Load again',
    ],
    hi: [
      'Ephera पूरा लोड नहीं हुआ।',
      'इसका एक हिस्सा नहीं पहुँचा, इसलिए यहाँ अभी कुछ काम नहीं करता। कनेक्शन जाँचें और इसे फिर से लोड करें। इससे बात न बने, तो कोई नया ब्राउज़र आज़माएँ।',
      'फिर से लोड करें',
    ],
  };
  window.addEventListener('load', () => {
    if (document.querySelector('.app-shell-landing, .app-shell-dashboard')) return;
    const [title, detail, again] = NOT_LOADED[language].map((words, i) => {
      const el = document.createElement(['strong', 'span', 'button'][i]);
      el.textContent = words;
      return el;
    });
    again.type = 'button';
    again.className = 'btn btn-primary';
    again.addEventListener('click', () => window.location.reload());
    const notice = document.createElement('div');
    notice.className = 'no-app';
    notice.setAttribute('role', 'alert');
    notice.setAttribute('translate', 'no');
    notice.setAttribute('data-nosnippet', ''); // not a line for a search result to quote
    notice.append(title, detail, again);
    for (const part of document.body.children) part.inert = true;
    document.body.append(notice);
    again.focus();
  });
  const joinLink = params.get('autojoin') === '1' || Boolean(String(params.get('roomId') || '').trim());
  // Stage 46: a sealed note's link (client/sealed-note.js) opens on the dashboard, asking for
  // the note's words.
  const noteLink = /(?:^#|&)note=[A-Za-z0-9_-]/.test(window.location.hash);
  const opensDashboard = joinLink
    || noteLink
    || params.get('dashboard') === '1'
    || params.get('view') === 'dashboard'
    || params.has('e2e');

  // Installing Ephera as an app. Chrome and Edge offer it once per page load, when they judge
  // that the visitor uses the site, and never inside the installed app; other browsers install
  // from their own menus. The offer can come before the "Install app" buttons are drawn, so it
  // is kept here for them. One offer opens the browser's dialog once. Nothing is remembered.
  let installOffer = null;
  const announceInstallOffer = () => window.dispatchEvent(new Event('ephera:install-offer'));
  window.addEventListener('beforeinstallprompt', (event) => {
    installOffer = event;
    announceInstallOffer();
  });
  window.addEventListener('appinstalled', () => {
    installOffer = null;
    announceInstallOffer();
  });
  window.__epheraInstall = Object.freeze({
    available: () => installOffer !== null,
    // Call from a click: the browser shows its dialog only in answer to one.
    prompt() {
      const offer = installOffer;
      installOffer = null;
      announceInstallOffer();
      if (!offer) return;
      try {
        const shown = offer.prompt();
        if (shown && typeof shown.catch === 'function') shown.catch(() => {});
      } catch {
        // The browser withdrew the offer; it makes a new one if it still can.
      }
    },
  });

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
