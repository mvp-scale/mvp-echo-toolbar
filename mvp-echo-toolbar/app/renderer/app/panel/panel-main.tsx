import React from 'react';
import ReactDOM from 'react-dom/client';
import PanelApp from './PanelApp';
import './panel.css';

const rootElement = document.getElementById('panel-root');
if (!rootElement) {
  throw new Error('Panel root element not found');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <PanelApp />
  </React.StrictMode>
);
