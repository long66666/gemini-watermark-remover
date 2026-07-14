import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  matchWatermark,
  removeWatermark,
  reverseAlphaBlend,
  sparkleTemplate,
} from '../src/index.js';
import type { ImageDataLike, WatermarkTemplate } from '../src/types.js';

/**
 * The fixtures are real Gemini output: a flat-black and a flat-white image,
 * each carrying the sparkle. They are what the overlay template was solved
 * from, and they are the only honest test of the detector — v0 was tested
 * purely against a synthetic white sparkle, passed every assertion, and then
 * failed on the first real image it ever saw.
 */
async function fixture(name: string): Promise<ImageDataLike> {
  const path = fileURLToPath(new URL(`./fixtures-gemini-${name}.png`, import.meta.url));
  const { data, info } = await sharp(readFileSync(path))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    data: new Uint8ClampedArray(data),
  };
}

/** The mark's true footprint in the 1024x1024 fixtures. */
const MARK = { x: 880, y: 880, size: 48 };

/** Median background of a ring around the mark, per channel. */
function ringBackground(img: ImageDataLike): number[] {
  const { data, width } = img;
  const out: number[] = [];
  for (let c = 0; c < 3; c++) {
    const v: number[] = [];
    for (let y = MARK.y - 24; y < MARK.y + MARK.size + 24; y++) {
      for (let x = MARK.x - 24; x < MARK.x + MARK.size + 24; x++) {
        if (
          x >= MARK.x - 4 && x < MARK.x + MARK.size + 4 &&
          y >= MARK.y - 4 && y < MARK.y + MARK.size + 4
        ) continue;
        v.push(data[(y * width + x) * 4 + c]);
      }
    }
    v.sort((a, b) => a - b);
    out.push(v[v.length >> 1]);
  }
  return out;
}

/** Mean absolute deviation from the background across the mark's footprint. */
function markDeviation(img: ImageDataLike, bg: number[]): number {
  const { data, width } = img;
  let sum = 0;
  let n = 0;
  for (let y = MARK.y - 4; y < MARK.y + MARK.size + 4; y++) {
    for (let x = MARK.x - 4; x < MARK.x + MARK.size + 4; x++) {
      for (let c = 0; c < 3; c++) {
        sum += Math.abs(data[(y * width + x) * 4 + c] - bg[c]);
        n++;
      }
    }
  }
  return sum / n;
}

function gradient(width: number, height: number): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x / width) * 220;
      data[i + 1] = (y / height) * 200;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

let black: ImageDataLike;
let white: ImageDataLike;

beforeAll(async () => {
  black = await fixture('black');
  white = await fixture('white');
});

describe('sparkleTemplate', () => {
  it('is semi-transparent everywhere, so nothing is unrecoverable', () => {
    const tpl = sparkleTemplate();
    let peak = 0;
    for (let i = 3; i < tpl.data.length; i += 4) {
      if (tpl.data[i] > peak) peak = tpl.data[i];
    }
    // ~0.31 opacity. If Google ever ships an opaque mark this breaks loudly,
    // which is the point: reverse blending would no longer be sufficient.
    expect(peak).toBeLessThan(255 * 0.5);
    expect(peak).toBeGreaterThan(255 * 0.15);
  });
});

describe('placement', () => {
  /**
   * Guards the lesson that cost the most: the mark is a fixed 48px at a fixed
   * 96px inset, in absolute pixels. The square fixture alone fits a
   * proportional law just as well (48/1024 = 3/64), and that law predicts 36px
   * on this 16:9 frame — where the mark is still 48px, so it matched nothing.
   * A non-square fixture is the only thing that can tell the two apart.
   */
  it('finds the same 48px mark at the same 96px inset regardless of frame', async () => {
    const photo = await fixture('photo-16x9');
    expect(photo.width).not.toBe(photo.height);

    const m = matchWatermark(photo)!;
    expect(m).not.toBeNull();
    expect(m.region.width).toBe(48);
    expect(photo.width - (m.region.x + m.region.width)).toBe(96);
    expect(photo.height - (m.region.y + m.region.height)).toBe(96);
  });

  it('erases the mark from a busy photo, recovering what was under it', async () => {
    const photo = await fixture('photo-16x9');
    const result = removeWatermark(photo);
    expect(result.mode).toBe('template');

    // The sparkle is a smooth bright blob over a starfield: before removal the
    // region's mean brightness is lifted by the overlay, after it should sit
    // back down among its neighbours.
    const r = result.region!;
    const meanIn = (img: ImageDataLike, ox: number, oy: number) => {
      let s = 0;
      let n = 0;
      for (let y = oy; y < oy + r.height; y++) {
        for (let x = ox; x < ox + r.width; x++) {
          const i = (y * img.width + x) * 4;
          s += 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
          n++;
        }
      }
      return s / n;
    };
    // A neighbouring patch of the same starfield, left of the mark.
    const neighbour = meanIn(photo, r.x - r.width - 8, r.y);
    const before = meanIn(photo, r.x, r.y);
    const after = meanIn(result.image, r.x, r.y);

    expect(before - neighbour).toBeGreaterThan(8); // overlay clearly lifts it
    expect(Math.abs(after - neighbour)).toBeLessThan(Math.abs(before - neighbour));
  });
});

