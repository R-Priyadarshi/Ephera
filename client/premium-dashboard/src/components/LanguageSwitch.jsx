import { useEffect, useState } from 'react';

// The page in the other language (client/i18n.js does the work). Each language is named in
// itself, so that whoever reads it can find it, and the choice lasts as long as the page.
const NAMES = { en: 'English', hi: 'हिन्दी' };

export default function LanguageSwitch({ className = '' }) {
  // English in the HTML and in the first drawing, which has to match it.
  const [language, setLanguage] = useState('en');
  useEffect(() => {
    const update = () => setLanguage(document.documentElement.lang === 'hi' ? 'hi' : 'en');
    update();
    window.addEventListener('ephera:language', update);
    return () => window.removeEventListener('ephera:language', update);
  }, []);
  const other = language === 'hi' ? 'en' : 'hi';
  return (
    <button
      type="button"
      translate="no"
      lang={other}
      onClick={() => window.dispatchEvent(new CustomEvent('ephera:set-language', { detail: other }))}
      className={className}
    >
      {NAMES[other]}
    </button>
  );
}
