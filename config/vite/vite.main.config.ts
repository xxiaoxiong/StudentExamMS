import { defineConfig, mergeConfig } from 'vite';
import { nodeLibConfig } from './vite.shared';

export default defineConfig((env) => mergeConfig(nodeLibConfig('src/main/index.ts', 'main')(env), {
  define: {
    __STUDYTRACK_DEV__: JSON.stringify(env.command === 'serve')
  }
}));
