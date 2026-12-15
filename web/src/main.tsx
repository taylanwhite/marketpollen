import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from '@mui/material/styles'
import CssBaseline from '@mui/material/CssBaseline'
import './brand-colors.css'
import theme from './theme'
import './index.css'
import App from './App.tsx'
import { hasUnsavedVisit } from './utils/visitDraft'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <App />
    </ThemeProvider>
  </StrictMode>,
)

// Register the service worker in production builds. In dev we skip so vite
// HMR isn't shadowed by stale caches.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => {
        // Auto-reload when a new service worker takes control so the user
        // gets the latest build without manual refresh
        registration.addEventListener('updatefound', () => {
          const next = registration.installing;
          if (!next) return;
          next.addEventListener('statechange', () => {
            if (next.state === 'installed' && navigator.serviceWorker.controller) {
              // There's a newer version waiting; activate it
              next.postMessage({ type: 'SKIP_WAITING' });
            }
          });
        });
      })
      .catch((err) => console.warn('Service worker registration failed', err));

    // Don't reload out from under someone filling in a visit: wait until the
    // app is next in the background with nothing unsaved, so they never see it.
    let reloading = false;
    let reloadWaiting = false;
    const reloadNow = () => {
      if (reloading) return;
      reloading = true;
      window.location.reload();
    };
    document.addEventListener('visibilitychange', () => {
      if (reloadWaiting && document.hidden && !hasUnsavedVisit()) reloadNow();
    });
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // Never refresh a visible screen during a deployment.
      reloadWaiting = true;
      if (document.hidden && !hasUnsavedVisit()) reloadNow();
    });
  });
}
