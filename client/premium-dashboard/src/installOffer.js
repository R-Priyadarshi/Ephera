import { useEffect, useState } from 'react';

// Whether the browser is offering to install Ephera as an app. preloader-boot.js keeps the
// offer, which can come before this page is drawn. Always false in the HTML and in the first
// drawing, which has to match it.
export function useInstallOffer() {
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    const update = () => {
      const install = window.__epheraInstall;
      setOffered(Boolean(install && install.available()));
    };
    update();
    window.addEventListener('ephera:install-offer', update);
    return () => window.removeEventListener('ephera:install-offer', update);
  }, []);
  return offered;
}

// Opens the browser's own install dialog. Call it from a click.
export function installApp() {
  const install = window.__epheraInstall;
  if (install) install.prompt();
}
