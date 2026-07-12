import type { ImageDataLike, WatermarkTemplate } from './types.js';

/**
 * Undo a standard alpha-blend overlay in place:
 *   observed = a * overlayColor + (1 - a) * original
 *   original = (observed - a * overlayColor) / (1 - a)
 *
 * Pixels where the overlay is (near-)opaque carry almost no information
 * about the original and cannot be inverted; those are returned as a mask
 * so the caller can inpaint them instead.
 *
 * @returns mask of unrecoverable pixels (1 = needs inpainting), same
 *          dimensions as the full image.
 */
export function reverseAlphaBlend(
  img: ImageDataLike,
  template: WatermarkTemplate,
  atX: number,
  atY: number,
  opaqueCutoff = 0.95,
): Uint8Array {
  const mask = new Uint8Array(img.width * img.height);
  const { data: t, width: tw, height: th } = template;
  const { data: d, width: iw, height: ih } = img;

  for (let ty = 0; ty < th; ty++) {
    const y = atY + ty;
    if (y < 0 || y >= ih) continue;
    for (let tx = 0; tx < tw; tx++) {
      const x = atX + tx;
      if (x < 0 || x >= iw) continue;

      const ti = (ty * tw + tx) * 4;
      const a = t[ti + 3] / 255;
      if (a === 0) continue;

      const ii = (y * iw + x) * 4;
      if (a >= opaqueCutoff) {
        mask[y * iw + x] = 1;
        continue;
      }
      const inv = 1 / (1 - a);
      d[ii] = clamp((d[ii] - a * t[ti]) * inv);
      d[ii + 1] = clamp((d[ii + 1] - a * t[ti + 1]) * inv);
      d[ii + 2] = clamp((d[ii + 2] - a * t[ti + 2]) * inv);
    }
  }
  return mask;
}

function clamp(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}
