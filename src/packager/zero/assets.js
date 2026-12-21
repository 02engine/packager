import {getCrypto} from '../../common/zero-container';
import {shuffle} from './container';

const tag = (data, i) => String.fromCharCode(data[i], data[i + 1], data[i + 2], data[i + 3]);

// Only editor timestamps and known tool tags. Leave profiles, orientation,
// attribution, licenses and unknown metadata alone. Never decode/re-encode pixels.
export const stripMetadata = (name, data) => {
  if (!/\.png$/i.test(name) || data.length < 45 ||
      tag(data, 0) !== '\x89PNG' || tag(data, 4) !== '\r\n\x1a\n') return data;
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  const parts = [];
  let offset = 8;
  let start = 0;
  let removed = 0;
  let last = '';
  while (offset + 12 <= data.length) {
    const size = view.getUint32(offset);
    const next = offset + size + 12;
    if (next > data.length) return data;
    last = tag(data, offset + 4);
    if (offset === 8 && (last !== 'IHDR' || size !== 13)) return data;
    if ((last === 'tIME' && size === 7) || (last === 'tEXt' &&
        /^(Software|Creation Time)\0/.test(new TextDecoder().decode(data.subarray(offset + 8, offset + 8 + Math.min(size, 14)))))) {
      parts.push(data.subarray(start, offset));
      start = next;
      removed += size + 12;
    }
    offset = next;
    if (last === 'IEND') break;
  }
  if (!removed || last !== 'IEND' || offset !== data.length) return data;
  parts.push(data.subarray(start));
  const result = new Uint8Array(data.length - removed);
  offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
};

// References, not bytes, carry costume order, rotation centre, volume and
// other per-use data. Only update the snapshot, never the original project.
const references = state => {
  const refs = new Map();
  const add = (name, asset) => {
    if (!refs.has(name)) refs.set(name, []);
    refs.get(name).push(asset);
  };
  for (const t of state.targets) {
    for (const item of [...t.costumes, ...t.sounds]) {
      add(item.md5ext || (item.assetId + '.' + item.dataFormat), item);
      if (item.textLayerMD5) add(item.textLayerMD5, null);
    }
  }
  // Font storage uses its original content ID rather than generating a new one.
  for (const font of state.customFonts) {
    if (!font.system) add(font.md5ext, null);
  }
  return refs;
};

export const indexAssets = source => {
  const byName = new Map();
  for (const [path, file] of Object.entries(source.files)) {
    if (file.dir) continue;
    const parts = path.split('/');
    if (parts.length > 2) continue;
    const name = parts.pop();
    if (!byName.has(name) || path === name) byName.set(name, file);
  }
  return byName;
};

export const writeAssets = async (source, writer, state, report, checkAbort, optimize) => {
  const byName = source instanceof Map ? source : indexAssets(source);
  const refs = references(state);
  const shared = new Map();
  const used = new Set(refs.keys());
  const minimize = optimize && !report.customAccess;
  const load = async (name, clean) => {
    const raw = await byName.get(name).async('uint8array');
    const data = clean ? stripMetadata(name, raw) : raw;
    return {data, removed: raw.length - data.length};
  };
  let next = 0;
  report.assets = 0;
  report.assetReferences = 0;
  report.deduplicatedBytes = 0;
  report.metadataBytes = 0;
  report.sharedReferenceBytes = 0;
  report.assetInputBytes = 0;
  report.assetOutputBytes = 0;
  for (const [name, items] of shuffle(Array.from(refs))) {
    checkAbort();
    if (typeof name !== 'string' || !/^[^/\\:]+\.(png|svg|jpg|jpeg|bmp|gif|wav|mp3|ogg|flac|m4a|webp|ttf|otf|woff2?)$/i.test(name) ||
        !byName.has(name)) {
      throw new Error('ZeroBreach: missing or invalid referenced asset: ' + name);
    }
    const rename = !report.customAccess && items.every(item => item && item.dataFormat &&
      name.endsWith('.' + item.dataFormat));
    const {data, removed} = await load(name, minimize && rename);
    report.assetReferences += items.length;
    report.metadataBytes += removed;
    report.assetInputBytes += data.length + removed;
    report.sharedReferenceBytes += (items.length - 1) * data.length;
    let output = name;
    let write = true;
    if (rename) {
      const ext = name.slice(name.lastIndexOf('.'));
      do { output = 'z' + next++ + ext; } while (used.has(output));
      if (minimize) {
        const hash = await getCrypto().subtle.digest('SHA-256', data);
        const key = ext + ':' + new Uint8Array(hash).join('.');
        const previous = shared.get(key);
        if (previous) {
          // Confirm equality without retaining every input buffer.
          const other = (await load(previous.name, true)).data;
          if (data.length === other.length && data.every((v, i) => v === other[i])) {
            write = false;
            output = previous.output;
            report.deduplicatedBytes += data.length;
          }
        } else {
          shared.set(key, {name, output});
        }
      }
      for (const item of items) {
        item.assetId = output.slice(0, -ext.length);
        item.md5ext = output;
      }
    }
    if (write) {
      await writer.add(output, data);
      report.assetOutputBytes += data.length;
      report.assets++;
    }
  }
};
