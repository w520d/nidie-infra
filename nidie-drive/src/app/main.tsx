import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { initTheme } from './theme';
import './styles.css';

initTheme();

// Sprint1 P0: after a deploy, an old tab may request a hashed chunk that
// no longer exists (dynamic import 404 -> blank modal). Reload once to
// pick up the new shell; sessionStorage guard prevents a reload loop.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  try {
    if (!sessionStorage.getItem('nidie-preload-reloaded')) {
      sessionStorage.setItem('nidie-preload-reloaded', '1');
      window.location.reload();
    }
  } catch { window.location.reload(); }
});

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* PWA 注册失败静默忽略 */
    });
  });
}
