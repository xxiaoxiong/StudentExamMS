import path from 'node:path';
import { builtinModules } from 'node:module';
import type { ConfigEnv } from 'vite';

export const rootDir = path.resolve(__dirname, '../..');

export const aliases = {
  '@shared': path.resolve(rootDir, 'src/shared'),
  '@main': path.resolve(rootDir, 'src/main'),
  '@service': path.resolve(rootDir, 'src/service-worker'),
  '@parser': path.resolve(rootDir, 'src/parser-worker'),
  '@renderer': path.resolve(rootDir, 'src/renderer')
};

export const nodeExternals = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  'electron',
  'better-sqlite3',
  'xlsx',
  'archiver',
  'unzipper',
  'mammoth',
  'pdf-parse'
];

export function nodeLibConfig(entryPath: string, outputName: string, extraExternal: string[] = []) {
  return (env: ConfigEnv) => ({
    target: 'node22',
    build: {
      target: 'node22',
      ssr: true,
      outDir: '.vite/build',
      emptyOutDir: false,
      lib: {
        entry: { [outputName]: path.resolve(rootDir, entryPath) },
        formats: ['cjs' as const],
        fileName: () => `${outputName}.js`
      },
      rollupOptions: {
        external: [...nodeExternals, ...extraExternal],
        output: {
          inlineDynamicImports: true,
          entryFileNames: `${outputName}.js`,
          chunkFileNames: `${outputName}-[name].js`
        }
      },
      sourcemap: false,
      minify: env.mode === 'production'
    },
    resolve: {
      alias: aliases,
      conditions: ['node'],
      mainFields: ['module', 'jsnext:main', 'jsnext']
    },
    // Bundle the AI framework runtime into main/worker bundles so packaged apps don't require
    // dependency test/fixture trees (e.g. @langchain/core testing helpers) at runtime.
    ssr: {
      noExternal: true as const
    }
  });
}
