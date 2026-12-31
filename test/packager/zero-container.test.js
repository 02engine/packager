import {webcrypto, randomBytes} from 'crypto';
import JSZip from '@turbowarp/jszip';
import {createContainer} from '../../src/packager/zero/container';
import {createDsConfig} from '../../src/packager/zero/ds-config';
import {
  openContainer, deriveKey, deriveKeyFromContainer, PAGE, HEADER, MAGIC, getCrypto
} from '../../src/common/zero-container';
import {writeAssets, stripMetadata} from '../../src/packager/zero/assets';

const original = global.crypto;
beforeAll(() => { if (!global.crypto) global.crypto = webcrypto; });
afterAll(() => { global.crypto = original; });
const noop = () => {};

test('variable-size objects, byte views, compressed and raw pages load across boundaries', async () => {
  const big = new Uint8Array(randomBytes(PAGE * 6 + 123));
  const text = '造型🥞'.repeat(2500);
  const report = {};
  const writer = await createContainer(noop, report);
  await writer.add('a.svg', new TextEncoder().encode(text));
  await writer.add('b.png', big);
  await writer.add('empty', new Uint8Array());
  const {bytes, keyBytes} = await writer.finish();
  expect(report.pages).toBe(7);
  expect(report.releaseBytes).toBeLessThan(report.payloadBytes);
  await expect(writer.finish()).rejects.toThrow();
  const padded = Buffer.concat([Buffer.alloc(13), bytes, Buffer.alloc(7)]);
  const reader = await openContainer(padded.subarray(13, -7), keyBytes);
  await reader.verify();
  const results = await Promise.all([reader.file('a.svg').async('string'),
    reader.file('b.png').async('uint8array'), reader.file('b.png').async('uint8array')]);
  expect(results[0]).toBe(text);
  expect(Buffer.from(results[1]).equals(big)).toBe(true);
  results[1][0] ^= 1;
  expect(Buffer.from(results[2]).equals(big)).toBe(true);
  expect(await reader.file('empty').async('uint8array')).toHaveLength(0);
  expect(reader.file('project.json')).toBeNull();
});

test('per-build keys, authenticated header, directory, data and page position', async () => {
  const build = async () => {
    const writer = await createContainer(noop, {});
    await writer.add('test.png', new Uint8Array(PAGE * 2));
    return writer.finish();
  };
  const {bytes, keyBytes} = await build();
  const other = await build();
  expect(Buffer.from(bytes).equals(other.bytes)).toBe(false);
  expect(Buffer.from(keyBytes).equals(other.keyBytes)).toBe(false);
  await expect(openContainer(bytes, other.keyBytes)).rejects.toThrow(/authentication/);
  await expect(openContainer(bytes, null)).rejects.toThrow(/unsupported/);
  await expect(openContainer(bytes.subarray(0, bytes.length - 1), keyBytes)).rejects.toThrow(/unsupported/);
  for (const i of [1, 8, 20, HEADER, bytes.length - 1]) {
    const bad = bytes.slice();
    bad[i] ^= 1;
    await expect(openContainer(bad, keyBytes).then(r => r.verify())).rejects.toThrow(/ZeroBreach/);
  }
  const start = HEADER + new DataView(bytes.buffer).getUint32(20);
  const middle = (start + bytes.length) / 2;
  const swapped = Buffer.concat([bytes.subarray(0, start), bytes.subarray(middle), bytes.subarray(start, middle)]);
  await expect(openContainer(swapped, keyBytes).then(r => r.verify())).rejects.toThrow(/authentication/);
});

