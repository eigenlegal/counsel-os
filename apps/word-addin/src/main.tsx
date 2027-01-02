import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

function mount() {
  const container = document.getElementById('root');
  if (!container) return;
  createRoot(container).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

if (typeof window !== 'undefined' && window.Office?.onReady) {
  void window.Office.onReady().finally(mount);
} else {
  mount();
}
