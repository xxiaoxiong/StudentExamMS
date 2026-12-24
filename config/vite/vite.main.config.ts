import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defineConfig, mergeConfig } from 'vite';
import { nodeLibConfig } from './vite.shared';

function computeBuildInfo() {
  const root = path.resolve(__dirname, '../..');
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: string };
    version = pkg.version || version;
  } catch { /* keep fallback */ }
  let commit = 'unknown';
  let dirty = false;
  try {
    commit = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
    dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
  } catch { /* git unavailable: keep honest unknown */ }
  return { version, commit, dirty, buildId: `${version}+${commit}${dirty ? '-modified' : ''}` };
}

const buildInfo = computeBuildInfo();

export default defineConfig((env) => mergeConfig(nodeLibConfig('src/main/index.ts', 'main')(env), {
  define: {
    __STUDYTRACK_DEV__: JSON.stringify(env.command === 'serve'),
    // Deterministic build identity (version + commit + dirty marker) so package output stays reproducible
    // between `npm run package` and `npm run make`, and can be verified in the About panel.
    __STUDYTRACK_BUILD_ID__: JSON.stringify(buildInfo.buildId),
    __STUDYTRACK_COMMIT__: JSON.stringify(buildInfo.commit),
    __STUDYTRACK_COMMIT_DIRTY__: JSON.stringify(buildInfo.dirty)
  }
}));
