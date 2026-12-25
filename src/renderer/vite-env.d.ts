/// <reference types="vite/client" />
import type { SourceForgeApi } from '../shared/contracts';

declare global {
  interface Window {
    sourceForge: SourceForgeApi;
  }
}

export {};
