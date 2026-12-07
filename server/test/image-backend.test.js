import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createImageBackend } from '../src/imageProcessing/index.js';
import { createFleetImageBackend, OPERATIONS } from '../src/imageProcessing/fleet.js';
import { createLocalImageBackend } from '../src/imageProcessing/local.js';
import { processImage, processLogoImage, setImageBackend } from '../src/images.js';

/** A fake fffleet client: records submitted specs and answers with the given snapshot. */
function fakeFleet(answer) {
  const calls = [];
  return {
    calls,
    async submit(spec) {
      calls.push({ spec, written: [], ended: false });
      const entry = calls.at(-1);
      const handle = {
        write: async (data) => entry.written.push(Buffer.from(data)),
        endStdin: async () => {
          entry.ended = true;
        },
        done: Promise.resolve(typeof answer === 'function' ? answer(spec) : answer),
      };
      return handle;
    },
  };
}

const b64 = (buf) => Buffer.from(buf).toString('base64');

/** Answers a job the way the fffleet image executor does: one output per operation, analysis when asked. */
function executorAnswer({ metadata, original, display }) {
  return (spec) => {
    if (spec.image.analysis?.includes('metadata')) {
      return {
        state: 'succeeded',
        error: null,
        outputs: [{ name: 'analysis', uri: 'inline:', bytes: 40, contentType: 'application/json', data: { metadata } }],
      };
    }
    return {
      state: 'succeeded',
      error: null,
      outputs: [
        { name: 'original', uri: 'inline:', bytes: 4, width: original.width, height: original.height, format: 'webp', size: 4, base64: b64(original.bytes) },
        { name: 'display', uri: 'inline:', bytes: 4, width: 1000, height: 750, format: 'webp', size: 4, base64: b64(display) },
      ],
    };
  };
}

afterEach(() => setImageBackend(null));

describe('fleet image backend', () => {
  it('submits an inspect job and an originalAndDisplay job with stdin input and the executor result shape', async () => {
    const fleet = fakeFleet(
      executorAnswer({
        metadata: { width: 4000, height: 3000, format: 'png', hasAlpha: false, pages: 1 },
        original: { bytes: 'ORIG', width: 2400, height: 1800 },
        display: 'DISP',
      }),
    );
    const backend = await createFleetImageBackend({ fleet, imageClass: 'image' });
    setImageBackend(backend);

    const out = await processImage(Buffer.from('input-bytes'));

    expect(out.originalBuffer.toString()).toBe('ORIG');
    expect(out.displayBuffer.toString()).toBe('DISP');
    expect(out.width).toBe(2400);
    expect(out.height).toBe(1800);
    expect(out.ext).toBe('webp');

    // processImage first inspects the source (analysis only), then renders the outputs.
    const [inspect, { spec, written, ended }] = fleet.calls;
    expect(inspect.spec.image).toEqual({ operations: [], analysis: ['metadata'] });
    expect(inspect.spec.outputs).toEqual([]);

    expect(spec.type).toBe('image');
    expect(spec.class).toBe('image');
    expect(spec.requires).toEqual(['type:image']);
    expect(spec.stdin).toBe(true);
    expect(spec.inputs).toEqual([]);
    expect(spec.image).toEqual({ operations: [...OPERATIONS.originalAndDisplay] });
    expect(spec.outputs).toEqual([
      { name: 'original', uri: 'inline:', maxBytes: 8 * 1024 * 1024 },
      { name: 'display', uri: 'inline:', maxBytes: 8 * 1024 * 1024 },
    ]);
    expect(Buffer.concat(written).toString()).toBe('input-bytes');
    expect(ended).toBe(true);
  });

  it('keeps the transparent background on the logo operation', async () => {
    const specs = [];
    const fleet = {
      async submit(spec) {
        specs.push(spec);
        const answer = spec.image.analysis
          ? { state: 'succeeded', error: null, outputs: [{ name: 'analysis', uri: 'inline:', bytes: 40, contentType: 'application/json', data: { metadata: { width: 500, height: 100, format: 'jpeg', hasAlpha: false, pages: 1 } } }] }
          : { state: 'succeeded', error: null, outputs: [{ name: 'logo', uri: 'inline:', bytes: 4, width: 256, height: 256, format: 'png', size: 4, base64: b64('LOGO') }] };
        return {
          write: async () => {},
          endStdin: async () => {},
          done: Promise.resolve(answer),
        };
      },
    };
    setImageBackend(await createFleetImageBackend({ fleet }));
    const logo = await processLogoImage(Buffer.from('logo-bytes'));
    expect(logo.buffer.toString()).toBe('LOGO');
    const logoSpec = specs[1];
    expect(logoSpec.image.operations[0].resize.background).toEqual({ r: 255, g: 255, b: 255, alpha: 0 });
    expect(logoSpec.outputs).toEqual([{ name: 'logo', uri: 'inline:', maxBytes: 8 * 1024 * 1024 }]);
  });

  it('fails with 503 when the executor returns no analysis metadata', async () => {
    const fleet = fakeFleet({ state: 'succeeded', error: null, outputs: [] });
    setImageBackend(await createFleetImageBackend({ fleet }));
    await expect(processImage(Buffer.from('abc'))).rejects.toMatchObject({
      statusCode: 503,
      code: 'IMAGE_BACKEND_FAILED',
    });
  });

  it('maps an undecodable input to 400 INVALID_IMAGE', async () => {
    const fleet = fakeFleet({ state: 'failed', error: { code: 'INPUT_INVALID', message: 'x' }, outputs: [] });
    setImageBackend(await createFleetImageBackend({ fleet }));
    await expect(processLogoImage(Buffer.from('nope'))).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_IMAGE',
    });
  });

  it('maps an input over the executor pixel limit to 400 IMAGE_TOO_LARGE', async () => {
    const fleet = fakeFleet({ state: 'failed', error: { code: 'INPUT_TOO_LARGE', message: 'x' }, outputs: [] });
    setImageBackend(await createFleetImageBackend({ fleet }));
    await expect(processImage(Buffer.from('huge'))).rejects.toMatchObject({
      statusCode: 400,
      code: 'IMAGE_TOO_LARGE',
    });
  });

  it('maps an invalid-image failure to 400 INVALID_IMAGE', async () => {
    const fleet = fakeFleet({ state: 'failed', error: { code: 'INVALID_INPUT', message: 'x' }, outputs: [] });
    setImageBackend(await createFleetImageBackend({ fleet }));
    await expect(processLogoImage(Buffer.from('nope'))).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_IMAGE',
    });
  });

  it('maps other job failures to 503 IMAGE_BACKEND_FAILED', async () => {
    const fleet = fakeFleet({ state: 'failed', error: { code: 'TIMEOUT', message: 'slow' }, outputs: [] });
    setImageBackend(await createFleetImageBackend({ fleet }));
    await expect(processImage(Buffer.from('abc'))).rejects.toMatchObject({
      statusCode: 503,
      code: 'IMAGE_BACKEND_FAILED',
    });
  });

  it('maps submit errors to 503 IMAGE_BACKEND_UNAVAILABLE', async () => {
    const fleet = { submit: async () => { throw new Error('ECONNREFUSED'); } };
    setImageBackend(await createFleetImageBackend({ fleet }));
    await expect(processImage(Buffer.from('abc'))).rejects.toMatchObject({
      statusCode: 503,
      code: 'IMAGE_BACKEND_UNAVAILABLE',
    });
  });

  it('rejects empty and oversized input before submitting a job', async () => {
    const fleet = fakeFleet({ state: 'succeeded', outputs: [] });
    const backend = await createFleetImageBackend({ fleet });
    setImageBackend(backend);
    await expect(processImage(Buffer.alloc(0))).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
    await expect(processImage(Buffer.alloc(15 * 1024 * 1024 + 1))).rejects.toMatchObject({ code: 'IMAGE_TOO_LARGE' });
    expect(fleet.calls).toHaveLength(0);
  });

  it('refuses to start without FLEET_URL when no client is injected', async () => {
    await expect(createImageBackend({ workBackend: 'fleet', fleetUrl: '', fleetImageClass: 'image' })).rejects.toThrow(
      'FLEET_URL',
    );
  });
});

