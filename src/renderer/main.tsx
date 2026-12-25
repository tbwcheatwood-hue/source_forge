import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/manrope';
import '@fontsource-variable/jetbrains-mono';
import '@xterm/xterm/css/xterm.css';
import './styles.css';
import { App } from './App';
import { Controller } from './state/useController';

const controller: Controller = {} as Controller;
createRoot(document.getElementById('root')!).render(<App controller={controller} />);
