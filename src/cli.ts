#!/usr/bin/env node
/**
 * gwr — Gemini watermark remover CLI.
 *
 *   gwr input.png [more.png ...] [-o out.png] [--mode auto|template|inpaint]
 *       [--region x,y,w,h] [--template overlay.png] [--suffix -clean]
 *
 * With multiple inputs, -o is ignored and each file is written next to the
 * original with the suffix (default "-clean").
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import { removeWatermark } from './index.js';
import type { Rect, RemovalMode, WatermarkTemplate } from './types.js';

interface Args {
  inputs: string[];
  out?: string;
  mode: RemovalMode;
  region?: Rect;
  templatePath?: string;
  suffix: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { inputs: [], mode: 'auto', suffix: '-clean' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '-o':
      case '--out':
        args.out = argv[++i];
        break;
      case '--mode':
        args.mode = argv[++i] as RemovalMode;
        break;
      case '--suffix':
        args.suffix = argv[++i];
        break;
      case '--template':
        args.templatePath = argv[++i];
        break;
      case '--region': {
        const [x, y, w, h] = argv[++i].split(',').map(Number);
        if ([x, y, w, h].some((n) => !Number.isFinite(n))) {
          fail(`--region expects x,y,w,h — got "${argv[i]}"`);
        }
        args.region = { x, y, width: w, height: h };
        break;
      }
      case '-h':
      case '--help':
        printHelp();
        process.exit(0);
        break;
      default:
        if (a.startsWith('-')) fail(`Unknown option ${a}`);
        args.inputs.push(a);
    }
  }
  if (args.inputs.length === 0) {
    printHelp();
    process.exit(1);
  }
  return args;
}

function printHelp(): void {
  console.log(
    `gwr — remove the visible Gemini/Nano Banana watermark from your own images

Usage:
  gwr input.png [more.png ...] [options]

Options:
  -o, --out <file>       Output path (single input only)
  --suffix <s>           Output suffix for batch mode (default "-clean")
  --mode <m>             auto | template | inpaint   (default auto)
  --template <file>      RGBA overlay template for exact reversal
  --region <x,y,w,h>     Skip detection, clean this region
  -h, --help             Show help

Only the visible overlay is removed. SynthID / invisible provenance
watermarks are untouched. Use on content you generated yourself.`,
  );
}

function fail(msg: string): never {
  console.error(`gwr: ${msg}`);
  process.exit(1);
}

async function loadTemplate(file: string): Promise<WatermarkTemplate> {
  const sharp = (await import('sharp')).default;
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data),
  };
}

async function processFile(
  file: string,
  outPath: string,
  args: Args,
  template?: WatermarkTemplate,
): Promise<void> {
  const sharp = (await import('sharp')).default;
  const { data, info } = await sharp(await readFile(file))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const result = removeWatermark(
    { width: info.width, height: info.height, data: new Uint8ClampedArray(data) },
    { mode: args.mode, region: args.region, template },
  );

  if (result.mode === 'none') {
    console.warn(`${file}: no watermark region detected — copied unchanged`);
  } else {
    const r = result.region!;
    console.log(
      `${file}: cleaned ${r.width}x${r.height} @ (${r.x},${r.y}) via ${result.mode} -> ${outPath}`,
    );
  }

  const ext = path.extname(outPath).toLowerCase();
  let pipeline = sharp(Buffer.from(result.image.data.buffer), {
    raw: { width: result.image.width, height: result.image.height, channels: 4 },
  });
  pipeline =
    ext === '.jpg' || ext === '.jpeg'
      ? pipeline.jpeg({ quality: 95 })
      : ext === '.webp'
        ? pipeline.webp({ quality: 95 })
        : pipeline.png();
  await writeFile(outPath, await pipeline.toBuffer());
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const template = args.templatePath ? await loadTemplate(args.templatePath) : undefined;
  if (args.mode === 'template' && !template) fail('--mode template requires --template');

  for (const file of args.inputs) {
    const outPath =
      args.inputs.length === 1 && args.out
        ? args.out
        : path.join(
            path.dirname(file),
            `${path.basename(file, path.extname(file))}${args.suffix}${path.extname(file) || '.png'}`,
          );
    await processFile(file, outPath, args, template);
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
