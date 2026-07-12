import { reverseAlphaBlend } from './blend.js';
import { detectWatermarkRegion, matchWatermark } from './detect.js';
import { inpaint, rectMask } from './inpaint.js';
import type {
  ImageDataLike,
  RemoveOptions,
  RemoveResult,
  Rect,
} from './types.js';

export { reverseAlphaBlend } from './blend.js';
export { detectWatermarkRegion, matchWatermark } from './detect.js';
export { inpaint, rectMask } from './inpaint.js';
export { sparkleTemplate, SPARKLE_GEOMETRY } from './template-sparkle.js';
export type {
  ImageDataLike,
  Rect,
  RemovalMode,
  RemoveOptions,
  RemoveResult,
  WatermarkTemplate,
} from './types.js';
export type { Match } from './detect.js';

/**
 * Remove the visible watermark from an image. The input is not mutated.
 *
 * The default path matches Gemini's sparkle against its exact overlay template
 * and inverts the alpha blend, which recovers the original pixels rather than
 * approximating them — the mark peaks at ~31% opacity, so the information
 * under it was never destroyed. Inpainting is only a fallback, for a caller
 * who hands us a region we have no template for.
 *
 * Only the visible overlay is touched. SynthID and any other invisible
 * provenance signal are left exactly as they were, by design.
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

  // Caller-supplied template wins; otherwise let the matcher find ours.
  if (mode !== 'inpaint') {
    if (options.template && options.region) {
      const residual = reverseAlphaBlend(
        img,
        options.template,
        options.region.x,
        options.region.y,
      );
      if (residual.some((v) => v === 1)) inpaint(img, residual, iterations);
      return { image: img, region: options.region, mode: 'template' };
    }

    if (!options.region) {
      const match = matchWatermark(img);
      if (match) {
        const residual = reverseAlphaBlend(
          img,
          match.template,
          match.region.x,
          match.region.y,
        );
        // Nothing in the sparkle is opaque, so this should stay empty — but a
        // future mark might not be so kind.
        if (residual.some((v) => v === 1)) inpaint(img, residual, iterations);
        return { image: img, region: match.region, mode: 'template' };
      }
      if (mode === 'template') {
        throw new Error('no watermark matched, and mode "template" was requested');
      }
      return { image: img, region: null, mode: 'none' };
    }
  }

  if (mode === 'template') {
    throw new Error('mode "template" requires options.template and options.region');
  }

  // Explicit region with no template: reconstruct the area instead.
  const region: Rect | null = options.region ?? detectWatermarkRegion(img);
  if (!region) return { image: img, region: null, mode: 'none' };

  inpaint(img, rectMask(img.width, img.height, region), iterations);
  return { image: img, region, mode: 'inpaint' };
}
