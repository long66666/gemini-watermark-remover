import { reverseAlphaBlend } from './blend.js';
import { sparkleTemplate } from './template-sparkle.js';
import type { ImageDataLike, Rect, WatermarkTemplate } from './types.js';

export interface Match {
  /** Where the scaled template sits. */
  region: Rect;
  /** The template, scaled to this image. */
  template: WatermarkTemplate;
  /**
   * Edge energy left on the mark's own silhouette after removal, as a fraction
   * of what was there before. Near 0 means the outline was annihilated — the
   * overlay explained it. Lower is better.
   */
  residual: number;
}

/**
 * Gate 1: removal must destroy the mark's own outline. Anything above this and
 * the edges on the silhouette survived — or, past 1.0, removal *added* edges,
 * which is what happens when you subtract a star from something that never had
 * one.
 *
 * Real marks measure 0.00-0.73 (worst: a sparkle over gravel). The large
 * wordmark, which is a different overlay we cannot model, measures 1.33.
 */
const MAX_SILHOUETTE_SURVIVAL = 0.80;

/**
 * Gate 2: whatever is left on the silhouette afterwards must look like ordinary
 * image content — no more edge energy than the image has right next to it.
 *
 * This is the gate that catches content which merely *resembles* the mark. One
 * unmarked photo has a grey rock sitting exactly where the sparkle would be:
 * bright enough that its amplitude matches an overlay to within 5%, and it slips
 * through every test based on brightness or correlation. But it is not
 * star-shaped, so subtracting a star leaves its edges standing — 3.9x the
 * surrounding content, where a genuine removal leaves at most 2.4x.
 */
const MAX_SILHOUETTE_VS_CONTROL = 3.0;

/**
 * Scale search bounds. The mark is 48px in every real sample, so this only
 * allows for a modestly resized image — not for the search to go hunting for a
 * smaller sparkle wherever one happens to fit.
 */
const MIN_SIZE = 42;
const MAX_SIZE = 56;

/**
 * How far from the expected 96px inset to look.
 *
 * Google moved the mark in late June 2026 — the current one sits *further* from
 * the edge than the one before it. Our template came from a July sample, so a
 * window tight around 96px silently misses every image made before the change:
 * a mark at a 64px inset was not detected at all on any background, because it
 * fell outside the search entirely.
 *
 * Searching the whole plausible band costs milliseconds, and it is safe to do
 * because presence is decided by the two gates below, not by proximity to a
 * guess. A wider search finds more candidates; it does not lower the bar any of
 * them must clear.
 */
const MIN_INSET = 40;
const MAX_INSET = 116;

/**
 * The overlay's opacity is not identical across versions either — the current
 * mark is the more transparent one. Rather than carry a template per version,
 * scale the one we have and let the gates judge the fit. Reverse-blending with
 * the wrong opacity leaves a visible ghost, so a wrong guess here fails gate 1
 * on its own.
 */
const ALPHA_SCALES = [1.0, 1.25, 1.55, 1.9];

/** Half-width of the border kept around a patch so gradients are defined. */
const PATCH_MARGIN = 3;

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
 * Nor is total structure in the footprint enough. Over a flowerbed the petals
 * carry far more energy than the mark does, so removing it barely moves the
 * number — a real mark there scored 0.86 against 0.92 for an image with none.
 *
 * What finally separates them is the mark's *outline*. So: remove the overlay,
 * and measure the gradient energy left on the silhouette — the ring where the
 * template's alpha changes fastest, which is precisely where a composited edge
 * would be. Two things then have to hold, and they catch different impostors:
 *
 *   1. the outline has to vanish. A different overlay we cannot model (the large
 *      Gemini wordmark) fails here: subtracting a sparkle from a letter stroke
 *      manufactures edges rather than removing them.
 *
 *   2. what is left has to look like the rest of the photo, judged against
 *      control patches of the same image. This catches content that merely
 *      resembles the mark — one unmarked photo has a grey rock exactly where the
 *      sparkle would be, matching its brightness to within 5%, which defeats
 *      every test based on amplitude or correlation. But a rock is not
 *      star-shaped, so subtracting a star leaves its edges standing.
 */
