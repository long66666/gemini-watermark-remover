import type { ImageDataLike, Rect } from './types.js';

/**
 * Diffusion inpainting: masked pixels are iteratively replaced by the
 * average of their 4-neighbors until the region settles. Simple, fast for
 * the small corner blobs a watermark leaves behind, and dependency-free.
 * Not a match for patch-based methods on textured areas — good enough as
 * the v0 fallback when no overlay template is available.
 *
 * @param mask 1 = pixel to fill. Same dimensions as the image.
 */
export function inpaint(
  img: ImageDataLike,
  mask: Uint8Array,
  iterations = 400,
): void {
  const { data, width, height } = img;

  // Work only inside the mask's bounding box (padded by 1) for speed.
  const box = maskBounds(mask, width, height);
  if (!box) return;
  const x0 = Math.max(0, box.x - 1);
  const y0 = Math.max(0, box.y - 1);
  const x1 = Math.min(width - 1, box.x + box.width);
  const y1 = Math.min(height - 1, box.y + box.height);

  // Seed masked pixels with the mean of known pixels on the box border of
  // the mask, so diffusion converges quickly instead of pulling from black.
  seed(img, mask, x0, y0, x1, y1);

  const f = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) f[i] = data[i];

  // Gauss-Seidel with over-relaxation: reads pick up values already updated
  // this sweep, and omega pushes each update past the plain average, cutting
  // the iterations needed on larger regions by an order of magnitude.
  const omega = 1.8;
  for (let it = 0; it < iterations; it++) {
    let changed = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        if (!mask[y * width + x]) continue;
        const i = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          let n = 0;
          if (x > 0) { sum += f[i - 4 + c]; n++; }
          if (x < width - 1) { sum += f[i + 4 + c]; n++; }
          if (y > 0) { sum += f[i - width * 4 + c]; n++; }
          if (y < height - 1) { sum += f[i + width * 4 + c]; n++; }
          const v = f[i + c] + omega * (sum / n - f[i + c]);
          if (Math.abs(v - f[i + c]) > 0.05) changed++;
          f[i + c] = v;
        }
      }
    }
    if (changed === 0) break;
  }

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (!mask[y * width + x]) continue;
      const i = (y * width + x) * 4;
      data[i] = Math.round(f[i]);
      data[i + 1] = Math.round(f[i + 1]);
      data[i + 2] = Math.round(f[i + 2]);
      data[i + 3] = 255;
    }
  }
}

/** Build a rectangular mask covering `rect`. */
export function rectMask(width: number, height: number, rect: Rect): Uint8Array {
  const mask = new Uint8Array(width * height);
  const x1 = Math.min(width, rect.x + rect.width);
  const y1 = Math.min(height, rect.y + rect.height);
  for (let y = Math.max(0, rect.y); y < y1; y++) {
    mask.fill(1, y * width + Math.max(0, rect.x), y * width + x1);
  }
  return mask;
}

function maskBounds(mask: Uint8Array, width: number, height: number): Rect | null {
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

function seed(
  img: ImageDataLike,
  mask: Uint8Array,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): void {
  const { data, width } = img;
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (mask[y * width + x]) continue;
      const i = (y * width + x) * 4;
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      n++;
    }
  }
  if (n === 0) return;
  r /= n; g /= n; b /= n;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (!mask[y * width + x]) continue;
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
    }
  }
}
