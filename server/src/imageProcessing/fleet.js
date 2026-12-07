/**
 * Fleet image backend: resizing runs as an `image` job on an fffleet pool.
 *
 * Only the interactive upload path uses this, so it targets the always-on pool
 * (`class`, default `image`, plus the `type:image` capability). The fleet client
 * has no local fallback here: a fleet failure fails the request, and rolling back
 * is a change of WORK_BACKEND.
 *
 * Job shape (contract: fffleet-executors `image` type, see plans/fffleet/plan.md 9):
 *   - input bytes arrive on stdin;
 *   - one inline output per operation, named after the operation, plus a `manifest`
 *     inline JSON output with the source format and each output's width and height.
 */
import { AppError, badRequest } from '../errors.js';

const SOURCE_MAX_BYTES = 15 * 1024 * 1024;
const OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * @typedef {{ name: string, resize: { width: number, height: number, fit: string, withoutEnlargement?: boolean, background?: object }, format: 'webp' | 'png', quality?: number }} ImageOperation
 */

/** Operations for the two upload outputs and the logo, as the fleet job sees them. */
/** @type {Record<string, ImageOperation[]>} */
export const OPERATIONS = {
  originalAndDisplay: [
    {
      name: 'original',
      resize: { width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true },
      format: 'webp',
      quality: 85,
    },
    {
      name: 'display',
      resize: { width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true },
      format: 'webp',
      quality: 82,
    },
  ],
  logo: [
    {
      name: 'logo',
      resize: { width: 256, height: 256, fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 0 } },
      format: 'png',
    },
  ],
};

/**
 * @param {{ fleet?: any, url?: string, token?: string, clientId?: string, clientSecret?: string, imageClass?: string }} opts
 *   `fleet` injects a client (tests); otherwise one is created from the options with the `fffleet` package.
 */
export async function createFleetImageBackend(opts) {
  const imageClass = opts.imageClass || 'image';
  const fleet = opts.fleet ?? (await createClient(opts));

  /**
   * Runs one image job and returns its decoded outputs.
   * @param {Buffer} buffer
   * @param {ImageOperation[]} operations
   * @param {string} invalidMessage
   */
  async function run(buffer, operations, invalidMessage) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw badRequest('Image file is required', 'INVALID_IMAGE');
    }
    if (buffer.length > SOURCE_MAX_BYTES) {
      throw badRequest('Image exceeds 15 MB limit', 'IMAGE_TOO_LARGE');
    }

    const spec = {
      kind: 'batch',
      type: 'image',
      class: imageClass,
      requires: ['type:image'],
      owner: 'tavaranpaikka',
      labels: { app: 'tavaranpaikka' },
      timeoutMs: 60_000,
      stdin: true,
      inputs: [],
      outputs: [
        { name: 'manifest', uri: 'inline:', maxBytes: 64 * 1024 },
        ...operations.map((op) => ({ name: op.name, uri: 'inline:', maxBytes: OUTPUT_MAX_BYTES })),
      ],
      image: {
        autoOrient: true,
        stripMetadata: true,
        limitInputPixels: 80_000_000,
        operations,
      },
    };

    let handle;
    try {
      handle = await fleet.submit(spec);
      await handle.write(buffer);
      await handle.endStdin();
    } catch (cause) {
      throw unavailable(cause);
    }

    const final = await handle.done;
    if (final.state !== 'succeeded') {
      if (final.error?.code === 'INVALID_INPUT' || final.error?.code === 'IMAGE_DECODE_FAILED') {
        throw badRequest(invalidMessage, 'INVALID_IMAGE');
      }
      throw new AppError(503, 'IMAGE_BACKEND_FAILED', `Image job ${final.state}: ${final.error?.code ?? 'unknown'}`);
    }

    const byName = new Map(final.outputs.map((o) => [o.name, o]));
    const manifestOut = byName.get('manifest');
    const manifest = /** @type {any} */ (manifestOut?.data);
    if (!manifest || typeof manifest !== 'object') {
      throw new AppError(503, 'IMAGE_BACKEND_FAILED', 'Image job returned no manifest');
    }

    /** @type {Record<string, Buffer>} */
    const bytes = {};
    for (const op of operations) {
      const out = byName.get(op.name);
      if (!out?.base64) throw new AppError(503, 'IMAGE_BACKEND_FAILED', `Image job returned no ${op.name}`);
      bytes[op.name] = Buffer.from(out.base64, 'base64');
    }
    return { manifest, bytes };
  }

  return {
    name: 'fleet',

    async inspect(buffer, invalidMessage) {
      const { manifest } = await run(buffer, [], invalidMessage);
      return {
        format: manifest.source?.format,
        width: manifest.source?.width ?? 0,
        height: manifest.source?.height ?? 0,
      };
    },

    async originalAndDisplay(buffer) {
      const { manifest, bytes } = await run(buffer, OPERATIONS.originalAndDisplay, 'Invalid image data');
      return {
        originalBuffer: bytes.original,
        displayBuffer: bytes.display,
        width: manifest.outputs?.original?.width ?? 0,
        height: manifest.outputs?.original?.height ?? 0,
      };
    },

    async logo(buffer) {
      const { bytes } = await run(buffer, OPERATIONS.logo, 'Invalid logo image data');
      return bytes.logo;
    },
  };
}

/** @param {unknown} cause */
function unavailable(cause) {
  const err = new AppError(503, 'IMAGE_BACKEND_UNAVAILABLE', 'Image processing service is unavailable');
  /** @type {any} */ (err).cause = cause;
  return err;
}

/** @param {{ url?: string, token?: string, clientId?: string, clientSecret?: string }} opts */
async function createClient(opts) {
  if (!opts.url) throw new Error('WORK_BACKEND=fleet needs FLEET_URL');
  const { createFleet } = await import('fffleet');
  return createFleet({
    url: opts.url,
    token: opts.token,
    clientId: opts.clientId,
    clientSecret: opts.clientSecret,
    fallback: 'none',
  });
}
