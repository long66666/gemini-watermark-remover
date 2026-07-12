import { reverseAlphaBlend } from './blend.js';
import { detectWatermarkRegion } from './detect.js';
import { inpaint, rectMask } from './inpaint.js';
import type {
  ImageDataLike,
  RemoveOptions,
  RemoveResult,
  Rect,
  WatermarkTemplate,
} from './types.js';

export { reverseAlphaBlend } from './blend.js';
export { detectWatermarkRegion } from './detect.js';
export { inpaint, rectMask } from './inpaint.js';
export type {
  ImageDataLike,
  Rect,
  RemovalMode,
  RemoveOptions,
  RemoveResult,
  WatermarkTemplate,
} from './types.js';

/**
 * Remove the visible watermark from an image.
 *
 * - With a `template`: pixel-exact reverse alpha blending (near-opaque
 *   template pixels fall back to inpainting).
 * - Without: the region (given or auto-detected) is diffusion-inpainted.
 *
 * The input is not mutated. Only the visible overlay is touched — this does
 * nothing to SynthID or any other invisible provenance signal, by design.
 */
export function removeWatermark(
  input: ImageDataLike,
  options: RemoveOptions = {},
): RemoveResult {
  const img: ImageDataLike = {
    width: input.width,
    height: input.height,
    data: new Uint8ClampedArray(input.data),
  };
  const mode = options.mode ?? 'auto';
  const iterations = options.inpaintIterations ?? 400;

  const detected = !options.region;
  let region: Rect | null = options.region ?? detectWatermarkRegion(img);
  if (!region) {
    return { image: img, region: null, mode: 'none' };
  }
  // Detection locks onto the mark's bright core, but the overlay fades out
  // well past it. Grow auto-detected regions so the inpaint boundary rests on
  // genuinely clean pixels; explicit caller regions are honored as-is.
  if (detected) {
    region = growRect(region, img.width, img.height, 0.25, 6);
  }

  if (options.template && mode !== 'inpaint') {
    const placed = placeTemplate(options.template, region);
    const residual = reverseAlphaBlend(img, placed.template, placed.x, placed.y);
    if (residual.some((v) => v === 1)) {
      inpaint(img, residual, iterations);
    }
    return { image: img, region, mode: 'template' };
  }

  if (mode === 'template') {
    throw new Error('mode "template" requires options.template');
  }

  inpaint(img, rectMask(img.width, img.height, region), iterations);
  return { image: img, region, mode: 'inpaint' };
}

function growRect(r: Rect, imgW: number, imgH: number, factor: number, min: number): Rect {
  const dx = Math.max(min, Math.round(r.width * factor));
  const dy = Math.max(min, Math.round(r.height * factor));
  const x = Math.max(0, r.x - dx);
  const y = Math.max(0, r.y - dy);
  return {
    x,
    y,
    width: Math.min(imgW - x, r.width + dx * 2),
    height: Math.min(imgH - y, r.height + dy * 2),
  };
}

/**
 * The template is authored at a reference size; Gemini scales the mark with
 * image dimensions. v0 keeps it simple: the template is used as-is, anchored
 * to the region's top-left. Scaling to match `region` exactly lands in v1
 * together with calibrated placement ratios.
 */
function placeTemplate(
  template: WatermarkTemplate,
  region: Rect,
): { template: WatermarkTemplate; x: number; y: number } {
  return { template, x: region.x, y: region.y };
}
