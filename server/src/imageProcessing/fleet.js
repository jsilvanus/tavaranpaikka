/**
 * Fleet image backend: resizing runs as an `image` job on an fffleet pool.
 *
 * Only the interactive upload path uses this, so it targets the always-on pool
 * (`class`, default `image`, plus the `type:image` capability). The fleet client
 * has no local fallback here: a fleet failure fails the request, and rolling back
 * is a change of WORK_BACKEND.
 *
 * Job shape (contract: fffleet-executors `image` type, `packages/fffleet-executors/src/image.js`):
 *   - input bytes arrive on stdin (`stdin: true`, `inputs: []`);
 *   - one inline output per operation, named after the operation. The executor adds an
 *     `analysis` output (`data.metadata`) when `image.analysis` asks for it; no output is declared for it.
 *   - the executor always auto-orients and drops metadata, so the job carries neither.
 * Errors: INPUT_INVALID (undecodable), INPUT_TOO_LARGE (too many pixels), INVALID_SPEC (a bug here).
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
   * Runs one image job and returns its outputs by name, plus the decoded bytes of each operation.
   * @param {Buffer} buffer
   * @param {ImageOperation[]} operations
   * @param {string} invalidMessage
   * @param {string[]} [analysis]  e.g. ['metadata'] for an inspect-only job
   */
  async function run(buffer, operations, invalidMessage, analysis = []) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw badRequest('Image file is required', 'INVALID_IMAGE');
    }
    if (buffer.length > SOURCE_MAX_BYTES) {
      throw badRequest('Image exceeds 15 MB limit', 'IMAGE_TOO_LARGE');
    }

    const image = { operations };
    if (analysis.length > 0) image.analysis = analysis;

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
      outputs: operations.map((op) => ({ name: op.name, uri: 'inline:', maxBytes: OUTPUT_MAX_BYTES })),
      image,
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
      const code = final.error?.code;
      if (code === 'INPUT_INVALID' || code === 'INVALID_INPUT' || code === 'IMAGE_DECODE_FAILED') {
        throw badRequest(invalidMessage, 'INVALID_IMAGE');
      }
      if (code === 'INPUT_TOO_LARGE') {
        throw badRequest('Image is too large to process', 'IMAGE_TOO_LARGE');
      }
      throw new AppError(503, 'IMAGE_BACKEND_FAILED', `Image job ${final.state}: ${code ?? 'unknown'}`);
    }

    const byName = new Map(final.outputs.map((o) => [o.name, o]));

    /** @type {Record<string, Buffer>} */
    const bytes = {};
    for (const op of operations) {
      const out = byName.get(op.name);
      if (!out?.base64) throw new AppError(503, 'IMAGE_BACKEND_FAILED', `Image job returned no ${op.name}`);
      bytes[op.name] = Buffer.from(out.base64, 'base64');
    }
    return { byName, bytes };
  }

  return {
    name: 'fleet',

    async inspect(buffer, invalidMessage) {
      const { byName } = await run(buffer, [], invalidMessage, ['metadata']);
      const metadata = /** @type {any} */ (byName.get('analysis')?.data)?.metadata;
      if (!metadata || typeof metadata !== 'object') {
        throw new AppError(503, 'IMAGE_BACKEND_FAILED', 'Image job returned no metadata');
      }
      return {
        format: metadata.format,
        width: metadata.width ?? 0,
        height: metadata.height ?? 0,
      };
    },

    async originalAndDisplay(buffer) {
      const { byName, bytes } = await run(buffer, OPERATIONS.originalAndDisplay, 'Invalid image data');
      const original = byName.get('original');
      return {
        originalBuffer: bytes.original,
        displayBuffer: bytes.display,
        width: original?.width ?? 0,
        height: original?.height ?? 0,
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
