import {deflate} from 'pako';
import {
  getCrypto, params, deriveKey, MAGIC, HEADER, TAG, PAGE, MAX_INDEX, MAX_BYTES
} from '../../common/zero-container';

// The writer is deliberately one-shot and serial. Encrypted pages can outlive
// their input objects without retaining a second copy of all decoded assets.
export const createContainer = async (checkAbort, report, dsConfig = null) => {
  const api = getCrypto();
  const ds = !!dsConfig;
  const header = api.getRandomValues(new Uint8Array(HEADER));
  const view = new DataView(header.buffer);
  view.setUint32(0, ds ? dsConfig.magic : MAGIC);
  const seed = ds ? new Uint8Array(dsConfig.seed) : null;
  const keyBytes = ds ? await deriveKey(seed, header.subarray(4, 20), dsConfig) : api.getRandomValues(new Uint8Array(32));
  const key = await api.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const files = [];
  const pages = [];
  const chunks = [];
  const buffer = new Uint8Array(PAGE);
  let used = 0;
  let total = 0;
  let stored = 0;
  let closed = false;
  let compress = false;
  const encrypt = async (settings, data) => new Uint8Array(await api.subtle.encrypt(settings, key, data));

  const flush = async () => {
    if (!used) return;
    checkAbort();
    const raw = buffer.subarray(0, used);
    const packed = compress ? deflate(raw, {level: 3}) : raw;
    const smaller = packed.length < used ? 1 : 0;
    const encrypted = await encrypt(params(header, pages.length + 1, used, smaller, ds, dsConfig), smaller ? packed : raw);
    pages.push([encrypted.length, used, smaller]);
    chunks.push(encrypted);
    stored += encrypted.length;
    used = 0;
    compress = false;
  };

  return {
    async add (name, data) {
      if (closed || total + data.length > MAX_BYTES) throw new Error('ZeroBreach: release exceeds the 1 GiB limit.');
      files.push([name, total, data.length]);
      total += data.length;
      for (let offset = 0; offset < data.length;) {
        const size = Math.min(data.length - offset, PAGE - used);
        if (!/\.(png|jpe?g|gif|mp3|ogg|flac|m4a|webp|woff2?)$/i.test(name)) compress = true;
        buffer.set(data.subarray(offset, offset + size), used);
        used += size;
        offset += size;
        if (used === PAGE) await flush();
      }
    },
    async finish (segmented = false) {
      if (closed || !total) throw new Error('ZeroBreach: invalid container state.');
      closed = true;
      await flush();
      const index = new TextEncoder().encode(JSON.stringify({pages, files}));
      if (index.length + TAG > MAX_INDEX) throw new Error('ZeroBreach: resource directory is too large.');
      view.setUint32(20, index.length + TAG);
      const directory = await encrypt(params(header, 0, 0, 0, ds, dsConfig), index);
      checkAbort();
      report.pages = pages.length;
      report.releaseBytes = HEADER + directory.length + stored;
      report.payloadBytes = total;
      report.directoryBytes = directory.length;
      report.compressedPages = pages.filter(record => record[2]).length;
      if (segmented) return {parts: [header, directory, ...chunks], keyBytes, seed, dsConfig};
      const bytes = new Uint8Array(report.releaseBytes);
      bytes.set(header);
      bytes.set(directory, HEADER);
      let offset = HEADER + directory.length;
      for (let i = 0; i < chunks.length; i++) {
        bytes.set(chunks[i], offset);
        offset += chunks[i].length;
        chunks[i] = null;
      }
      return {bytes, keyBytes, seed, dsConfig};
    }
  };
};

// Keep placement independent of the authoring order. This is a layout choice,
// not a substitute for encryption. Batch random draws for large projects.
export const shuffle = items => {
  const api = getCrypto();
  const draws = new Uint32Array(Math.min(items.length, 4096));
  let pos = draws.length;
  for (let i = items.length - 1; i > 0; i--) {
    if (pos === draws.length) {
      api.getRandomValues(draws);
      pos = 0;
    }
    const j = Math.floor(draws[pos++] / 0x100000000 * (i + 1));
    const tmp = items[i];
    items[i] = items[j];
    items[j] = tmp;
  }
  return items;
};
