import type { ImageDataLike, Rect } from './types.js';

/**
 * Exemplar-based inpainting (Criminisi et al.): fill the masked region by
 * copying patches from elsewhere in the image, always working inward from the
 * boundary and prioritising pixels where a strong edge runs into the hole, so
 * structures (a shoreline, a horizon) get continued rather than smeared.
 *
 * Diffusion — averaging neighbours — is fine for a hole a few pixels across
 * but turns a large region into a blur. The real Gemini mark covers >25% of
 * the frame's width, so patch copying is the only thing that survives it.
 *
 * @param mask 1 = pixel to fill. Same dimensions as the image.
 */
export function inpaint(
  img: ImageDataLike,
  mask: Uint8Array,
  _iterations = 400,
): void {
  const { width, height } = img;
  const box = maskBounds(mask, width, height);
  if (!box) return;

  // Patch radius scales with the hole: bigger holes need bigger evidence.
  const radius = Math.max(4, Math.min(12, Math.round(Math.min(box.width, box.height) / 20)));

  // Confidence: 1 where the image is known, 0 inside the hole. Patches built
  // mostly from original pixels are trusted more than patches built from
  // earlier fills, which keeps error from compounding as we work inward.
  const conf = new Float32Array(width * height);
  for (let i = 0; i < conf.length; i++) conf[i] = mask[i] ? 0 : 1;

  // Source pixels are everything known at the start — the hole never becomes
  // a source for itself.
  const source = new Uint8Array(width * height);
  for (let i = 0; i < source.length; i++) source[i] = mask[i] ? 0 : 1;

  const fill = new Uint8Array(mask); // remaining to fill; mutated as we go
  let remaining = 0;
  for (let i = 0; i < fill.length; i++) if (fill[i]) remaining++;

  // Search near the hole, not across the whole frame. A lake's water is next
  // to the lake; the mountains on the far side are a worse match no matter
  // how good their SSD looks.
  const searchBox = expand(box, width, height, Math.round(Math.max(box.width, box.height) * 0.6));

  while (remaining > 0) {
    const front = boundary(fill, width, height);
    if (front.length === 0) break;

    // Pick the boundary pixel with the highest priority.
    let bestIdx = -1;
    let bestPri = -1;
    for (const p of front) {
      const pri = priority(img, fill, conf, source, p, width, height, radius);
      if (pri > bestPri) {
        bestPri = pri;
        bestIdx = p;
      }
    }
    if (bestIdx < 0) break;

    const tx = bestIdx % width;
    const ty = (bestIdx / width) | 0;

    const best = findBestPatch(img, fill, source, tx, ty, radius, width, height, searchBox);
    if (!best) {
      // Nothing usable found: fall back to the local mean so we always make
      // progress instead of spinning.
      fallbackFill(img, fill, tx, ty, radius, width, height);
      remaining = countFill(fill);
      continue;
    }

    // Copy the source patch into the hole, and inherit its confidence.
    const cPatch = confidenceOf(conf, fill, tx, ty, radius, width, height);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const x = tx + dx, y = ty + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const di = y * width + x;
        if (!fill[di]) continue;

        const sx = best.x + dx, sy = best.y + dy;
        if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
        const si = sy * width + sx;
        if (!source[si]) continue;

        const d4 = di * 4, s4 = si * 4;
        img.data[d4] = img.data[s4];
        img.data[d4 + 1] = img.data[s4 + 1];
        img.data[d4 + 2] = img.data[s4 + 2];
        img.data[d4 + 3] = 255;

        fill[di] = 0;
        conf[di] = cPatch;
        source[di] = 1; // filled pixels may now serve as evidence
        remaining--;
      }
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

function countFill(fill: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < fill.length; i++) if (fill[i]) n++;
  return n;
}

/** Pixels still to fill that touch a filled/known pixel. */
function boundary(fill: Uint8Array, width: number, height: number): number[] {
  const out: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!fill[i]) continue;
      if (
        (x > 0 && !fill[i - 1]) ||
        (x < width - 1 && !fill[i + 1]) ||
        (y > 0 && !fill[i - width]) ||
        (y < height - 1 && !fill[i + width])
      ) {
        out.push(i);
      }
    }
  }
  return out;
}

/**
 * Criminisi priority = confidence x data term. The data term is large where
 * an image gradient runs perpendicular to the hole boundary, i.e. where a
 * structure is about to be cut off — fill those first so lines carry through.
 */
function priority(
  img: ImageDataLike,
  fill: Uint8Array,
  conf: Float32Array,
  source: Uint8Array,
  idx: number,
  width: number,
  height: number,
  radius: number,
): number {
  const x = idx % width;
  const y = (idx / width) | 0;

  const c = confidenceOf(conf, fill, x, y, radius, width, height);

  // Isophote (image gradient rotated 90 deg) from known neighbours.
  let gx = 0, gy = 0;
  if (x > 0 && x < width - 1 && source[idx - 1] && source[idx + 1]) {
    gx = lum(img, idx + 1) - lum(img, idx - 1);
  }
  if (y > 0 && y < height - 1 && source[idx - width] && source[idx + width]) {
    gy = lum(img, idx + width) - lum(img, idx - width);
  }
  // Boundary normal.
  let nx = 0, ny = 0;
  if (x > 0 && x < width - 1) nx = (fill[idx + 1] ? 1 : 0) - (fill[idx - 1] ? 1 : 0);
  if (y > 0 && y < height - 1) ny = (fill[idx + width] ? 1 : 0) - (fill[idx - width] ? 1 : 0);
  const nlen = Math.hypot(nx, ny) || 1;

  // isophote . normal  (isophote = (-gy, gx))
  const data = Math.abs((-gy * nx + gx * ny) / nlen) / 255;

  return c * (data + 0.001);
}

