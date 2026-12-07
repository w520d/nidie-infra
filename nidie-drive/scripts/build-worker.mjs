import { build } from 'esbuild';
import { statSync } from 'node:fs';

await build({
  entryPoints: ['src/worker/index.ts'],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  conditions: ['workerd', 'worker', 'browser'],
  loader: { '.html': 'text' },
  outfile: 'dist/worker.js',
  minify: true,
  logLevel: 'info',
});

const size = statSync('dist/worker.js').size;
console.log(`dist/worker.js: ${(size / 1024).toFixed(1)} KiB`);
if (size > 2 * 1024 * 1024) {
  console.error('ERROR: worker bundle exceeds 2 MiB budget');
  process.exit(1);
}
