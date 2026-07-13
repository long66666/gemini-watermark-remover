import { reverseAlphaBlend } from './blend.js';
import { SPARKLE_GEOMETRY, sparkleTemplate } from './template-sparkle.js';
import type { ImageDataLike, Rect, WatermarkTemplate } from './types.js';

export interface Match {
  /** Where the scaled template sits. */
  region: Rect;
  /** The template, scaled to this image. */
  template: WatermarkTemplate;
  /** Correlation with the template, 0..1. Higher is better. See matchScore. */
  score: number;
}

/**
 * Locate Gemini's sparkle mark by matching its known overlay template.
 *
 * Colour heuristics do not work here — a photograph is full of the same hues
 * the mark uses, and an early detector confidently locked onto a teal lake. But
 * the mark is a fixed asset at a fixed size and offset, so we can predict where
 * it must be and score how well the template explains what is actually there.
 */
export function matchWatermark(img: ImageDataLike): Match | null {
  const base = sparkleTemplate();

  // Correlate against a mildly blurred luminance plane, computed once.
  //
  // The mark is a smooth 48px blob; the things that drown it out are fine —
  // asphalt grain, foliage, film noise. Low-passing first suppresses that
  // texture without touching the mark, and it is the difference between
  // working and not: a cat photographed on gravel scored 0.592 unblurred,
  // under any threshold that also rejects non-matches, and 0.795 at radius 2.
  // Blurring harder keeps lifting true matches, but it lifts smooth
  // watermark-free images faster, so the margin peaks here.
  const luma = blurredLuma(img, LUMA_BLUR_RADIUS);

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

        const score = matchScore(luma, img.width, img.height, tpl, x, y);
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

  // Refine on the *unblurred* plane. Blurring is what let us find the mark at
  // all on a noisy background, but it rounds off the correlation peak, so the
  // winning scale can land a few pixels out — and a template a few pixels off
  // leaves a faint outline of the sparkle exactly where it used to be. Detect
  // blurred for the signal; align sharp for the fit.
  const sharp = blurredLuma(img, 0);
  return refine(sharp, img.width, img.height, base, best);
}

/**
 * Local search at single-pixel granularity around the coarse winner.
 *
 * `coarse.score` was measured on a different (blurred) plane, so it is not
 * comparable to anything scored here — re-score the starting point first, or
 * every candidate loses to a number it was never competing against.
 */
function refine(
  luma: Float32Array,
  width: number,
  height: number,
  base: WatermarkTemplate,
  coarse: Match,
): Match {
  let bestFit = matchScore(
    luma, width, height, coarse.template, coarse.region.x, coarse.region.y,
  );
  let best: Match = coarse;

  // Sweep scales around *both* the coarse winner and the expected size, not
  // just the former. The coarse pass only samples a handful of quantised
  // scales, so its answer is a poor centre to search from: on a 16:9 photo it
  // settled on 41px when the mark was 48px, and a window of coarse±4 could not
  // even reach the truth — alignment topped out at 45px and left an outline.
  const lo = Math.min(coarse.region.width, SPARKLE_GEOMETRY.sizePx) - 6;
  const hi = Math.max(coarse.region.width, SPARKLE_GEOMETRY.sizePx) + 6;

  for (let s = lo; s <= hi; s++) {
    if (s < 8) continue;
    const tpl = s === coarse.region.width ? coarse.template : scaleTemplate(base, s);
    for (let dy = -6; dy <= 6; dy++) {
      for (let dx = -6; dx <= 6; dx++) {
        const x = coarse.region.x + dx;
        const y = coarse.region.y + dy;
        if (x < 0 || y < 0 || x + s > width || y + s > height) continue;

        const fit = matchScore(luma, width, height, tpl, x, y);
        if (fit > bestFit) {
          bestFit = fit;
          // `score` stays the detection confidence from the blurred pass; this
          // step only improves *where* the template sits, not how sure we are.
          best = {
            region: { x, y, width: s, height: s },
            template: tpl,
            score: coarse.score,
          };
        }
      }
    }
  }
  return best;
}

/** Separable box blur of the luminance plane; radius 0 is plain luminance. */
function blurredLuma(img: ImageDataLike, radius: number): Float32Array {
  const { width: w, height: h, data } = img;
  const src = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    src[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  }
  if (radius < 1) return src;

  const cx = (x: number) => (x < 0 ? 0 : x >= w ? w - 1 : x);
  const cy = (y: number) => (y < 0 ? 0 : y >= h ? h - 1 : y);
  const n = 2 * radius + 1;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    let sum = 0;
    for (let x = -radius; x <= radius; x++) sum += src[y * w + cx(x)];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = sum / n;
      sum -= src[y * w + cx(x - radius)];
      sum += src[y * w + cx(x + radius + 1)];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += tmp[cy(y) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / n;
      sum -= tmp[cy(y - radius) * w + x];
      sum += tmp[cy(y + radius + 1) * w + x];
    }
  }
  return out;
}

/**
 * Low-pass radius applied before correlating. Chosen empirically against the
 * real fixtures: it maximises the gap between marked and unmarked images.
 * Larger radii keep lifting true matches, but lift smooth unmarked photos
 * faster, so the margin closes again.
 */
const LUMA_BLUR_RADIUS = 2;

/**
 * Correlation floor for calling it a match.
 *
 * Measured on the real fixtures at radius 2: marked images score 0.795 (a cat
 * on gravel — the noisiest background we have) to 0.971 (flat black), while
 * unmarked ones top out at 0.683. This sits in that gap.
 *
 * It cannot simply be lowered to catch more: the large "Gemini" wordmark, an
 * overlay we have no template for, scores 0.560, and a threshold under it would
 * stamp the sparkle onto the wrong mark. Refusing what we cannot model beats
 * half-erasing it.
 */
const MIN_CORRELATION = 0.74;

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
  luma: Float32Array,
  width: number,
  height: number,
  tpl: WatermarkTemplate,
  atX: number,
  atY: number,
): number {
  const s = tpl.width;

  // Local background: mean of a ring just outside the template.
  let bgSum = 0;
  let bgN = 0;
  const pad = Math.max(2, Math.round(s * 0.15));
  for (let y = atY - pad; y < atY + s + pad; y++) {
    if (y < 0 || y >= height) continue;
    for (let x = atX - pad; x < atX + s + pad; x++) {
      if (x < 0 || x >= width) continue;
      if (x >= atX && x < atX + s && y >= atY && y < atY + s) continue;
      bgSum += luma[y * width + x];
      bgN++;
    }
  }
  if (!bgN) return -1;
  const bg = bgSum / bgN;

  // Correlate excess-over-background against template alpha.
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, n = 0;
  for (let ty = 0; ty < s; ty++) {
    const y = atY + ty;
    if (y < 0 || y >= height) continue;
    for (let tx = 0; tx < s; tx++) {
      const x = atX + tx;
      if (x < 0 || x >= width) continue;
      const a = tpl.data[(ty * s + tx) * 4 + 3];
      const e = luma[y * width + x] - bg;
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