function confidenceOf(
  conf: Float32Array,
  fill: Uint8Array,
  x: number,
  y: number,
  radius: number,
  width: number,
  height: number,
): number {
  let sum = 0;
  let n = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const px = x + dx, py = y + dy;
      if (px < 0 || py < 0 || px >= width || py >= height) continue;
      const i = py * width + px;
      sum += fill[i] ? 0 : conf[i];
      n++;
    }
  }
  return n ? sum / n : 0;
}

function lum(img: ImageDataLike, i: number): number {
  const j = i * 4;
  return 0.299 * img.data[j] + 0.587 * img.data[j + 1] + 0.114 * img.data[j + 2];
}

/**
 * Find the source patch whose known pixels best match the target patch's
 * known pixels (sum of squared differences).
 */
function findBestPatch(
  img: ImageDataLike,
  fill: Uint8Array,
  source: Uint8Array,
  tx: number,
  ty: number,
  radius: number,
  width: number,
  height: number,
  searchBox: Rect,
): { x: number; y: number } | null {
  let best: { x: number; y: number } | null = null;
  let bestErr = Infinity;

  // Sub-sample the search on big images: exhaustive search is O(n^2) and this
  // runs in the user's tab.
  const step = Math.max(1, Math.round(Math.min(width, height) / 320));

  const sx0 = Math.max(radius, searchBox.x);
  const sy0 = Math.max(radius, searchBox.y);
  const sx1 = Math.min(width - radius - 1, searchBox.x + searchBox.width);
  const sy1 = Math.min(height - radius - 1, searchBox.y + searchBox.height);

  for (let cy = sy0; cy <= sy1; cy += step) {
    for (let cx = sx0; cx <= sx1; cx += step) {
      // The candidate patch must be entirely known.
      if (!patchIsSource(source, cx, cy, radius, width, height)) continue;

      // Compare the whole patch — no early exit. Bailing out partway through
      // leaves `n` short, and err/n on a truncated patch flatters exactly the
      // candidates that were diverging fastest.
      let err = 0;
      let n = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const px = tx + dx, py = ty + dy;
          if (px < 0 || py < 0 || px >= width || py >= height) continue;
          const ti = py * width + px;
          if (fill[ti]) continue; // unknown in target: nothing to compare

          const qi = (cy + dy) * width + (cx + dx);
          const t4 = ti * 4, q4 = qi * 4;
          const dr = img.data[t4] - img.data[q4];
          const dg = img.data[t4 + 1] - img.data[q4 + 1];
          const db = img.data[t4 + 2] - img.data[q4 + 2];
          err += dr * dr + dg * dg + db * db;
          n++;
        }
      }
      // Too little overlap is not evidence — a patch matched on a handful of
      // pixels will win on noise alone.
      const minOverlap = (2 * radius + 1) * (2 * radius + 1) * 0.35;
      if (n < minOverlap) continue;

      // Prefer nearby patches when the match is otherwise comparable: the
      // texture right next to the hole is the texture that belongs in it.
      const dist = Math.hypot(cx - tx, cy - ty) / Math.max(width, height);
      const mean = err / n + dist * 120;
      if (mean < bestErr) {
        bestErr = mean;
        best = { x: cx, y: cy };
      }
    }
  }
  return best;
}

function patchIsSource(
  source: Uint8Array,
  cx: number,
  cy: number,
  radius: number,
  width: number,
  height: number,
): boolean {
  for (let dy = -radius; dy <= radius; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= height) return false;
    for (let dx = -radius; dx <= radius; dx++) {
      const x = cx + dx;
      if (x < 0 || x >= width) return false;
      if (!source[y * width + x]) return false;
    }
  }
  return true;
}

function fallbackFill(
  img: ImageDataLike,
  fill: Uint8Array,
  tx: number,
  ty: number,
  radius: number,
  width: number,
  height: number,
): void {
  let r = 0, g = 0, b = 0, n = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const x = tx + dx, y = ty + dy;
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      const i = y * width + x;
      if (fill[i]) continue;
      const j = i * 4;
      r += img.data[j]; g += img.data[j + 1]; b += img.data[j + 2];
      n++;
    }
  }
  const i = ty * width + tx;
  const j = i * 4;
  if (n) {
    img.data[j] = r / n;
    img.data[j + 1] = g / n;
    img.data[j + 2] = b / n;
  }
  img.data[j + 3] = 255;
  fill[i] = 0;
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

function expand(r: Rect, width: number, height: number, by: number): Rect {
  const x = Math.max(0, r.x - by);
  const y = Math.max(0, r.y - by);
  return {
    x,
    y,
    width: Math.min(width - x, r.width + by * 2),
    height: Math.min(height - y, r.height + by * 2),
  };
}
