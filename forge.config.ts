import path from 'node:path';
import type { ForgeConfig } from '@electron-forge/shared-types';
import pkg from './package.json';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { VitePlugin } from '@electron-forge/plugin-vite';

const config: ForgeConfig = {
  packagerConfig: {
    name: 'study-track',
    executableName: 'study-track',
    appCopyright: 'Copyright (C) 2026 StudyTrack',
    icon: 'resources/icon.ico',
    asar: { unpack: '**/*.node' },
    prune: true,
    // Optional local Electron zip directory for offline/slow-network packaging; default behavior is unchanged.
    ...(process.env.STUDYTRACK_ELECTRON_ZIP_DIR ? { electronZipDir: path.resolve(process.env.STUDYTRACK_ELECTRON_ZIP_DIR) } : {}),
    // Forge Vite plugin defaults to ignoring everything outside /.vite, which skips /node_modules entirely
    // before prune runs. Allow node_modules paths here; packager's prune filter still excludes devDependency module roots.
    ignore: (file: string) => {
      if (!file) return false;
      // Exclude bundler/test caches inside node_modules (e.g. node_modules/.vite/vitest results.json)
      // so running unit tests never changes app.asar bytes or leaks test cache into the installer.
      if (file === '/node_modules/.vite' || file.startsWith('/node_modules/.vite/')) return true;
      if (file === '/node_modules/.cache' || file.startsWith('/node_modules/.cache/')) return true;
      if (file === '/' || file.startsWith('/.vite')) return false;
      if (file === '/package.json') return false;
      if (file === '/node_modules' || file.startsWith('/node_modules/')) {
        // AI framework runtime is bundled into main.js by Vite; do not ship the dependency package trees
        // (which contain their own testing/fixture files) inside the installer.
        if (/^\/node_modules\/(@langchain|langchain|langsmith)(\/|$)/.test(file)) return true;
        // Never ship dependency test/docs/fixture trees (V2-607 package hygiene: no fixtures/tests in installer).
        const parts = file.split('/').filter(Boolean);
        if (parts.some((p) => /^(tests?|__tests__|testing|fixtures?|docs|examples?|__fixtures__)$/i.test(p))) return true;
        if (/\.(map|ts|tsx)$/.test(file) && !/better-sqlite3/.test(file)) {
          // Keep runtime .js/.cjs/.mjs/.json/.node; strip source maps to reduce package size.
          return /\.map$/.test(file);
        }
        return false;
      }
      return true;
    },
    win32metadata: {
      CompanyName: 'StudyTrack',
      ProductName: '学业成长追踪系统',
      OriginalFilename: 'study-track.exe',
      FileDescription: '学生学业成长追踪与考试诊断系统'
    }
  },
  rebuildConfig: {
    force: true,
    onlyModules: ['better-sqlite3']
  },
  makers: [
    new MakerSquirrel({
      name: 'study-track',
      authors: 'StudyTrack',
      description: '学生学业成长追踪与考试诊断系统（本地单机版）',
      exe: 'study-track.exe',
      setupExe: `StudyTrack-${pkg.version}-Setup.exe`,
      noMsi: true,
      signWithParams: undefined
    }),
    new MakerZIP({}, ['win32'])
  ],
  plugins: [
    new VitePlugin({
      build: [
        { entry: 'src/main/index.ts', config: 'config/vite/vite.main.config.ts', target: 'main' },
        { entry: 'src/preload/index.ts', config: 'config/vite/vite.preload.config.ts', target: 'preload' },
        { entry: 'src/service-worker/entry.ts', config: 'config/vite/vite.service-worker.config.ts', target: 'main' },
        { entry: 'src/parser-worker/entry.ts', config: 'config/vite/vite.parser-worker.config.ts', target: 'main' }
      ],
      renderer: [
        { name: 'main_window', config: 'config/vite/vite.renderer.config.ts' }
      ]
    })
  ],
  hooks: {
    packageAfterPrune: async (_forgeConfig, buildPath) => {
      // Packaged smoke assertion: worker bundles and pruned production runtime modules must exist in staging dir.
      const fs = await import('node:fs');
      const path = await import('node:path');
      const required = [
        '.vite/build/main.js',
        '.vite/build/preload.js',
        '.vite/build/service-worker.js',
        '.vite/build/parser-worker.js',
        'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
        'node_modules/xlsx/package.json',
        'node_modules/archiver/package.json',
        'node_modules/unzipper/package.json',
        'node_modules/mammoth/package.json',
        'node_modules/pdf-parse/package.json'
      ];
      for (const rel of required) {
        const p = path.join(buildPath, rel);
        if (!fs.existsSync(p)) throw new Error(`Missing packaged runtime file (afterPrune): ${rel}`);
      }
      // Dev dependencies must have been pruned out.
      if (fs.existsSync(path.join(buildPath, 'node_modules/vitest/package.json'))) {
        throw new Error('Dev dependency vitest leaked into packaged node_modules');
      }
    },
    postPackage: async (_forgeConfig, options) => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      for (const outDir of options.outputPaths || []) {
        const asarPath = path.join(outDir, 'resources/app.asar');
        if (!fs.existsSync(asarPath)) throw new Error(`Missing app.asar in ${outDir}`);
        const { createRequire } = await import('node:module');
        const req = createRequire(process.cwd() + '/package.json');
        const asar = req('@electron/asar') as { listPackage(p: string): string[] };
        const entries = asar.listPackage(asarPath).map((e) => e.replace(/\\/g, '/'));
        const mustHave = [
          '/.vite/build/main.js',
          '/node_modules/xlsx/package.json',
          '/node_modules/archiver/package.json',
          '/node_modules/zod/package.json'
        ];
        for (const m of mustHave) {
          if (!entries.includes(m)) throw new Error(`app.asar missing required entry ${m}; total entries=${entries.length}`);
        }
        if (entries.some((e) => e.startsWith('/tests/') || e.startsWith('/docs/') || e.startsWith('/src/'))) {
          throw new Error('Source/test/docs directories must not leak into app.asar');
        }
        if (entries.some((e) => e.startsWith('/node_modules/.vite/') || e.startsWith('/node_modules/.cache/'))) {
          throw new Error('Build/test cache directories under node_modules must not leak into app.asar');
        }
        const unpackedNative = path.join(outDir, 'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
        if (!fs.existsSync(unpackedNative)) throw new Error(`Unpacked better_sqlite3.node missing: ${unpackedNative}`);
        // Manifest outside app.asar (keeps app.asar bytes/hash reproducible) so start-app.bat can verify
        // which exact build and source fingerprint a packaged directory contains.
        const { writePackagedBuildInfo } = await import('./scripts/lib/packaged-launch.mjs');
        writePackagedBuildInfo(process.cwd(), outDir);
      }
    }
  }
};

export default config;
