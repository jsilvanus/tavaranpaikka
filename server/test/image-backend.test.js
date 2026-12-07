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

afterEach(() => setImageBackend(null));

describe('fleet image backend', () => {
  it('submits one image job per call with stdin input and inline outputs', async () => {
    const fleet = fakeFleet((spec) => ({
      state: 'succeeded',
      error: null,
      outputs: [
        { name: 'manifest', uri: 'inline:', bytes: 10, data: { source: { format: 'png', width: 4000, height: 3000 }, outputs: { original: { width: 2400, height: 1800 } } } },
        { name: 'original', uri: 'inline:', bytes: 3, base64: b64('ORIG') },
        { name: 'display', uri: 'inline:', bytes: 3, base64: b64('DISP') },
      ],
    }));
    const backend = await createFleetImageBackend({ fleet, imageClass: 'image' });
    setImageBackend(backend);

    const out = await processImage(Buffer.from('input-bytes'));

    expect(out.originalBuffer.toString()).toBe('ORIG');
    expect(out.displayBuffer.toString()).toBe('DISP');
    expect(out.width).toBe(2400);
    expect(out.height).toBe(1800);
    expect(out.ext).toBe('webp');

    // processImage first inspects the source (no operations), then renders the outputs.
    const [, { spec, written, ended }] = fleet.calls;
    expect(spec.type).toBe('image');
    expect(spec.class).toBe('image');
    expect(spec.requires).toEqual(['type:image']);
    expect(spec.stdin).toBe(true);
    expect(spec.image.operations).toEqual([...OPERATIONS.originalAndDisplay]);
    expect(spec.image.stripMetadata).toBe(true);
    expect(spec.image.autoOrient).toBe(true);
    expect(Buffer.concat(written).toString()).toBe('input-bytes');
    expect(ended).toBe(true);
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