describe('local image backend', () => {
  it('produces a WebP original bounded to 2400px and a display copy bounded to 1000px', async () => {
    const png = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#336699' } })
      .png()
      .toBuffer();
    setImageBackend(createLocalImageBackend());

    const out = await processImage(png);

    expect(out.contentType).toBe('image/webp');
    expect(out.width).toBe(2400);
    expect(out.height).toBe(1600);
    const display = await sharp(out.displayBuffer).metadata();
    expect(display.format).toBe('webp');
    expect(display.width).toBe(1000);
  });

  it('produces a 256x256 PNG logo', async () => {
    const jpg = await sharp({ create: { width: 500, height: 100, channels: 3, background: '#ffffff' } })
      .jpeg()
      .toBuffer();
    setImageBackend(createLocalImageBackend());
    const out = await processLogoImage(jpg);
    const meta = await sharp(out.buffer).metadata();
    expect(out.contentType).toBe('image/png');
    expect(meta.width).toBe(256);
    expect(meta.height).toBe(256);
  });

  it('rejects invalid data with the endpoint-specific message', async () => {
    setImageBackend(createLocalImageBackend());
    await expect(processLogoImage(Buffer.from('not an image'))).rejects.toMatchObject({
      code: 'INVALID_IMAGE',
      message: 'Invalid logo image data',
    });
  });
});

describe('WORK_BACKEND config', () => {
  it('defaults to local and reads fleet settings from env', () => {
    const local = loadConfig({});
    expect(local.workBackend).toBe('local');
    expect(local.fleetImageClass).toBe('image');
    const fleet = loadConfig({ WORK_BACKEND: 'fleet', FLEET_URL: 'https://fleet.example', FLEET_IMAGE_CLASS: 'img' });
    expect(fleet.workBackend).toBe('fleet');
    expect(fleet.fleetUrl).toBe('https://fleet.example');
    expect(fleet.fleetImageClass).toBe('img');
  });

  it('rejects an unknown backend', () => {
    expect(() => loadConfig({ WORK_BACKEND: 'cloud' })).toThrow();
  });
});
