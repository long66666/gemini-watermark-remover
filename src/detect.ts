import { reverseAlphaBlend } from './blend.js';
import { SPARKLE_GEOMETRY, sparkleTemplate } from './template-sparkle.js';
import type { ImageDataLike, Rect, WatermarkTemplate } from './types.js';

export interface Match {
  /** Where the scaled template sits. */
  region: Rect;
  /** The template, scaled to this image. */
  template: WatermarkTemplate;
  /**
   * Band-passed structure left in the mark's footprint after removal, as a
   * fraction of what was there before. 0 is a perfect explanation of the
   * pixels; >= 1 means removal made things worse. Lower is better.
   */
  residual: number;
}

/**
 * Low end of the band-pass. Suppresses sensor grain, gravel, foliage — texture
 * finer than the mark.
 */
const BAND_LOW = 2;

/**
 * High end of the band-pass. Suppresses everything coarser than the mark: sky
 * gradients, bokeh, vignettes. Without this, a smooth gradient correlates with
 * the template's own low-frequency bulk and scores like a watermark.
 */
const BAND_HIGH = 14;

/**
 * Accept a match when removal destroys at least this much of the band-passed
 * structure it was aimed at.
 *
 * Measured across every real image we have: genuine marks land at 0.00-0.59
 * (flat backgrounds near zero, a sparkle over gravel worst at 0.59), while
 * images with no sparkle sit at 0.85-2.00. This threshold falls in the gap.
 */
const MAX_RESIDUAL = 0.70;

/**
 * Scale search bounds. The mark is 48px in every real sample we have, so this
 * only allows for a modestly resized image — not for the residual to go hunting
 * for a smaller sparkle somewhere it fits better.
 */
const MIN_SIZE = 42;
const MAX_SIZE = 56;

/**
 * Locate Gemini's sparkle by asking whether its known overlay actually explains
 * the pixels.
 *
 * Two earlier approaches failed, and both failures are worth keeping in mind:
 *
 * Matching on colour does not work — a photograph is full of the same hues the
 * mark uses, and a brand-hue detector locked confidently onto a teal lake.
 *
 * Correlating the template's shape against brightness does not separate cleanly
 * either. A mark over gravel correlates weakly because the grain drowns it; a
 * smooth unmarked photo correlates *strongly* because the template's own
 * low-frequency bulk matches any gradient. The two overlap, and no threshold
 * sits between them.
 *
 * So instead of scoring how much the region looks like the mark, we remove the
 * mark and score whether it was there: reverse the alpha blend, and measure how
 * much band-passed structure disappears from the footprint. A real overlay is
 * annihilated (the structure was the mark). A wrong guess subtracts a star from
 * something that never had one, which *adds* structure. The gap between those
 * two outcomes is wide, and it is wide for a reason rather than by tuning.
 *
 * (An early version of this idea scored raw gradient energy and quietly failed:
 * over-removing with an oversized template also flattens gradients, so it
 * rewarded the wrong scale. Band-passing at the mark's own scale is what makes
 * the measurement honest.)
 */