test('DS super encryption randomizes every build and binds the key to its descriptor', async () => {
  expect(MAGIC).toBe(0x4f325a33);
  const cfg = createDsConfig();
  const writer = await createContainer(noop, {}, cfg);
  await writer.add(cfg.names.state, new TextEncoder().encode('hi'));
  const {bytes, keyBytes, dsConfig} = await writer.finish();
  expect(dsConfig).toBe(cfg);
  expect(Buffer.from(bytes).readUInt32BE(0)).toBe(cfg.magic);
  expect(cfg.magic).not.toBe(MAGIC);
  expect(cfg.seed).toHaveLength(32);
  expect(Buffer.from(bytes).includes(keyBytes)).toBe(false);
  expect(Buffer.from(bytes).includes(Buffer.from(cfg.seed))).toBe(false);
  const derived = await deriveKeyFromContainer(cfg, bytes);
  expect(Buffer.from(derived).equals(keyBytes)).toBe(true);
  expect(Buffer.from(await deriveKey(new Uint8Array(cfg.seed), bytes.subarray(4, 20), cfg)).equals(keyBytes)).toBe(true);
  const reader = await openContainer(bytes, keyBytes, true, cfg);
  expect(await reader.file('state.json').async('string')).toBe('hi');
  expect(reader.file('a.svg')).toBeNull();
  // A different release ID or seed must not open the container.
  const otherId = bytes.slice();
  otherId[4] ^= 1;
  await expect(deriveKeyFromContainer(cfg, otherId).then(k => openContainer(bytes, k, true, cfg).then(r => r.verify())))
    .rejects.toThrow();
  const otherCfg = {...cfg, seed: cfg.seed.slice()};
  otherCfg.seed[0] ^= 1;
  await expect(openContainer(bytes, await deriveKeyFromContainer(otherCfg, bytes), true, otherCfg).then(r => r.verify()))
    .rejects.toThrow();
  // Two builds almost certainly differ in magic, pepper, seed and KDF rounds.
  const next = createDsConfig();
  expect(next.magic).not.toBe(cfg.magic);
  expect(next.pepper).not.toEqual(cfg.pepper);
  expect(next.seed).not.toEqual(cfg.seed);
  expect(next.names).not.toEqual(cfg.names);
});

test('cancellation and unavailable Web Crypto never produce a plaintext release', async () => {
  const writer = await createContainer(() => { throw new Error('aborted'); }, {});
  await expect(writer.add('x.svg', new Uint8Array(PAGE))).rejects.toThrow('aborted');
  const property = Object.getOwnPropertyDescriptor(global, 'crypto');
  try {
    Object.defineProperty(global, 'crypto', {value: {}, configurable: true});
    expect(() => getCrypto()).toThrow(/Web Crypto/);
  } finally {
    Object.defineProperty(global, 'crypto', property);
  }
});

test('shared assets keep per-use rotation centers, order and independent names', async () => {
  const input = new JSZip();
  input.file('a.svg', '<svg/>');
  input.file('b.svg', '<svg/>');
  input.file('unused.png', 'unused');
  const costumes = ['a', 'b', 'a'].map((name, i) => ({
    name: 'sprite' + i, assetId: name, md5ext: name + '.svg', dataFormat: 'svg', rotationCenterX: i
  }));
  const state = {targets: costumes.map(c => ({costumes: [c], sounds: []})), customFonts: []};
  const report = {};
  const files = [];
  await writeAssets(input, {add: async name => files.push(name)}, state, report, noop, true);
  expect(files).toHaveLength(1);
  expect(report).toMatchObject({assets: 1, assetReferences: 3, deduplicatedBytes: 6, sharedReferenceBytes: 6,
    assetInputBytes: 12, assetOutputBytes: 6});
  expect(costumes.map(c => c.rotationCenterX)).toEqual([0, 1, 2]);
  expect(costumes.map(c => c.name)).toEqual(['sprite0', 'sprite1', 'sprite2']);
  expect(costumes.every(c => c.md5ext === files[0] && c.md5ext === c.assetId + '.svg')).toBe(true);
});

test('PNG metadata filter preserves other chunks and passes malformed/unknown data through', () => {
  const originalPNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Zr8AAAAASUVORK5CYII=', 'base64');
  const chunk = text => {
    const data = Buffer.from(text);
    const frame = Buffer.alloc(12 + data.length);
    frame.writeUInt32BE(data.length, 0);
    frame.write('tEXt', 4);
    data.copy(frame, 8);
    return frame;
  };
  const withText = (...chunks) => Buffer.concat([originalPNG.subarray(0, 33), ...chunks, originalPNG.subarray(33)]);
  const license = chunk('Copyright\0Artist');
  const tagged = withText(license, chunk('Software\0Editor'));
  expect(Buffer.from(stripMetadata('x.png', tagged))).toEqual(withText(license));
  expect(stripMetadata('x.jpg', tagged)).toBe(tagged);
  const broken = tagged.subarray(0, tagged.length - 5);
  expect(stripMetadata('x.png', broken)).toBe(broken);
});
