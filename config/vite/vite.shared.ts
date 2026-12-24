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
  'pdf-parse',
  // ws 的可选原生加速依赖：保持外部化，避免开发模式（development）被 Vite 生成顶层 throw 的 optional peer 占位模块导致主进程启动失败；运行时 require 失败会被 ws 的 try/catch 忽略并回退纯 JS 实现。
  'bufferutil',
  'utf-8-validate'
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