export function matchWatermark(img: ImageDataLike): Match | null {
  const base = sparkleTemplate();
  const edge = Math.min(img.width, img.height);

  // Google composites the mark at a fixed *absolute* size and inset — 48px,
  // 96px from each edge — not scaled to the frame. Identical in a 1024x1024 and
  // a 1408x768 sample. (The square sample alone invites a proportional law:
  // 48/1024 and 96/1024 reduce to a tidy 3/64 and 3/32, which fits it exactly
  // and then predicts 36px on 16:9, where the mark is still 48px.) Scales
  // around the prediction are still searched, so a resized image still matches.
  const expected = SPARKLE_GEOMETRY.sizePx;
  const inset = SPARKLE_GEOMETRY.insetPx;

  // Sweep for the placement whose removal explains the most. Scales stay close
  // to the known 48px: the residual is biased toward small templates — fewer
  // pixels to explain away — and given a free hand it shrinks the sparkle down
  // onto some unrelated highlight. It did exactly that on the large-wordmark
  // image, "matching" a 33px sparkle inside a letter stroke.
  const state: { best: Match | null } = { best: null };

  for (let s = MIN_SIZE; s <= MAX_SIZE; s += 2) {
    if (s > edge / 2) break;
    const tpl = scaleTemplate(base, s);
    const scaledInset = Math.round(inset * (s / expected));
    const px = img.width - scaledInset - s;
    const py = img.height - scaledInset - s;
    for (let dy = -10; dy <= 10; dy += 2) {
      for (let dx = -10; dx <= 10; dx += 2) {
        const x = px + dx;
        const y = py + dy;
        if (x < 0 || y < 0 || x + s > img.width || y + s > img.height) continue;
        const residual = removalResidual(img, tpl, x, y);
        if (!state.best || residual < state.best.residual) {
          state.best = { region: { x, y, width: s, height: s }, template: tpl, residual };
        }
      }
    }
  }

  const found = state.best;

  // Nothing here that the overlay explains. Report nothing rather than scrub a
  // clean photo: a false negative costs the user a manual selection, a false
  // positive costs them their image.
  if (!found || found.residual > MAX_RESIDUAL) return null;

  // Now pin down *where* it sits. The residual answered "is it there", but its
  // small-template bias makes it a poor ruler, and a template even one pixel
  // off leaves a ghost outline of the sparkle exactly where it used to be.
  return alignToCleanest(img, base, found);
}

/**
 * Re-fit a confirmed match by minimising the gradient energy left behind.
 *
 * A correct removal makes the sparkle's silhouette vanish and the gradients
 * with it. A misfit either leaves the original edges standing or carves new
 * ones, so this is sharply peaked: on the wood-sign sample the true fit scores
 * 186 while a 2px-smaller template one pixel over scores 1067 — the difference
 * between clean and a visible outline.
 *
 * This objective is useless for *detection* — over-removing with an oversized
 * template also flattens gradients, so it cannot tell a mark from no mark. It
 * only works here, on a confirmed match, inside a narrow band of scales.
 */
function alignToCleanest(
  img: ImageDataLike,
  base: WatermarkTemplate,
  found: Match,
): Match {
  let best = found;
  let bestEdges = Infinity;

  for (let s = MIN_SIZE; s <= MAX_SIZE; s++) {
    const tpl = s === found.region.width ? found.template : scaleTemplate(base, s);
    for (let dy = -6; dy <= 6; dy++) {
      for (let dx = -6; dx <= 6; dx++) {
        const x = found.region.x + dx;
        const y = found.region.y + dy;
        if (x < 0 || y < 0 || x + s > img.width || y + s > img.height) continue;

        const edges = residualEdges(img, tpl, x, y);
        if (edges < bestEdges) {
          bestEdges = edges;
          // The residual stays as measured: this pass moves the template, it
          // does not re-judge whether the mark is there.
          best = {
            region: { x, y, width: s, height: s },
            template: tpl,
            residual: found.residual,
          };
        }
      }
    }
  }
  return best;
}

