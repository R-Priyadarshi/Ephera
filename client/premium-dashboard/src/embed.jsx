import React, { useEffect } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import App from './App';
import './index.css';

function scrollToLandingSection(id) {
  const target = document.getElementById(id);
  if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// `join`: straight to where the join code is typed.
function openDashboard({ join } = {}) {
  window.dispatchEvent(new CustomEvent('ephera:open-dashboard', { detail: { join } }));
}

const mount = document.getElementById('landing-react-root');

// The landing page's HTML is in the page from the start, but its buttons answer only once
// React has it. This mark says so; preloader.js and app.js wait for it.
function Ready({ children }) {
  useEffect(() => {
    mount.setAttribute('data-ready', '');
  }, []);
  return children;
}

if (mount) {
  const page = (
    <React.StrictMode>
      <Ready>
        <App onLaunchDashboard={openDashboard} scrollToSection={scrollToLandingSection} />
      </Ready>
    </React.StrictMode>
  );
  // index.html carries the landing page as HTML drawn at build time (scripts/prerender.mjs),
  // so that it can be read without running anything. React takes that HTML over instead of
  // drawing it again. Where there is none, as on the stand-alone development page, it draws.
  if (mount.firstElementChild) hydrateRoot(mount, page);
  else createRoot(mount).render(page);
}