describe('matchWatermark on real Gemini output', () => {
  it('finds the sparkle on a dark background', () => {
    const m = matchWatermark(black);
    expect(m).not.toBeNull();
    // Removal annihilates the mark on a flat field: essentially nothing left.
    expect(m!.residual).toBeLessThan(0.1);
    // Within a few pixels of the true corner.
    expect(Math.abs(m!.region.x - MARK.x)).toBeLessThanOrEqual(6);
    expect(Math.abs(m!.region.y - MARK.y)).toBeLessThanOrEqual(6);
  });

  it('finds the sparkle on a light background, where it is barely visible', () => {
    const m = matchWatermark(white);
    expect(m).not.toBeNull();
    expect(m!.residual).toBeLessThan(0.1);
  });

  it('does not hallucinate a mark on a clean image', () => {
    expect(matchWatermark(gradient(1024, 1024))).toBeNull();
    expect(matchWatermark(gradient(1408, 768))).toBeNull();
  });

  it('says nothing rather than something on a real photo that carries no mark', async () => {
    expect(matchWatermark(await fixture('no-watermark'))).toBeNull();
  });

  /**
   * These two backgrounds fail in opposite directions, and between them they
   * rule out any single-filter approach.
   *
   * Gravel is fine, high-frequency texture: it buries the mark, and correlating
   * against raw brightness scored it 0.592 — under any threshold that also
   * rejects unmarked images. Blurring first fixes that.
   *
   * Wood grain and bokeh are the opposite: smooth and low-frequency. Blurring
   * suppresses nothing and softens the mark itself, so the same image scored
   * *lower* blurred (0.675) than sharp (0.707), and both landed under the
   * threshold that gravel needed.
   *
   * Nothing separated them until the question changed from "does this look like
   * the mark" to "does removing the mark explain these pixels".
   */
  /**
   * Three backgrounds that fail in three different directions. Between them they
   * rule out every simpler detector we tried, which is the point of keeping all
   * three.
   *
   * gravel   — fine, high-frequency texture buries the mark.
   * wood     — smooth and low-frequency: nothing to blur away, and blurring
   *            softens the mark itself, so it scores *worse* filtered.
   * flowers  — petals and leaves carry more structure at the mark's own scale
   *            than the mark does, so removing it barely dents the total energy.
   *
   * No single filter or threshold passes all three while still rejecting the
   * unmarked images. Only asking whether removal annihilates the mark's own
   * outline does.
   */
  it.each([
    ['noisy', 'gravel — fine texture buries the mark'],
    ['smooth', 'wood grain and bokeh — no texture to blur away'],
    ['cluttered', 'a flowerbed — clutter at the mark\'s own scale'],
    ['rocks', 'jagged rock — wildly uneven texture from patch to patch'],
  ])('finds the mark over a %s background (%s)', async (kind) => {
    const photo = await fixture(`photo-${kind}`);
    const m = matchWatermark(photo);

    expect(m).not.toBeNull();
    expect(m!.region.width).toBe(48);
    expect(photo.width - (m!.region.x + m!.region.width)).toBe(96);
    expect(photo.height - (m!.region.y + m!.region.height)).toBe(96);
  });

  /**
   * Google changed the mark in late June 2026: the current one is more
   * transparent and sits further from the edge than the one before it. Our
   * template came from a July image, so anything made before the change carries
   * a mark we have no template for — and a search pinned to the current geometry
   * missed it entirely, at every opacity, on every background.
   *
   * Rather than carry a template per version, opacity and inset are fitted. This
   * composites a plausible older mark — stronger, closer to the edge — onto a
   * cleaned real photo, and checks we land on it.
   *
   * The wide search is a *fallback*, deliberately: running it first found a
   * "better" fit 54px away from the real mark on the rock photo, cleaned the
   * wrong patch and left the watermark in place. The canonical geometry gets
   * first refusal; this only runs when nothing there fits.
   */
  it('finds an older mark: stronger, and closer to the edge', async () => {
    const photo = await fixture('photo-16x9');
    const cleaned = removeWatermark(photo);
    expect(cleaned.mode).toBe('template');

    const tpl = sparkleTemplate();
    const { width: W, height: H } = photo;
    const data = new Uint8ClampedArray(cleaned.image.data);

    const inset = 64;
    const strength = 1.5;
    const x = W - inset - tpl.width;
    const y = H - inset - tpl.height;
    for (let ty = 0; ty < tpl.height; ty++) {
      for (let tx = 0; tx < tpl.width; tx++) {
        const ti = (ty * tpl.width + tx) * 4;
        const a = Math.min(1, (tpl.data[ti + 3] / 255) * strength);
        if (a <= 0) continue;
        const ii = ((y + ty) * W + (x + tx)) * 4;
        for (let c = 0; c < 3; c++) {
          data[ii + c] = Math.round(a * tpl.data[ti + c] + (1 - a) * data[ii + c]);
        }
      }
    }

    const m = matchWatermark({ width: W, height: H, data });
    expect(m).not.toBeNull();
    expect(Math.abs(m!.region.x - x)).toBeLessThanOrEqual(3);
    expect(Math.abs(m!.region.y - y)).toBeLessThanOrEqual(3);
  });

  it('lands on the exact pixel, leaving no outline behind', async () => {
    const photo = await fixture('photo-smooth');
    const result = removeWatermark(photo);
    const r = result.region!;

    const edges = (img: ImageDataLike) => {
      let e = 0;
      for (let y = r.y + 1; y < r.y + r.height - 1; y++) {
        for (let x = r.x + 1; x < r.x + r.width - 1; x++) {
          const i = (y * img.width + x) * 4;
          for (let c = 0; c < 3; c++) {
            const gx = img.data[i + 4 + c] - img.data[i - 4 + c];
            const gy = img.data[i + img.width * 4 + c] - img.data[i - img.width * 4 + c];
            e += gx * gx + gy * gy;
          }
        }
      }
      return e / (r.width * r.height);
    };

    // The sparkle's own edges dominate before; almost nothing survives.
    expect(edges(result.image)).toBeLessThan(edges(photo) * 0.25);
  });
});

