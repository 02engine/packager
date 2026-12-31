'use strict';

// Shared by the web player and the standalone Node CLI. Standard v3 releases
// carry a raw 32-byte key; DS super encryption releases instead carry a seed
// from which the key is derived at load time using the per-release ID embedded
// in the header and the player pepper. The envelope authenticates data, not
// the author's identity.
const {Inflate} = require('pako');
const MAGIC = 0x4f325a33; // O2Z3 - standard ZeroBreach release
const DS_MAGIC = 0x4f325a34; // O2Z4 - DS super encryption release
const HEADER = 24; // magic, 16-byte release ID, encrypted index size (big-endian)
const TAG = 16;
const PAGE = 256 * 1024;
const MAX_INDEX = 16 * 1024 * 1024;
const MAX_BYTES = 1024 * 1024 * 1024;

// Player-side pepper. It is not a secret on its own; it binds the derived key
// to this player so that the seed alone is never enough to open a container.
const PEPPER = new Uint8Array([
  0x7b, 0x2c, 0x91, 0x4e, 0xd3, 0x18, 0xa6, 0x0f,
  0x5a, 0xe7, 0x39, 0xc1, 0x84, 0x6d, 0x20, 0xb2,
  0xf8, 0x13, 0x47, 0x9b, 0x0e, 0xda, 0x75, 0x36,
  0x62, 0xaf, 0x05, 0xcc, 0xee, 0x41, 0x98, 0x1d
]);

const check = ok => {
  if (!ok) throw new Error('Invalid or unsupported ZeroBreach v3 container.');
};

const getCrypto = () => {
  if (typeof crypto === 'object' && crypto.subtle && crypto.getRandomValues) return crypto;
  throw new Error('ZeroBreach requires Web Crypto. Use HTTPS, localhost or a supported offline browser.');
};

// Derive the 32-byte AES key from the distributed seed and the container's
// release ID. Runs once at load time; never inside a game loop.
const deriveKey = async (seed, releaseId) => {
  check(seed && seed.length === 32 && releaseId && releaseId.length === 16);
  const subtle = getCrypto().subtle;
  const material = new Uint8Array(seed.length + releaseId.length + PEPPER.length);
  material.set(seed, 0);
  material.set(releaseId, seed.length);
  material.set(PEPPER, seed.length + releaseId.length);
  return new Uint8Array(await subtle.digest('SHA-256', material));
};

const deriveKeyFromContainer = async (seed, bytes) => {
  const view = ArrayBuffer.isView(bytes) ?
    new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
  check(view.byteLength >= HEADER);
  return deriveKey(seed, view.subarray(4, 20));
};

// IV 0 is reserved for the directory. For DS super encryption, the release ID
// is mixed into every IV and the key is derived from that same release ID, so a
// container cannot be opened with a key copied from another release or guessed
// from the seed alone. Standard releases keep the original zero-prefixed IV.
// The directory authenticates the exact length and layout of every page.
const params = (header, ordinal, size, compressed, ds = false) => {
  const iv = new Uint8Array(12);
  if (ds) iv.set(header.subarray(4, 12), 0);
  new DataView(iv.buffer).setUint32(8, ordinal);
  let aad = header;
  if (ordinal) {
    aad = new Uint8Array(29);
    aad.set(header.subarray(0, 20));
    const view = new DataView(aad.buffer);
    view.setUint32(20, ordinal);
    view.setUint32(24, size);
    aad[28] = compressed;
  }
  return {name: 'AES-GCM', iv, additionalData: aad, tagLength: 128};
};

const inflatePage = (data, size) => {
  const output = new Uint8Array(size);
  const stream = new Inflate();
  let pos = 0;
  stream.onData = chunk => {
    check(pos + chunk.length <= size);
    output.set(chunk, pos);
    pos += chunk.length;
  };
  check(stream.push(data, true) && !stream.err && pos === size);
  return output;
};

