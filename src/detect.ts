import type { ImageDataLike, Rect } from './types.js';

/**
 * Heuristic v0 watermark locator.
 *
 * The visible Gemini / Nano Banana mark is a small, bright, low-saturation
 * sparkle composited near an image corner. We scan each corner window for a
 * compact cluster of "whitish overlay" pixels and return its padded
 * bounding box. Corners are tried bottom-right first (the common placement).
 *
 * This is intentionally conservative: returning null (let the caller decide)
 * beats hallucinating a region in the middle of someone's photo.
 *
 * TODO(v1): calibrate thresholds against a corpus of real Gemini outputs and
 * lock the placement ratios per model/version.
 */
export function detectWatermarkRegion(img: ImageDataLike): Rect | null {
  const { width, height } = img;
  const win = Math.max(64, Math.round(Math.min(width, height) * 0.25));
  const w = Math.min(win, width);
  const h = Math.min(win, height);

  const corners: Rect[] = [
    { x: width - w, y: height - h, width: w, height: h }, // bottom-right
    { x: 0, y: height - h, width: w, height: h },         // bottom-left
    { x: width - w, y: 0, width: w, height: h },          // top-right
    { x: 0, y: 0, width: w, height: h },                  // top-left
  ];

  for (const corner of corners) {
    const found = scanWindow(img, corner);
    if (found) return found;
  }
  return null;
}

function scanWindow(img: ImageDataLike, winRect: Rect): Rect | null {
  const { data, width } = img;
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  let count = 0;

  for (let y = winRect.y; y < winRect.y + winRect.height; y++) {
    for (let x = winRect.x; x < winRect.x + winRect.width; x++) {
      const i = (y * width + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const brightness = (r + g + b) / 3;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      // "Whitish overlay" pixel: bright and nearly colorless.
      if (brightness > 190 && sat < 42) {
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < 0) return null;
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const windowArea = winRect.width * winRect.height;
  const blobArea = bw * bh;

  // Reject: a couple of stray bright pixels, or a huge bright area that is
  // almost certainly image content (sky, white background), or a scatter too
  // sparse to be a mark. A star shape fills little of its own bounding box,
  // so the density floor stays low.
  if (count < 16) return null;
  if (blobArea > windowArea * 0.35) return null;
  if (count / blobArea < 0.12) return null;

  // Generous padding: the mark has a soft translucent halo past its bright
  // core, and inpainting diffuses inward from the region boundary — the
  // boundary ring must sit on clean pixels, not on the halo.
  const pad = 8;
  return {
    x: Math.max(0, minX - pad),
    y: Math.max(0, minY - pad),
    width: Math.min(img.width - Math.max(0, minX - pad), bw + pad * 2),
    height: Math.min(img.height - Math.max(0, minY - pad), bh + pad * 2),
  };
}