describe('removeWatermark on real Gemini output', () => {
  it('erases the sparkle from the dark fixture', () => {
    const bg = ringBackground(black);
    const before = markDeviation(black, bg);
    const result = removeWatermark(black);

    expect(result.mode).toBe('template');
    const after = markDeviation(result.image, bg);

    // The mark is plainly visible before and effectively gone after.
    expect(before).toBeGreaterThan(10);
    expect(after).toBeLessThan(2.5);
    expect(after).toBeLessThan(before * 0.15);
  });

  it('erases the sparkle from the light fixture', () => {
    const bg = ringBackground(white);
    const before = markDeviation(white, bg);
    const result = removeWatermark(white);

    expect(result.mode).toBe('template');
    expect(markDeviation(result.image, bg)).toBeLessThan(before);
  });

  it('leaves a clean image untouched and says so', () => {
    const clean = gradient(1024, 1024);
    const result = removeWatermark(clean);
    expect(result.mode).toBe('none');
    expect(result.region).toBeNull();
    expect(result.image.data).toEqual(clean.data);
  });

  it('does not mutate its input', () => {
    const copy = new Uint8ClampedArray(black.data);
    removeWatermark(black);
    expect(black.data).toEqual(copy);
  });
});

describe('reverseAlphaBlend', () => {
  it('inverts a known composite back to the original', () => {
    const original = gradient(200, 200);
    const marked: ImageDataLike = {
      width: 200,
      height: 200,
      data: new Uint8ClampedArray(original.data),
    };

    // Composite the real template at 30% of the frame.
    const tpl: WatermarkTemplate = sparkleTemplate();
    for (let ty = 0; ty < tpl.height; ty++) {
      for (let tx = 0; tx < tpl.width; tx++) {
        const ti = (ty * tpl.width + tx) * 4;
        const a = tpl.data[ti + 3] / 255;
        if (a === 0) continue;
        const ii = ((120 + ty) * 200 + (120 + tx)) * 4;
        for (let c = 0; c < 3; c++) {
          marked.data[ii + c] = Math.round(
            a * tpl.data[ti + c] + (1 - a) * marked.data[ii + c],
          );
        }
      }
    }

    const residual = reverseAlphaBlend(marked, tpl, 120, 120);
    expect(residual.every((v) => v === 0)).toBe(true); // nothing opaque

    let maxErr = 0;
    for (let i = 0; i < original.data.length; i++) {
      if (i % 4 === 3) continue;
      maxErr = Math.max(maxErr, Math.abs(marked.data[i] - original.data[i]));
    }
    // Two rounding steps: compositing in, inverting out.
    expect(maxErr).toBeLessThanOrEqual(4);
  });
});