const openContainer = async (bytes, keyBytes) => {
  const subtle = getCrypto().subtle;
  check(bytes.byteLength >= HEADER + TAG && keyBytes && keyBytes.byteLength === 32);
  const header = bytes.subarray(0, HEADER);
  const view = new DataView(header.buffer, header.byteOffset, header.length);
  const length = view.getUint32(20);
  const magic = view.getUint32(0);
  check((magic === MAGIC || magic === DS_MAGIC) && length > TAG && length <= MAX_INDEX && HEADER + length <= bytes.length);
  const ds = magic === DS_MAGIC;
  const key = await subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  const decrypt = async (settings, src) => {
    try {
      return new Uint8Array(await subtle.decrypt(settings, key, src));
    } catch (e) {
      throw new Error('ZeroBreach authentication failed. Check the release and its matching player.');
    }
  };
  const directory = await decrypt(params(header, 0, 0, 0, ds), bytes.subarray(HEADER, HEADER + length));
  const {pages, files} = JSON.parse(new TextDecoder().decode(directory));
  check(Array.isArray(files) && Array.isArray(pages) && pages.length && pages.length <= MAX_BYTES / PAGE);
  let cursor = HEADER + length;
  let total = 0;
  const offsets = [];
  for (let i = 0; i < pages.length; i++) {
    const record = pages[i];
    check(Array.isArray(record) && record.length === 3);
    const [stored, size, compressed] = record;
    check(Number.isInteger(size) && size > 0 && size <= PAGE && (size === PAGE || i === pages.length - 1));
    check(Number.isInteger(stored) && stored > TAG &&
      (compressed === 0 ? stored === size + TAG : compressed === 1 && stored < size + TAG));
    offsets.push(cursor);
    cursor += stored;
    total += size;
  }
  check(cursor === bytes.length && total <= MAX_BYTES);
  const objects = new Map();
  let end = 0;
  for (const item of files) {
    check(Array.isArray(item) && item.length === 3);
    const [name, offset, size] = item;
    check(typeof name === 'string' && name.length && !objects.has(name));
    check(offset === end && Number.isSafeInteger(size) && size >= 0 && offset + size <= total);
    end += size;
    objects.set(name, {offset, size});
  }
  check(end === total);

  // A bounded cache coalesces simultaneous costume and sound requests.
  // Keep pending loads until complete, and evict only settled buffers.
  const cache = new Map();
  const pending = new Map();
  const verified = new Set();
  const page = async i => {
    if (cache.has(i)) return cache.get(i);
    if (pending.has(i)) return pending.get(i);
    const [stored, size, compressed] = pages[i];
    const task = decrypt(params(header, i + 1, size, compressed, ds), bytes.subarray(offsets[i], offsets[i] + stored))
      .then(data => {
        const plain = compressed ? inflatePage(data, size) : data;
        verified.add(i);
        if (cache.size >= 4) cache.delete(cache.keys().next().value);
        cache.set(i, plain);
        return plain;
      });
    pending.set(i, task);
    try {
      return await task;
    } finally {
      pending.delete(i);
    }
  };

  const read = async ({offset, size}) => {
    const result = new Uint8Array(size);
    for (let written = 0; written < size;) {
      const position = offset + written;
      const data = await page(Math.floor(position / PAGE));
      const start = position % PAGE;
      const count = Math.min(size - written, data.length - start);
      result.set(data.subarray(start, start + count), written);
      written += count;
    }
    return result;
  };

  // sb3.deserialize and the VM's font manager only need file().async().
  // Never write an intermediate ZIP or share mutable bytes between sprites.
  return {
    file (name) {
      const item = objects.get(name);
      if (!item) return null;
      return {
        async: async type => {
          const data = await read(item);
          return type === 'string' ? new TextDecoder().decode(data) : data;
        }
      };
    },
    async verify () {
      // Verify each page before invoking VM code. Discard the temporary
      // buffers as we go, even for formats the current VM does not request.
      for (let i = 0; i < pages.length; i++) {
        if (!verified.has(i)) await page(i);
      }
    }
  };
};

module.exports = {
  openContainer, getCrypto, params, deriveKey, deriveKeyFromContainer,
  MAGIC, DS_MAGIC, HEADER, TAG, PAGE, MAX_INDEX, MAX_BYTES
};
