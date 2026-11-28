import { renderToString } from 'react-dom/server';
import App from './App';

// The landing page as HTML, for index.html (scripts/prerender.mjs). The browser's first
// drawing must match it exactly, so nothing here may depend on the device or the clock.
export function renderLanding() {
  return renderToString(<App />);
}