export function matchWatermark(img: ImageDataLike): Match | null {
  // Look where the current mark lives first, and only go hunting if it is not
  // there.
  //
  // Searching the whole plausible band in one pass is worse than it sounds. On a
  // photo of jagged rock, widening the inset range let the search find a "better"
  // fit 54px away from the real mark — good enough to clear both gates, while
  // leaving the actual watermark untouched and carving into the rocks instead.
  // A wider net catches more of what you want and more of what you don't.
  //
  // So: the canonical placement wins whenever it fits, and the wide search only
  // runs for images the current geometry cannot explain — which is exactly the
  // older marks, and nothing else.
  return search(img, 88, 104) ?? search(img, MIN_INSET, MAX_INSET);
}

function search(img: ImageDataLike, minInset: number, maxInset: number): Match | null {
  const base = sparkleTemplate();
  const edge = Math.min(img.width, img.height);

  // Google composites the mark at a fixed *absolute* size and inset — 48px,
  // 96px from each edge — not scaled to the frame. Identical in a 1024x1024 and
  // a 1408x768 sample. (The square sample alone invites a proportional law:
  // 48/1024 and 96/1024 reduce to a tidy 3/64 and 3/32, which fits it exactly
  // and then predicts 36px on 16:9, where the mark is still 48px.) Scales
  // around it are still searched, so a resized image still matches.
  // Align on the placement whose removal destroys the largest *fraction* of the
  // edges on the silhouette — not the one that leaves the smallest absolute
  // energy behind.
  //
  // Minimising absolute energy sounds equivalent and is not: it hunts for flat
  // ground. On a photo of jagged rock it walked the template off the mark
  // entirely and settled on a 56px fit 30px away, over a smoother patch, where
  // removal manufactured edges rather than erasing any (survival 1.21). The
  // mark was untouched and the image was reported clean. Scoring the fraction
  // destroyed asks the right question — how well does the overlay explain what
  // is here — and is immune to how busy "here" happens to be.
  //
  // Size, inset and opacity are all searched. Google has shipped more than one
  // version of this mark, and the differences between them are exactly these
  // three numbers, so fitting them beats carrying a template per version.
  let bestX = 0;
  let bestY = 0;
  let bestSize = 0;
  let bestTpl: WatermarkTemplate | null = null;
  let bestAfter = Infinity;
  let survival = Infinity;

  for (let s = MIN_SIZE; s <= MAX_SIZE; s++) {
    if (s > edge / 2) break;
    const sized = scaleTemplate(base, s);

    for (const alpha of ALPHA_SCALES) {
      const tpl = alpha === 1 ? sized : withOpacity(sized, alpha);

      for (let ins = minInset; ins <= maxInset; ins++) {
        const x = img.width - ins - s;
        const y = img.height - ins - s;

        const before = silhouetteEdges(img, tpl, x, y, false);
        if (!Number.isFinite(before) || before < 1e-6) continue;
        const after = silhouetteEdges(img, tpl, x, y, true);
        if (!Number.isFinite(after)) continue;

        const fraction = after / before;
        if (fraction < survival) {
          survival = fraction;
          bestAfter = after;
          bestX = x;
          bestY = y;
          bestSize = s;
          bestTpl = tpl;
        }
      }
    }
  }

  if (!bestTpl || !Number.isFinite(survival)) return null;

  // Gate 1: the mark's own outline has to disappear. If the silhouette's edges
  // survive — or removal manufactures new ones — this is not our overlay.
  if (survival > MAX_SILHOUETTE_SURVIVAL) return null;

  // Gate 2: what remains has to look like the rest of the photo. Clutter alone
  // can satisfy gate 1 — subtracting a star from a busy background destroys
  // plenty of edges — so compare against control patches of the same image.
  const control = controlEdges(img, bestTpl, bestX, bestY);
  if (control > 1e-6 && bestAfter / control > MAX_SILHOUETTE_VS_CONTROL) return null;

  return {
    region: { x: bestX, y: bestY, width: bestSize, height: bestSize },
    template: bestTpl,
    residual: survival,
  };
}

/** Region-only view, for callers that just want the box. */
export function detectWatermarkRegion(img: ImageDataLike): Rect | null {
  return matchWatermark(img)?.region ?? null;
}

/**
 * Gradient energy along the template's silhouette — the ring of pixels where
 * its alpha is changing fastest, which is exactly where a composited overlay
 * leaves a visible edge.
 *
 * Weighting by |grad alpha| rather than by alpha itself is what makes this
 * work: the mark's *outline* is its signature, not its fill. A bright blob of
 * the right size and brightness (a rock, a highlight) can imitate the fill, but
 * its edges do not run along a four-point star.
 *
 * @param removeFirst reverse the alpha blend before measuring.
 */
