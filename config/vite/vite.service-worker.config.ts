import { defineConfig } from 'vite';
import { nodeLibConfig } from './vite.shared';

export default defineConfig(nodeLibConfig('src/service-worker/entry.ts', 'service-worker'));
