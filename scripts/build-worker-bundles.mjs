import path from 'node:path';
import { build } from 'vite';

const root = process.cwd();
for (const cfg of ['config/vite/vite.parser-worker.config.ts', 'config/vite/vite.service-worker.config.ts']) {
  await build({ root, configFile: path.join(root, cfg), mode: 'production' });
  console.log(`Built worker bundle from ${cfg}`);
}