/** Mean gradient energy inside the footprint once the template is removed. */
function residualEdges(
  img: ImageDataLike,
  tpl: WatermarkTemplate,
  atX: number,
  atY: number,
): number {
  const s = tpl.width;
  const margin = 2;
  const pw = s + margin * 2;

  const x0 = atX - margin;
  const y0 = atY - margin;
  if (x0 < 0 || y0 < 0 || x0 + pw > img.width || y0 + pw > img.height) return Infinity;

  const patch: ImageDataLike = {
    width: pw,
    height: pw,
    data: new Uint8ClampedArray(pw * pw * 4),
  };
  for (let y = 0; y < pw; y++) {
    for (let x = 0; x < pw; x++) {
      const si = ((y0 + y) * img.width + (x0 + x)) * 4;
      const di = (y * pw + x) * 4;
      patch.data[di] = img.data[si];
      patch.data[di + 1] = img.data[si + 1];
      patch.data[di + 2] = img.data[si + 2];
      patch.data[di + 3] = 255;
    }
  }
  reverseAlphaBlend(patch, tpl, margin, margin);

  let energy = 0;
  let n = 0;
  for (let ty = 1; ty < s - 1; ty++) {
    for (let tx = 1; tx < s - 1; tx++) {
      const i = ((ty + margin) * pw + (tx + margin)) * 4;
      let g = 0;
      for (let c = 0; c < 3; c++) {
        const gx = patch.data[i + 4 + c] - patch.data[i - 4 + c];
        const gy = patch.data[i + pw * 4 + c] - patch.data[i - pw * 4 + c];
        g += gx * gx + gy * gy;
      }
      energy += g;
      n++;
    }
  }
  return n ? energy / n : Infinity;
}

/** Region-only view, for callers that just want the box. */
export function detectWatermarkRegion(img: ImageDataLike): Rect | null {
  return matchWatermark(img)?.region ?? null;
}

/**
 * Remove the template at (atX, atY) and return how much of the band-passed
 * structure under it survived, as a fraction of what was there.
 *
 * The energy is weighted by the template's alpha, so it asks about the mark's
 * own silhouette rather than whatever else shares the neighbourhood.
 */
function removalResidual(
  img: ImageDataLike,
  tpl: WatermarkTemplate,
  atX: number,
  atY: number,
): number {
  const s = tpl.width;
  // Margin so the band-pass has real pixels to work with at the mark's edges.
  const margin = BAND_HIGH + 4;
  const pw = s + margin * 2;

  const x0 = atX - margin;
  const y0 = atY - margin;
  if (x0 < 0 || y0 < 0 || x0 + pw > img.width || y0 + pw > img.height) {
    return Infinity; // too close to the edge to judge
  }

  const patch: ImageDataLike = {
    width: pw,
    height: pw,
    data: new Uint8ClampedArray(pw * pw * 4),
  };
  for (let y = 0; y < pw; y++) {
    for (let x = 0; x < pw; x++) {
      const si = ((y0 + y) * img.width + (x0 + x)) * 4;
      const di = (y * pw + x) * 4;
      patch.data[di] = img.data[si];
      patch.data[di + 1] = img.data[si + 1];
      patch.data[di + 2] = img.data[si + 2];
      patch.data[di + 3] = 255;
    }
  }

  const before = bandEnergy(patch, tpl, margin);
  if (before < 1e-3) return Infinity; // nothing there to explain

  reverseAlphaBlend(patch, tpl, margin, margin);
  const after = bandEnergy(patch, tpl, margin);

  return after / before;
}

/** Alpha-weighted band-passed energy inside the template's footprint. */
function bandEnergy(
  patch: ImageDataLike,
  tpl: WatermarkTemplate,
  offset: number,
): number {
  const { width: pw, height: ph, data } = patch;
  const luma = new Float32Array(pw * ph);
  for (let i = 0; i < pw * ph; i++) {
    luma[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  }
  const lo = boxBlur(luma, pw, ph, BAND_LOW);
  const hi = boxBlur(luma, pw, ph, BAND_HIGH);

  const s = tpl.width;
  let energy = 0;
  let weight = 0;
  for (let ty = 0; ty < s; ty++) {
    for (let tx = 0; tx < s; tx++) {
      const a = tpl.data[(ty * s + tx) * 4 + 3];
      if (!a) continue;
      const i = (ty + offset) * pw + (tx + offset);
      const band = lo[i] - hi[i];
      energy += band * band * a;
      weight += a;
    }
  }
  return weight ? energy / weight : 0;
}

/** Separable box blur; radius 0 returns a copy. */
function boxBlur(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  if (radius < 1) return Float32Array.from(src);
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
