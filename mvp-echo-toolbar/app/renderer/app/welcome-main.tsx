import React, { useState, useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import { WelcomeScreen, loadWelcomeVersion } from './components/WelcomeScreen';
import './styles/globals.css';

const rootElement = document.getElementById('welcome-root');
if (!rootElement) {
  throw new Error('Welcome root element not found');
}

function handleDismiss() {
  try {
    (window as any).electronAPI.closeWelcome();
  } catch (_e) {
    window.close();
  }
}

function WelcomeApp() {
  const [version, setVersion] = useState<string | null>(null); // null: still asking

  useEffect(() => {
    loadWelcomeVersion((window as any).electronAPI).then(setVersion);
  }, []);

  if (version === null) return null;

  return <WelcomeScreen onDismiss={handleDismiss} version={version} />;
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <WelcomeApp />
  </React.StrictMode>
);
