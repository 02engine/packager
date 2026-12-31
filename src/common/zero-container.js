'use strict';

// Shared by the web player and the standalone Node CLI. Standard v3 releases
// carry a raw 32-byte key under a fixed magic. DS super encryption releases
// carry a per-build randomized descriptor: magic, pepper, seed, KDF rounds, IV
// and AAD mixing modes, and internal file names all differ on every build, so
// no single unpacker script can recognize or open all DS releases.
const {Inflate} = require('pako');
const MAGIC = 0x4f325a33; // O2Z3 - standard ZeroBreach release
const HEADER = 24; // magic, 16-byte release ID, encrypted index size (big-endian)
const TAG = 16;
const PAGE = 256 * 1024;
const MAX_INDEX = 16 * 1024 * 1024;
const MAX_BYTES = 1024 * 1024 * 1024;

const check = ok => {
  if (!ok) throw new Error('Invalid or unsupported ZeroBreach v3 container.');
};

const getCrypto = () => {
  if (typeof crypto === 'object' && crypto.subtle && crypto.getRandomValues) return crypto;
  throw new Error('ZeroBreach requires Web Crypto. Use HTTPS, localhost or a supported offline browser.');
};

const digest = async (parts) => {
  const subtle = getCrypto().subtle;
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const material = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    material.set(part, offset);
    offset += part.length;
  }
  return new Uint8Array(await subtle.digest('SHA-256', material));
};

// Derive the 32-byte AES key from the per-build seed, the container's own
// release ID and the per-build pepper, iterating cfg.rounds times. Runs once at
// load time; never inside a game loop.
const deriveKey = async (seed, releaseId, cfg) => {
  check(seed && seed.length === 32 && releaseId && releaseId.length === 16 && cfg && cfg.pepper);
  const pepper = cfg.pepper instanceof Uint8Array ? cfg.pepper : new Uint8Array(cfg.pepper);
  let hash = await digest([seed, releaseId, pepper]);
  for (let round = 1; round < cfg.rounds; round++) {
    hash = await digest([hash, pepper, new Uint8Array([round & 255])]);
  }
  return hash;
};

const deriveKeyFromContainer = async (cfg, bytes) => {
  const view = ArrayBuffer.isView(bytes) ?
    new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
  check(cfg && view.byteLength >= HEADER);
  return deriveKey(cfg.seed instanceof Uint8Array ? cfg.seed : new Uint8Array(cfg.seed), view.subarray(4, 20), cfg);
};

// Mix the release ID and pepper into the 8-byte IV prefix using the per-build
// mode. Standard releases keep the original zero-prefixed IV.
const ivPrefix = (header, cfg) => {
  const rid = header.subarray(4, 20);
  const pepper = cfg.pepper instanceof Uint8Array ? cfg.pepper : new Uint8Array(cfg.pepper);
  const mixed = new Uint8Array(16);
  for (let i = 0; i < 16; i++) mixed[i] = rid[i] ^ pepper[i];
  const out = new Uint8Array(8);
  const shift = (cfg.ivMode * 3) & 15;
  for (let i = 0; i < 8; i++) out[i] = mixed[(i + shift) & 15];
  return out;
};

// IV 0 is reserved for the directory. The directory authenticates the exact
// length and layout of every page.
const params = (header, ordinal, size, compressed, ds = false, cfg = null) => {
  const iv = new Uint8Array(12);
  if (ds) iv.set(ivPrefix(header, cfg), 0);
  new DataView(iv.buffer).setUint32(8, ordinal);
  let aad = header;
  if (ordinal) {
    aad = new Uint8Array(29);
    aad.set(header.subarray(0, 20));
    const view = new DataView(aad.buffer);
    view.setUint32(20, ordinal);
    view.setUint32(24, size);
    aad[28] = compressed;
    if (ds) aad[28] ^= ((cfg.aadMode * 37) & 255);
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

const openContainer = async (bytes, keyBytes, ds = false, cfg = null) => {
  const subtle = getCrypto().subtle;
  check(bytes.byteLength >= HEADER + TAG && keyBytes && keyBytes.byteLength === 32);
  const header = bytes.subarray(0, HEADER);
  const view = new DataView(header.buffer, header.byteOffset, header.length);
  const length = view.getUint32(20);
  const magic = view.getUint32(0);
  check((ds ? cfg && magic === cfg.magic : magic === MAGIC) &&
    length > TAG && length <= MAX_INDEX && HEADER + length <= bytes.length);
  const key = await subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  const decrypt = async (settings, src) => {
    try {
      return new Uint8Array(await subtle.decrypt(settings, key, src));
    } catch (e) {
      throw new Error('ZeroBreach authentication failed. Check the release and its matching player.');
    }
  };
  const directory = await decrypt(params(header, 0, 0, 0, ds, cfg), bytes.subarray(HEADER, HEADER + length));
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
  const logical = ds && cfg && cfg.names ? {
    'state.json': cfg.names.state,
    'program.js': cfg.names.program,
    'math.wasm': cfg.names.wasm
  } : null;

  // A bounded cache coalesces simultaneous costume and sound requests.
  // Keep pending loads until complete, and evict only settled buffers.
  const cache = new Map();
  const pending = new Map();
  const verified = new Set();
  const page = async i => {
    if (cache.has(i)) return cache.get(i);
    if (pending.has(i)) return pending.get(i);
    const [stored, size, compressed] = pages[i];
    const task = decrypt(params(header, i + 1, size, compressed, ds, cfg), bytes.subarray(offsets[i], offsets[i] + stored))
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
      const item = objects.get(logical ? (logical[name] || name) : name);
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
  MAGIC, HEADER, TAG, PAGE, MAX_INDEX, MAX_BYTES
};
