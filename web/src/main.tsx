import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import './index.css';
import './i18n/index.ts';
import App from './App.tsx';
import { startAppSync } from './app/androidApp.ts';
import { overlays } from './overlayback.ts';

// Inside the Android app: its log to CineHarbor, the home addresses to the app.
startAppSync();

// The Back entries of the overlays: heard from the first moment, and one left behind by a reload is gone back over.
overlays().start();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
