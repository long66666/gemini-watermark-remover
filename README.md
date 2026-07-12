# Gemini Watermark Remover — free, open-source, runs locally

Remove the visible **Gemini ★ sparkle watermark** from images you generated with
Google Gemini or **Nano Banana** — entirely on your own machine. No uploads, no
sign-up, no server. Works as a browser tool, a TypeScript library, and a CLI.

> **What this does — and doesn't.** This removes the *visible* corner sparkle
> overlay only. It does **not** touch [SynthID](https://deepmind.google/technologies/synthid/)
> or any other invisible provenance watermark, and it never will. Google itself
> already ships watermark-free images to AI Ultra subscribers; this tool gives
> the same clean canvas for content **you generated yourself**.

<!-- TODO: before/after image pair goes here once we have real samples -->

## Features

- **100% local** — images never leave your machine (browser `ImageData` in, `ImageData` out)
- **Two removal strategies**
  - *Template mode*: pixel-exact reverse alpha blending when the overlay template is known
  - *Inpaint mode*: dependency-free diffusion fill when it isn't
- **Auto-detection** of the sparkle region (corner scan heuristic, conservative by design)
- **Batch CLI** for folders of images — PNG, JPG, WebP
- Zero runtime dependencies in the core; `sharp` only for the CLI

## Gemini image watermark remover (browser)

Try the local demo:

```bash
npm install
npm run build
open demo/index.html   # everything runs in the tab
```

Or use the hosted version, no install required:
**[geminiwatermarkwiper.com](https://geminiwatermarkwiper.com)** — same engine, running in your tab.

## Library usage

```ts
import { removeWatermark } from 'gemini-watermark-remover';

// imageData: ImageData from a canvas, or { width, height, data }
const result = removeWatermark(imageData);

if (result.mode !== 'none') {
  ctx.putImageData(new ImageData(result.image.data, result.image.width, result.image.height), 0, 0);
}
```

With a known overlay template for exact reversal:

```ts
const result = removeWatermark(imageData, {
  template,                                  // RGBA overlay (alpha = opacity)
  region: { x, y, width, height },           // where it sits
});
```

## CLI

```bash
npx gemini-watermark-remover input.png              # writes input-clean.png
gwr *.png --suffix -nowm                            # batch
gwr shot.jpg -o clean.jpg --region 900,980,120,120  # explicit region
gwr img.png --mode template --template overlay.png  # exact reversal
```

## Gemini video watermark remover

On the roadmap — the same core applied per-frame via WebCodecs, capped at short
clips first. Watch the repo.

## Nano Banana watermark remover

Nano Banana is the community name for Gemini's image model — its images carry
the same visible sparkle, so everything here applies unchanged. Point the tool
at any Nano Banana output.

## How it works

The visible mark is composited as a standard alpha blend:

```
observed = α · overlay + (1 − α) · original
```

If you know the overlay (`α` and its color), the original is recoverable almost
exactly: `original = (observed − α · overlay) / (1 − α)` — that's *template
mode*, precise to rounding error. Where the overlay is near-opaque (no signal
left to invert) or no template is available, the region is filled by diffusion
inpainting instead.

Detection is a deliberate conservative corner-scan for compact, bright,
low-saturation blobs: a false *negative* (you pass `--region` manually) is
cheaper than the tool "cleaning" a bright patch of someone's actual image.

## Use responsibly

- Use this on **content you generated yourself**. Removing watermarks from
  other people's work may violate their rights and platform terms.
- Invisible provenance (SynthID) is deliberately left intact. This project is
  about a clean visual canvas, not about defeating AI-content detection.

## License

MIT
