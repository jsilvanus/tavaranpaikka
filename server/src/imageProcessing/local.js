/**
 * Local image backend: sharp runs in this process.
 *
 * sharp is an optional dependency and is loaded lazily, so an image built with
 * LOCAL_PROCESSING=false (lean) can still start and run with WORK_BACKEND=fleet.
 */

import { badRequest } from '../errors.js';

/** @type {Promise<any> | null} */
let sharpPromise = null;

/**
 * Loads sharp, or throws a clear error when it is not installed.
 * @returns {Promise<any>}
 */
export function loadSharp() {
  sharpPromise ??= import('sharp').then(
    (m) => m.default ?? m,
    (cause) => {
      sharpPromise = null;
      const err = new Error(
        'WORK_BACKEND=local needs the sharp package, which is not installed. ' +
          'Install it, or set WORK_BACKEND=fleet on an image built with LOCAL_PROCESSING=false.',
      );
      /** @type {any} */ (err).cause = cause;
      throw err;
    },
  );
  return sharpPromise;
}

/**
 * @returns {{
 *   name: string,
 *   inspect: (buffer: Buffer, invalidMessage: string) => Promise<{ format: string | undefined, width: number, height: number }>,
 *   originalAndDisplay: (buffer: Buffer) => Promise<{ originalBuffer: Buffer, displayBuffer: Buffer, width: number, height: number }>,
 *   logo: (buffer: Buffer) => Promise<Buffer>,
 * }}
 */
export function createLocalImageBackend() {
  return {
    name: 'local',

    async inspect(buffer, invalidMessage) {
      const sharp = await loadSharp();
      let metadata;
      try {
        metadata = await sharp(buffer).metadata();
      } catch {
        throw badRequest(invalidMessage, 'INVALID_IMAGE');
      }
      return { format: metadata.format, width: metadata.width ?? 0, height: metadata.height ?? 0 };
    },

    async originalAndDisplay(buffer) {
      const sharp = await loadSharp();
      // sharp strips EXIF/metadata by default; .rotate() auto-orients before stripping.
      const { data: originalBuffer, info } = await sharp(buffer)
        .rotate()
        .resize(2400, 2400, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 85 })
        .toBuffer({ resolveWithObject: true });

      const displayBuffer = await sharp(buffer)
        .rotate()
        .resize(1000, 1000, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer();

      return { originalBuffer, displayBuffer, width: info.width, height: info.height };
    },

    async logo(buffer) {
      const sharp = await loadSharp();
      return sharp(buffer)
        .rotate()
        .resize(256, 256, {
          fit: 'contain',
          background: { r: 255, g: 255, b: 255, alpha: 0 },
        })
        .png()
        .toBuffer();
    },
  };
}
