import { badRequest } from './errors.js';
import { createLocalImageBackend } from './imageProcessing/local.js';

const ALLOWED_FORMATS = new Set(['jpeg', 'png', 'webp']);
const ALLOWED_LOGO_FORMATS = new Set(['jpeg', 'png', 'webp', 'svg']);
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

/** @type {any} */
let backend = null;

/**
 * Sets the image backend (see imageProcessing/index.js). Without a call the local sharp backend is used.
 * @param {any} next
 */
export function setImageBackend(next) {
  backend = next;
}

/** @returns {any} */
export function getImageBackend() {
  backend ??= createLocalImageBackend();
  return backend;
}

/**
 * Validate an uploaded image, strip EXIF, auto-rotate, and generate
 * an original-bounded (max 2400px) and display (max 1000px) WebP copy.
 * @param {Buffer} buffer
 * @returns {Promise<{
 *   originalBuffer: Buffer,
 *   displayBuffer: Buffer,
 *   width: number,
 *   height: number,
 *   contentType: string,
 *   ext: string
 * }>}
 */
export async function processImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw badRequest('Image file is required', 'INVALID_IMAGE');
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw badRequest('Image exceeds 15 MB limit', 'IMAGE_TOO_LARGE');
  }

  const images = getImageBackend();
  const source = await images.inspect(buffer, 'Invalid image data');

  if (!source.format || !ALLOWED_FORMATS.has(source.format)) {
    throw badRequest('Only JPEG, PNG, and WebP images are supported', 'UNSUPPORTED_IMAGE_FORMAT');
  }

  // EXIF/metadata is stripped and the image auto-oriented by the backend.
  const { originalBuffer, displayBuffer, width, height } = await images.originalAndDisplay(buffer);

  return {
    originalBuffer,
    displayBuffer,
    width,
    height,
    contentType: 'image/webp',
    ext: 'webp',
  };
}

/**
 * Validate and normalize an uploaded organization/storage logo into a 256x256 PNG.
 * Strips EXIF metadata and preserves aspect ratio with transparent padding.
 * @param {Buffer} buffer
 * @returns {Promise<{ buffer: Buffer, contentType: string, ext: string }>}
 */
export async function processLogoImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw badRequest('Logo file is required', 'INVALID_IMAGE');
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw badRequest('Logo exceeds 15 MB limit', 'IMAGE_TOO_LARGE');
  }

  const images = getImageBackend();
  const source = await images.inspect(buffer, 'Invalid logo image data');

  if (!source.format || !ALLOWED_LOGO_FORMATS.has(source.format)) {
    throw badRequest('Only PNG, JPEG, WebP, and SVG logos are supported', 'UNSUPPORTED_IMAGE_FORMAT');
  }

  const out = await images.logo(buffer);

  return {
    buffer: out,
    contentType: 'image/png',
    ext: 'png',
  };
}
