import { defineConfig } from 'vite';
import { nodeLibConfig } from './vite.shared';

export default defineConfig(nodeLibConfig('src/parser-worker/entry.ts', 'parser-worker'));