function silhouetteEdges(
  img: ImageDataLike,
  tpl: WatermarkTemplate,
  atX: number,
  atY: number,
  removeFirst: boolean,
): number {
  const patch = grab(img, tpl.width, atX, atY);
  if (!patch) return Infinity;
  if (removeFirst) reverseAlphaBlend(patch, tpl, PATCH_MARGIN, PATCH_MARGIN);
  return edgeEnergy(patch, tpl);
}

/**
 * The same measurement over patches of the image beside the mark, giving the
 * ordinary edge energy of this particular photo. A starfield and a flowerbed are
 * wildly different baselines, and the test only means anything relative to the
 * image it is in.
 *
 * The controls sit close — one to two footprints away, not three to six. A photo
 * is not homogeneous: on a shot of jagged rock the far controls landed on
 * smoother ground and inflated the ratio to 2.67, all but failing a real mark.
 * Sampling the texture immediately around the mark took the same image to 1.21
 * and, because the impostor rock's surroundings are calmer than the rock itself,
 * pushed the false match up to 3.9. The margin more than doubled.
 */
function controlEdges(
  img: ImageDataLike,
  tpl: WatermarkTemplate,
  atX: number,
  atY: number,
): number {
  const s = tpl.width;
  const samples: number[] = [];
  const near = s + 8;
  const offsets: Array<[number, number]> = [
    [-near, 0],
    [0, -near],
    [-near, -near],
    [-2 * s, 0],
    [0, -2 * s],
    [-2 * s, -2 * s],
  ];
  for (const [ox, oy] of offsets) {
    const patch = grab(img, s, atX + ox, atY + oy);
    if (patch) samples.push(edgeEnergy(patch, tpl));
  }
  if (samples.length === 0) return 0;
  samples.sort((a, b) => a - b);
  return samples[samples.length >> 1]; // median: one busy control shouldn't skew it
}

/** Copy a margin-padded window around the template's footprint. */
function grab(
  img: ImageDataLike,
  size: number,
  atX: number,
  atY: number,
): ImageDataLike | null {
  const m = PATCH_MARGIN;
  const pw = size + m * 2;
  const x0 = atX - m;
  const y0 = atY - m;
  if (x0 < 0 || y0 < 0 || x0 + pw > img.width || y0 + pw > img.height) return null;

  const data = new Uint8ClampedArray(pw * pw * 4);
  for (let y = 0; y < pw; y++) {
    for (let x = 0; x < pw; x++) {
      const si = ((y0 + y) * img.width + (x0 + x)) * 4;
      const di = (y * pw + x) * 4;
      data[di] = img.data[si];
      data[di + 1] = img.data[si + 1];
      data[di + 2] = img.data[si + 2];
      data[di + 3] = 255;
    }
  }
  return { width: pw, height: pw, data };
}

/** Gradient energy weighted by |grad alpha|, over a padded patch. */
function edgeEnergy(patch: ImageDataLike, tpl: WatermarkTemplate): number {
  const s = tpl.width;
  const pw = patch.width;
  const m = PATCH_MARGIN;

  let energy = 0;
  let weight = 0;
  for (let ty = 1; ty < s - 1; ty++) {
    for (let tx = 1; tx < s - 1; tx++) {
      const a = (xx: number, yy: number) => tpl.data[(yy * s + xx) * 4 + 3];
      const ax = a(tx + 1, ty) - a(tx - 1, ty);
      const ay = a(tx, ty + 1) - a(tx, ty - 1);
      const w = Math.hypot(ax, ay);
      if (w < 8) continue; // not on the silhouette

      const i = ((ty + m) * pw + (tx + m)) * 4;
      let g = 0;
      for (let c = 0; c < 3; c++) {
        const gx = patch.data[i + 4 + c] - patch.data[i - 4 + c];
        const gy = patch.data[i + pw * 4 + c] - patch.data[i - pw * 4 + c];
        g += gx * gx + gy * gy;
      }
      energy += g * w;
      weight += w;
    }
  }
  return weight ? energy / weight : 0;
}

/**
 * The same overlay at a different opacity.
 *
 * The alpha is scaled, not the colour: compositing is `a * C + (1 - a) * bg`, so
 * a stronger mark is the same ink laid on more thickly.
 */
function withOpacity(tpl: WatermarkTemplate, scale: number): WatermarkTemplate {
  const data = new Uint8ClampedArray(tpl.data);
  for (let i = 3; i < data.length; i += 4) {
    data[i] = Math.min(255, Math.round(tpl.data[i] * scale));
  }
  return { width: tpl.width, height: tpl.height, data };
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
