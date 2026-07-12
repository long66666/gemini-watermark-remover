import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  format: 'iife',
  globalName: 'GWR',
  outfile: 'demo/gwr.js',
  target: 'es2020',
  minify: true,
});

console.log('demo bundle written to demo/gwr.js');
