import { describe, expect, it } from 'vitest';

import { removeWatermark, reverseAlphaBlend, detectWatermarkRegion, inpaint, rectMask } from '../src/index.js';
import type { ImageDataLike, WatermarkTemplate } from '../src/types.js';

/** Smooth diagonal gradient image — worst case is easy for diffusion. */
function makeGradient(width: number, height: number): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = Math.round((x / width) * 200) + 20;
      data[i + 1] = Math.round((y / height) * 180) + 30;
      data[i + 2] = 90;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

/** Procedural 8-point sparkle, white with soft alpha — Gemini-mark-ish. */
function makeSparkleTemplate(size: number): WatermarkTemplate {
  const data = new Uint8ClampedArray(size * size * 4);
  const c = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - c;
      const dy = y - c;
      const r = Math.hypot(dx, dy) / c;
      const ang = Math.atan2(dy, dx);
      // 4-point star lobes + radial falloff; solid enough core to resemble
      // the fairly opaque real-world mark
      const lobe = Math.pow(Math.abs(Math.cos(ang * 2)), 4);
      const alpha = Math.max(0, (1 - r) * (0.4 + 0.6 * lobe));
      const i = (y * size + x) * 4;
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = Math.round(alpha * 230);
    }
  }
  return { width: size, height: size, data };
}

/** Composite template onto image: observed = a*wm + (1-a)*orig. */
function composite(img: ImageDataLike, t: WatermarkTemplate, atX: number, atY: number): void {
  for (let ty = 0; ty < t.height; ty++) {
    for (let tx = 0; tx < t.width; tx++) {
      const ti = (ty * t.width + tx) * 4;
      const a = t.data[ti + 3] / 255;
      if (a === 0) continue;
      const ii = ((atY + ty) * img.width + (atX + tx)) * 4;
      for (let c = 0; c < 3; c++) {
        img.data[ii + c] = Math.round(a * t.data[ti + c] + (1 - a) * img.data[ii + c]);
      }
    }
  }
}

function maxDiff(a: ImageDataLike, b: ImageDataLike): number {
  let max = 0;
  for (let i = 0; i < a.data.length; i++) {
    if (i % 4 === 3) continue; // ignore alpha
    const d = Math.abs(a.data[i] - b.data[i]);
    if (d > max) max = d;
  }
  return max;
}

function meanDiffInRect(
  a: ImageDataLike,
  b: ImageDataLike,
  x0: number,
  y0: number,
  w: number,
  h: number,
): number {
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const i = (y * a.width + x) * 4;
      for (let c = 0; c < 3; c++) {
        sum += Math.abs(a.data[i + c] - b.data[i + c]);
        n++;
      }
    }
  }
  return sum / n;
}

describe('reverseAlphaBlend', () => {
  it('recovers the original almost exactly when the template is known', () => {
    const original = makeGradient(256, 256);
    const marked: ImageDataLike = {
      width: 256,
      height: 256,
      data: new Uint8ClampedArray(original.data),
    };
    const t = makeSparkleTemplate(48);
    composite(marked, t, 196, 196);

    reverseAlphaBlend(marked, t, 196, 196);

    // One rounding step in, one out — allow tiny error.
    expect(maxDiff(marked, original)).toBeLessThanOrEqual(3);
  });
});

describe('detectWatermarkRegion', () => {
  it('finds a bright sparkle in the bottom-right corner', () => {
    const img = makeGradient(400, 300);
    const t = makeSparkleTemplate(40);
    composite(img, t, 348, 248);

    const region = detectWatermarkRegion(img);
    expect(region).not.toBeNull();
    // Detected box must overlap where we stamped the mark.
    expect(region!.x + region!.width).toBeGreaterThan(348);
    expect(region!.y + region!.height).toBeGreaterThan(248);
    expect(region!.x).toBeLessThan(388);
    expect(region!.y).toBeLessThan(288);
  });

  it('returns null on a clean image', () => {
    const img = makeGradient(400, 300);
    expect(detectWatermarkRegion(img)).toBeNull();
  });
});

describe('inpaint', () => {
  it('fills a hole in a smooth gradient with low error', () => {
    const original = makeGradient(200, 200);
    const img: ImageDataLike = {
      width: 200,
      height: 200,
      data: new Uint8ClampedArray(original.data),
    };
    // Destroy a 24x24 block.
    const mask = rectMask(200, 200, { x: 150, y: 150, width: 24, height: 24 });
    for (let y = 150; y < 174; y++) {
      for (let x = 150; x < 174; x++) {
        const i = (y * 200 + x) * 4;
        img.data[i] = 255;
        img.data[i + 1] = 255;
        img.data[i + 2] = 255;
      }
    }

    inpaint(img, mask, 600);
    expect(meanDiffInRect(img, original, 150, 150, 24, 24)).toBeLessThan(8);
  });
});

describe('removeWatermark (end to end)', () => {
  it('auto-detects and cleans a marked image without a template', () => {
    const original = makeGradient(400, 300);
    const marked: ImageDataLike = {
      width: 400,
      height: 300,
      data: new Uint8ClampedArray(original.data),
    };
    const t = makeSparkleTemplate(40);
    composite(marked, t, 348, 248);

    const result = removeWatermark(marked);
    expect(result.mode).toBe('inpaint');
    expect(result.region).not.toBeNull();
    const r = result.region!;
    expect(meanDiffInRect(result.image, original, r.x, r.y, r.width, r.height)).toBeLessThan(10);
    // Input must not be mutated.
    expect(maxDiff(marked, original)).toBeGreaterThan(50);
  });

  it('uses exact reversal when a template is provided', () => {
    const original = makeGradient(256, 256);
    const marked: ImageDataLike = {
      width: 256,
      height: 256,
      data: new Uint8ClampedArray(original.data),
    };
    const t = makeSparkleTemplate(48);
    composite(marked, t, 196, 196);

    const result = removeWatermark(marked, {
      template: t,
      region: { x: 196, y: 196, width: 48, height: 48 },
    });
    expect(result.mode).toBe('template');
    expect(maxDiff(result.image, original)).toBeLessThanOrEqual(3);
  });

  it('reports mode "none" when nothing is found', () => {
    const img = makeGradient(300, 300);
    const result = removeWatermark(img);
    expect(result.mode).toBe('none');
    expect(result.region).toBeNull();
    expect(maxDiff(result.image, img)).toBe(0);
  });
});
