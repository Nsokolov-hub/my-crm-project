import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource-variable/manrope';
import './styles/main.scss';
import { App } from './app/App';
import { reloadOnMissingBuild } from './lib/releaseReload';
import { captureInstallPrompt } from './pwa/install';

captureInstallPrompt();
window.addEventListener('vite:preloadError', reloadOnMissingBuild);
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
