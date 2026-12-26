import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { CounselClient, type ConnectionInfo } from './client';
import './styles.css';

async function resolveConnection(): Promise<ConnectionInfo> {
  if (window.counselDesktop) {
    return window.counselDesktop.getConnection();
  }
  const url = `${window.location.protocol}//${window.location.host}`;
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}/ws`;
  const token = window.location.hash.startsWith('#token=') ? window.location.hash.slice('#token='.length) : '';
  if (token) window.history.replaceState(null, '', window.location.pathname);
  return { url, wsUrl, token };
}

async function bootstrap() {
  const conn = await resolveConnection();
  const client = new CounselClient(conn);
  const rootEl = document.getElementById('root');
  if (rootEl) {
    createRoot(rootEl).render(
      <React.StrictMode>
        <App client={client} />
      </React.StrictMode>,
    );
  }
}

void bootstrap();
