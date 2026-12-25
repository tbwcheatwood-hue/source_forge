import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/manrope';
import '@fontsource-variable/jetbrains-mono';
import '@xterm/xterm/css/xterm.css';
import './styles.css';
import { App } from './App';
import { useController } from './state/useController';

function Root() {
  const controller = useController();
  return <App controller={controller} />;
}

createRoot(document.getElementById('root')!).render(<Root />);
