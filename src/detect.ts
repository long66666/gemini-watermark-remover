import { reverseAlphaBlend } from './blend.js';
import { SPARKLE_GEOMETRY, sparkleTemplate } from './template-sparkle.js';
import type { ImageDataLike, Rect, WatermarkTemplate } from './types.js';

export interface Match {
  /** Where the scaled template sits. */
  region: Rect;
  /** The template, scaled to this image. */
  template: WatermarkTemplate;
  /** Lower is better. See scoreRemoval. */
  score: number;
}

/**
 * Locate Gemini's sparkle mark by matching the known overlay template, not by
 * guessing at colours.
 *
 * Colour heuristics do not work here: a photograph is full of the same hues
 * the mark uses, and an earlier detector confidently locked onto a teal lake.
 * But the mark is a fixed asset composited at a deterministic proportional
 * position, so we can predict where it should be, then *verify* by trying the
 * removal and measuring whether it actually flattened anything.
 *
 * The score is the gradient energy left inside the mark's footprint after
 * reverse-blending. Correct template and placement erase the sparkle and the
 * energy collapses; a wrong guess leaves the sparkle in place (and smears the
 * image besides), so the energy stays high. That makes the search
 * self-verifying — and it gives us a principled way to say "no watermark
 * here" instead of scrubbing a clean photo.
 */
export function matchWatermark(img: ImageDataLike): Match | null {
  const base = sparkleTemplate();

  // Google composites the mark at a fixed *absolute* size and inset — 48px,
  // 96px from each edge — not scaled to the frame. Measured identical in a
  // 1024x1024 and a 1408x768 sample. (The square sample alone was misleading:
  // 48/1024 and 96/1024 look like clean 3/64 and 3/32 ratios, and a
  // proportional law fitted it perfectly while predicting 36px on 16:9, where
  // the mark is still 48px. It matched nothing.)
  //
  // Scales around the prediction are still searched, so an image Google chose
  // to scale differently — or one the user resized — is not written off.
  const scales = [0.7, 0.85, 1.0, 1.15, 1.3, 1.5].map(
    (k) => SPARKLE_GEOMETRY.sizePx * k,
  );
  const inset = SPARKLE_GEOMETRY.insetPx;

  let best: Match | null = null;

  const edge = Math.min(img.width, img.height);

  for (const size of scales) {
    const s = Math.round(size);
    if (s < 8 || s > edge / 2) continue;
    const tpl = scaleTemplate(base, s);

    // Predicted top-left, bottom-right anchored. The inset is measured to the
    // mark's far edge, so scale it with the template.
    const scaledInset = inset * (s / SPARKLE_GEOMETRY.sizePx);
    const px = Math.round(img.width - scaledInset - s);
    const py = Math.round(img.height - scaledInset - s);

    // Search a window around the prediction: rounding and any small offset in
    // Google's layout should not cost us the match.
    const span = Math.max(10, Math.round(s * 0.6));
    const step = Math.max(1, Math.round(s / 24));

    for (let dy = -span; dy <= span; dy += step) {
      for (let dx = -span; dx <= span; dx += step) {
        const x = px + dx;
        const y = py + dy;
        if (x < 0 || y < 0 || x + s > img.width || y + s > img.height) continue;

        const score = matchScore(img, tpl, x, y);
        if (!best || score > best.score) {
          best = {
            region: { x, y, width: s, height: s },
            template: tpl,
            score,
          };
        }
      }
    }
  }

  // No correlation means no mark. Report nothing rather than scrub a clean
  // photo — a false negative costs the user a manual selection, a false
  // positive costs them their image.
  if (!best || best.score < MIN_CORRELATION) return null;

  // Refine to the pixel. The coarse pass samples scale in ~4px jumps, and
  // landing 4px off leaves the template's edges misaligned — which shows up as
  // a faint outline of the sparkle exactly where it used to be. Worth the
  // extra milliseconds.
  return refine(img, base, best);
}

/** Local search at single-pixel granularity around the coarse winner. */
function refine(img: ImageDataLike, base: WatermarkTemplate, coarse: Match): Match {
  let best = coarse;

  for (let s = coarse.region.width - 4; s <= coarse.region.width + 4; s++) {
    if (s < 8) continue;
    const tpl = s === coarse.region.width ? coarse.template : scaleTemplate(base, s);
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        const x = coarse.region.x + dx;
        const y = coarse.region.y + dy;
        if (x < 0 || y < 0 || x + s > img.width || y + s > img.height) continue;

        const score = matchScore(img, tpl, x, y);
        if (score > best.score) {
          best = { region: { x, y, width: s, height: s }, template: tpl, score };
        }
      }
    }
  }
  return best;
}

