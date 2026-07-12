/** Minimal structural type compatible with the DOM's ImageData. */
export interface ImageDataLike {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row-major. */
  data: Uint8ClampedArray;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The watermark overlay as it is composited onto the image:
 * `observed = alpha * rgb + (1 - alpha) * original`.
 * RGBA buffer; the alpha channel is the overlay opacity, RGB is the
 * (straight, non-premultiplied) overlay color.
 */
export interface WatermarkTemplate {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export type RemovalMode = 'auto' | 'template' | 'inpaint';

export interface RemoveOptions {
  mode?: RemovalMode;
  /** Exact overlay template. Enables pixel-perfect reverse alpha blending. */
  template?: WatermarkTemplate;
  /** Where to apply removal. Omit to auto-detect. */
  region?: Rect;
  /** Iterations for the diffusion inpainter. Default 400. */
  inpaintIterations?: number;
}

export interface RemoveResult {
  image: ImageDataLike;
  /** Region that was cleaned, or null if nothing was detected. */
  region: Rect | null;
  /** Mode actually used. */
  mode: 'template' | 'inpaint' | 'none';
}
