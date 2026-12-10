/** Server-side photo pipeline (SCRUM-66). */
import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { sharpEngine, vipsAvailable, vipsEngine, type ImageEngine } from '../src/orders/image-engine.js';
import { PhotoError, processPhoto as process_, sniffImageType } from '../src/orders/photos.js';
import * as img from './helpers/images.js';

describe('sniffImageType: by content, never by name', () => {
  it('recognises JPEG, PNG and WebP', async () => {
    expect(sniffImageType(await img.jpeg())).toBe('jpeg');
    expect(sniffImageType(await img.png())).toBe('png');
    expect(sniffImageType(await img.webp())).toBe('webp');
  });
  it('rejects SVG, HTML and executables', () => {
    for (const b of [img.svgPretendingToBeJpeg(), img.htmlPretendingToBeJpeg(), img.exePretendingToBeJpeg(), Buffer.alloc(0)]) {
      expect(sniffImageType(b)).toBeNull();
    }
  });
});

// Every engine that can run here gets the same tests. CI's container test installs the libvips
// tools and sets REQUIRE_VIPS=1, so the engine the image uses is always covered.
const engines: { name: string; get: () => Promise<ImageEngine> }[] = [];
const haveVips = await vipsAvailable();
if (haveVips) engines.push({ name: 'vips', get: async () => vipsEngine() });
else if (process.env.REQUIRE_VIPS === '1') throw new Error('REQUIRE_VIPS=1 but the libvips tools are not installed');
let sharpOk = true;
try {
  await sharpEngine();
} catch {
  sharpOk = false;
}
if (sharpOk) engines.push({ name: 'sharp', get: sharpEngine });

it('has at least one image engine to test', () => expect(engines.length).toBeGreaterThan(0));

describe.each(engines)('processPhoto ($name engine)', ({ get }) => {
  let engine: ImageEngine;
  const processPhoto = async (bytes: Uint8Array, label: string) => process_(bytes, label, (engine ??= await get()));

  it('turns a sideways camera photo upright (EXIF orientation applied before it is dropped)', async () => {
    const input = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#4565A6' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const out = await processPhoto(input, 'front');
    expect([out.width, out.height]).toEqual([1920, 2560]);
    expect((await sharp(out.data).metadata()).orientation).toBeUndefined();
  });

  // SCRUM-76: an iPhone camera writes 5712×4284 pixels plus an orientation tag; the white block sits at the
  // raw image's top-left, which is the top-right of the photo as held (orientation 6: rotate 90° clockwise).
  const cameraJpeg = async (orientation: number) => {
    const [w, h] = [5712, 4284];
    const px = Buffer.alloc(w * h * 3);
    for (let i = 0; i < px.length; i += 3) px.set([0x45, 0x65, 0xa6], i);
    for (let y = 0; y < 800; y++) px.fill(0xff, y * w * 3, (y * w + 800) * 3);
    return sharp(px, { raw: { width: w, height: h, channels: 3 } }).withMetadata({ orientation }).jpeg().toBuffer();
  };
  const meanAt = async (data: Buffer, left: number, top: number) => {
    // stats() ignores extract(), so crop to a buffer first.
    const crop = await sharp(data).extract({ left, top, width: 100, height: 100 }).png().toBuffer();
    const { channels } = await sharp(crop).stats();
    return channels.slice(0, 3).reduce((a, c) => a + c.mean, 0) / 3;
  };

  it('stores a portrait iPhone camera original upright at 1920×2560 (SCRUM-76 AC1)', async () => {
    const out = await processPhoto(await cameraJpeg(6), 'front');
    expect([out.width, out.height]).toEqual([1920, 2560]);
    // The marker moved from the raw top-left to the top-right; the top-left is plain paddle blue.
    expect(await meanAt(out.data, 1920 - 150, 20)).toBeGreaterThan(230);
    expect(await meanAt(out.data, 20, 20)).toBeLessThan(150);
    expect((await sharp(out.data).metadata()).orientation).toBeUndefined();
  });

  it('stores a landscape iPhone camera original upright at 2560×1920 (SCRUM-76 AC2)', async () => {
    const out = await processPhoto(await cameraJpeg(1), 'back');
    expect([out.width, out.height]).toEqual([2560, 1920]);
    expect(await meanAt(out.data, 20, 20)).toBeGreaterThan(230);
    expect(await meanAt(out.data, 2560 - 150, 20)).toBeLessThan(150);
  });

  it('an already-shrunk upright photo is left the size it is (nothing the browser sent is enlarged)', async () => {
    const upright = await sharp({ create: { width: 1920, height: 2560, channels: 3, background: '#4565A6' } }).jpeg().toBuffer();
    const out = await processPhoto(upright, 'front');
    expect([out.width, out.height]).toEqual([1920, 2560]);
  });

  it('turns transparent areas white, not black', async () => {
    const input = await sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const stats = await sharp((await processPhoto(input, 'front')).data).stats();
    for (const c of stats.channels.slice(0, 3)) expect(c.mean).toBeGreaterThan(250);
  });

  it('drops every bit of metadata, GPS included', async () => {
    const input = await img.jpegWithGps();
    expect((await sharp(input).metadata()).exif).toBeDefined(); // the fixture really has EXIF
    const out = await processPhoto(input, 'front');
    const meta = await sharp(out.data).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.iptc).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(out.data.includes(Buffer.from('Paddle Phone'))).toBe(false);
  });

  it('turns PNG and WebP into JPEG', async () => {
    for (const input of [await img.png(), await img.webp()]) {
      const out = await processPhoto(input, 'back');
      expect((await sharp(out.data).metadata()).format).toBe('jpeg');
    }
  });

  it('shrinks an 8000 px photo to 2560 px on the long edge', async () => {
    const out = await processPhoto(await img.jpeg(8000, 6000), 'front');
    expect([out.width, out.height]).toEqual([2560, 1920]);
  });

  it('never enlarges a small photo', async () => {
    const out = await processPhoto(await img.jpeg(400, 300), 'front');
    expect([out.width, out.height]).toEqual([400, 300]);
  });

  it('refuses SVG, HTML and executables named like photos, with a field message', async () => {
    for (const b of [img.svgPretendingToBeJpeg(), img.htmlPretendingToBeJpeg(), img.exePretendingToBeJpeg()]) {
      await expect(processPhoto(b, 'front')).rejects.toThrow(new PhotoError('The front photo must be a JPEG, PNG or WebP image.'));
    }
  });

  it('refuses a decompression bomb quickly, without decoding it', async () => {
    const started = Date.now();
    await expect(processPhoto(img.pngBomb(), 'back')).rejects.toBeInstanceOf(PhotoError);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('refuses a corrupt photo with a field message, not a crash', async () => {
    const truncated = (await img.jpeg()).subarray(0, 200);
    await expect(processPhoto(truncated, 'front')).rejects.toThrow(/couldn't read the front photo/);
  });

  it('refuses a photo over 10 MB', async () => {
    const big = Buffer.concat([await img.jpeg(), Buffer.alloc(10 * 1024 * 1024)]);
    await expect(processPhoto(big, 'front')).rejects.toThrow(/10 MB or smaller/);
  });
});