/**
 * Correlation floor for calling it a match.
 *
 * Genuine sparkles score 0.88-0.94, so this leaves a wide margin. It is set
 * this high deliberately: at 0.45, the bright strokes of Gemini's *large*
 * wordmark — a different overlay we have no template for — correlated to 0.49
 * and the sparkle template got stamped onto the wrong thing. Refusing a mark
 * we cannot model beats half-erasing it.
 */
const MIN_CORRELATION = 0.65;

/** Region-only view, for callers that just want the box. */
export function detectWatermarkRegion(img: ImageDataLike): Rect | null {
  return matchWatermark(img)?.region ?? null;
}

/**
 * Normalised cross-correlation between the image's local brightness excess and
 * the template's alpha. Higher is better; 1 is a perfect match.
 *
 * The overlay is a light wash: observed = a*C + (1 - a)*bg, so the excess over
 * the local background is a*(C - bg) — directly proportional to alpha, whatever
 * the background happens to be. NCC keys on that shape and divides out the
 * (C - bg) factor, so the same threshold works on a dark photo and a white one.
 *
 * An earlier attempt scored "gradient energy after removal" instead, and it
 * quietly failed: over-removing with an oversized template also flattens
 * gradients, so the metric rewarded the wrong scale and had no sharp peak.
 */
function matchScore(
  img: ImageDataLike,
  tpl: WatermarkTemplate,
  atX: number,
  atY: number,
): number {
  const s = tpl.width;

  // Local background: mean luminance of a ring just outside the template.
  let bgSum = 0;
  let bgN = 0;
  const pad = Math.max(2, Math.round(s * 0.15));
  for (let y = atY - pad; y < atY + s + pad; y++) {
    if (y < 0 || y >= img.height) continue;
    for (let x = atX - pad; x < atX + s + pad; x++) {
      if (x < 0 || x >= img.width) continue;
      if (x >= atX && x < atX + s && y >= atY && y < atY + s) continue;
      bgSum += lum(img, (y * img.width + x) * 4);
      bgN++;
    }
  }
  if (!bgN) return -1;
  const bg = bgSum / bgN;

  // Correlate excess-over-background against template alpha.
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, n = 0;
  for (let ty = 0; ty < s; ty++) {
    const y = atY + ty;
    if (y < 0 || y >= img.height) continue;
    for (let tx = 0; tx < s; tx++) {
      const x = atX + tx;
      if (x < 0 || x >= img.width) continue;
      const a = tpl.data[(ty * s + tx) * 4 + 3];
      const e = lum(img, (y * img.width + x) * 4) - bg;
      sx += e; sy += a;
      sxx += e * e; syy += a * a; sxy += e * a;
      n++;
    }
  }
  if (n < 16) return -1;

  const cov = sxy / n - (sx / n) * (sy / n);
  const vx = sxx / n - (sx / n) ** 2;
  const vy = syy / n - (sy / n) ** 2;
  const denom = Math.sqrt(vx * vy);
  return denom > 1e-6 ? cov / denom : -1;
}

function lum(img: ImageDataLike, i: number): number {
  return 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
}

/** Bilinear resize of the RGBA template. */
function scaleTemplate(tpl: WatermarkTemplate, size: number): WatermarkTemplate {
  const { width: sw, height: sh, data: src } = tpl;
  const out = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    const fy = ((y + 0.5) * sh) / size - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)));
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < size; x++) {
      const fx = ((x + 0.5) * sw) / size - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx)));
      const x1 = Math.min(sw - 1, x0 + 1);
      const wx = fx - x0;

      const i00 = (y0 * sw + x0) * 4;
      const i01 = (y0 * sw + x1) * 4;
      const i10 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const o = (y * size + x) * 4;

      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] * (1 - wx) + src[i01 + c] * wx;
        const bot = src[i10 + c] * (1 - wx) + src[i11 + c] * wx;
        out[o + c] = Math.round(top * (1 - wy) + bot * wy);
      }
    }
  }
  return { width: size, height: size, data: out };
}
