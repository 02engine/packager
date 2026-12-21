// Static artwork is baked after compilation. Keep the original project and
// archive intact. Runtime targets and their event groups are filtered together.
const SVG = 'http://www.w3.org/2000/svg';
const MAX_SOURCE = 2 * 1024 * 1024;
const MAX_PIXELS = 2048 * 2048;
const simpleTags = new Set(['g', 'rect', 'circle', 'ellipse', 'path', 'polygon', 'polyline', 'line']);
const simpleAttributes = new Set(('x y x1 y1 x2 y2 cx cy r rx ry width height d points fill stroke stroke-width ' +
  'stroke-linecap stroke-linejoin stroke-miterlimit fill-rule fill-opacity stroke-opacity opacity').split(' '));

// An isolated costume clamps its texture at the outer edge. That edge becomes
// an interior edge after baking, so linear sampling can alter a full-bleed
// shape. Only combine artwork with a provable transparent border. Absolute
// quadratic and cubic curves stay inside the convex hull of their controls.
const insetGeometry = (node, width, height) => {
  const attr = name => node.getAttribute(name);
  const number = (name, fallback = 0) => {
    const raw = attr(name);
    if (raw === null) return fallback;
    return raw.trim() ? Number(raw) : NaN;
  };
  const stroke = attr('stroke') && attr('stroke') !== 'none';
  if (node.tagName === 'g') {
    return !stroke && !node.hasAttribute('stroke-width') && !node.hasAttribute('stroke-miterlimit');
  }
  const pad = 2 + (stroke ? Math.max(1, number('stroke-width', 1)) * Math.max(4, number('stroke-miterlimit', 4)) / 2 : 0);
  const inside = (x, y) => x >= pad && x <= width - pad && y >= pad && y <= height - pad;
  if (node.tagName === 'rect') {
    const x = number('x');
    const y = number('y');
    return inside(x, y) && inside(x + number('width'), y + number('height'));
  }
  if (node.tagName === 'circle' || node.tagName === 'ellipse') {
    const x = number('cx');
    const y = number('cy');
    const rx = number(node.tagName === 'circle' ? 'r' : 'rx', NaN);
    const ry = number(node.tagName === 'circle' ? 'r' : 'ry', NaN);
    return rx >= 0 && ry >= 0 && inside(x - rx, y - ry) && inside(x + rx, y + ry);
  }
  if (node.tagName === 'line') {
    return inside(number('x1'), number('y1')) && inside(number('x2'), number('y2'));
  }
  const path = node.tagName === 'path';
  const raw = attr(path ? 'd' : 'points');
  if (!raw || raw.length > 131072 || (path && !/^\s*M/.test(raw))) return false;
  const coords = (path ? raw.replace(/[MLQCZz]/g, ' ') : raw).trim().split(/[,\s]+/);
  if (coords.length % 2) return false;
  for (let i = 0; i < coords.length; i += 2) {
    if (!inside(Number(coords[i]), Number(coords[i + 1]))) return false;
  }
  return true;
};

const parseSVG = text => {
  if (/<!|<\?|&|url\s*\(|%|\\|@/i.test(text)) return;
  let root;
  if (typeof DOMParser === 'function') {
    root = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
  } else {
    const {JSDOM} = require('jsdom');
    const dom = new JSDOM(text, {contentType: 'image/svg+xml'});
    try {
      root = dom.window.document.documentElement;
    } finally {
      dom.window.close();
    }
  }
  if (!root || root.namespaceURI !== SVG || root.tagName !== 'svg') return;
  const box = (root.getAttribute('viewBox') || '').trim().split(/[,\s]+/).map(Number);
  if (box.length !== 4 || box[0] !== 0 || box[1] !== 0) return;
  const [, , width, height] = box;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return;
  for (const {name, value} of Array.from(root.attributes)) {
    if (name === 'viewBox' || name === 'xmlns' || name === 'version') continue;
    if ((name === 'width' && Number(value) === width) || (name === 'height' && Number(value) === height)) continue;
    return;
  }
  if (root.textContent.trim() || !root.children.length) return;
  for (const node of Array.from(root.getElementsByTagName('*'))) {
    if (!simpleTags.has(node.tagName) || node.namespaceURI !== SVG) return;
    for (const {name, value} of Array.from(node.attributes)) {
      if (!simpleAttributes.has(name) || /currentcolor|inherit|var\(|context-/i.test(value)) return;
    }
    if (!insetGeometry(node, width, height)) return;
  }
  return {width, height, body: root.innerHTML};
};

const readPNG = (bytes, limit) => {
  if (bytes.length < 45 || bytes[0] !== 137 || bytes[24] !== 8 ||
      (bytes[25] !== 2 && bytes[25] !== 6) || bytes[28]) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (!width || !height || width * height > MAX_PIXELS || Math.max(width, height) > limit) return;
  // Skip color profiles, animation, text/attribution and other ancillary data.
  let end = 8;
  while (end + 12 <= bytes.length) {
    const tag = view.getUint32(end + 4);
    if (![0x49484452, 0x49444154, 0x49454e44].includes(tag)) return;
    if ((tag === 0x49484452) !== (end === 8) || (end === 8 && view.getUint32(end) !== 13)) return;
    if (tag === 0x49454e44 && end + 12 !== bytes.length) return;
    end += view.getUint32(end) + 12;
  }
  if (end !== bytes.length || view.getUint32(end - 8) !== 0x49454e44) return;
  const {PNG} = require('pngjs/browser');
  const image = PNG.sync.read(Buffer.from(bytes));
  for (let i = 3; i < image.data.length; i += 4) {
    if (image.data[i] !== 0 && image.data[i] !== 255) return;
  }
  return image;
};

const drawPNG = (layers, width, height, left, top) => {
  const {PNG} = require('pngjs/browser');
  const data = Buffer.alloc(width * height * 4);
  for (const layer of layers) {
    const {image, x, y} = layer;
    for (let j = 0; j < image.height; j++) {
      let out = ((y - top + j) * width + x - left) * 4;
      let src = j * image.width * 4;
      for (let i = 0; i < image.width; i++, out += 4, src += 4) {
        if (image.data[src + 3] !== 255) continue;
        data[out] = image.data[src];
        data[out + 1] = image.data[src + 1];
        data[out + 2] = image.data[src + 2];
        data[out + 3] = 255;
      }
    }
  }
  return new Uint8Array(PNG.sync.write({width, height, data}));
};

const drawSVG = (layers, width, height, left, top) => {
  const bodies = layers.map(({x, y, image}) => '<svg x="' + (x - left) + '" y="' + (y - top) +
    '" width="' + image.width + '" height="' + image.height + '" overflow="hidden">' + image.body + '</svg>');
  return new TextEncoder().encode('<svg xmlns="' + SVG + '" width="' + width + '" height="' + height +
    '" viewBox="0 0 ' + width + ' ' + height + '">' + bodies.join('') + '</svg>');
};

// Separately rasterized overlapping SVGs can have different edge coverage at
// fractional display scales. Keep those draw calls on separate layers.
const overlaps = (a, b) => a.x < b.x + b.image.width && b.x < a.x + a.image.width &&
  a.y < b.y + b.image.height && b.y < a.y + a.image.height;

export const bakeScene = async (state, groups, analysis, files, options, report, checkAbort) => {
  report.mergedSprites = 0;
  report.bakedLayers = 0;
  report.svgSeparations = 0;
  report.bakeSkippedReason = null;
  if (options.compiler.zeroBake === false || state.targets.length < 3) return;
  if (analysis.layerChanges) report.bakeSkippedReason = 'dynamicLayers';
  else if (analysis.sceneObservable) report.bakeSkippedReason = 'interaction';
  else if (report.customAccess || state.extensions.length || state.customFonts.length) report.bakeSkippedReason = 'external';
  if (report.bakeSkippedReason) return;
  // SB3 target pane order and draw order can differ. The former binds script
  // groups to targets. Only walk a sorted list of indices for compositing.
  const indices = state.targets.map((t, i) => i).sort((a, b) => state.targets[a].layerOrder - state.targets[b].layerOrder);
  const orders = new Set(state.targets.map(t => t.layerOrder));
  if (indices[0] !== 0 || orders.size !== indices.length ||
      !Array.from(orders).every(n => Number.isSafeInteger(n) && n >= 0)) {
    report.bakeSkippedReason = 'invalidOrder';
    return;
  }
  const removed = new Set();
  const maxDimension = Math.min(options.maxTextureDimension || 2048, 2048);
  // Keep decoded copies only for the current batch, including tiled artwork.
  const parsed = new Map();
  const load = async i => {
    const sprite = state.targets[i];
    const use = analysis.uses[i];
    if (sprite.isStage || use.named || !sprite.visible || sprite.draggable || sprite.direction !== 90 ||
        !Number.isInteger(sprite.x) || !Number.isInteger(sprite.y) ||
        sprite.size !== 100 || groups[i].events.length || sprite.costumes.length !== 1 ||
        sprite.sounds.length || Object.keys(sprite.variables).length || Object.keys(sprite.lists).length ||
        Object.keys(sprite.broadcasts).length || Object.keys(sprite.extensionStorage || {}).length) return;
    const c = sprite.costumes[0];
    const format = c.dataFormat;
    if (c.textLayerMD5 || (format !== 'svg' && format !== 'png')) return;
    const scale = format === 'png' ? 2 : 1;
    if (format === 'png' && c.bitmapResolution !== 2) return;
    const name = c.md5ext || (c.assetId + '.' + format);
    const file = files.get(name);
    if (!file || !name.endsWith('.' + format) || (file._data && file._data.uncompressedSize > MAX_SOURCE)) return;
    let image = parsed.get(name);
    if (!image) {
      const data = await file.async('uint8array');
      if (data.length > MAX_SOURCE) return;
      image = format === 'svg' ? parseSVG(new TextDecoder().decode(data)) : readPNG(data, maxDimension);
      if (!image || Math.max(image.width, image.height) > maxDimension) return;
      image.sourceBytes = data.length;
    }
    const x = sprite.x * scale - c.rotationCenterX;
    const y = -sprite.y * scale - c.rotationCenterY;
    if (![x, y].every(Number.isInteger) || x < -options.stageWidth * scale / 2 ||
        y < -options.stageHeight * scale / 2 || x + image.width > options.stageWidth * scale / 2 ||
        y + image.height > options.stageHeight * scale / 2) return;
    return {index: i, order: sprite.layerOrder, format, scale, image, name, x, y};
  };

  let layers = [];
  let area = 0;
  let bodyLength = 0;
  const flush = () => {
    if (layers.length < 2) return;
    const {index, format, scale} = layers[0];
    const left = Math.min(...layers.map(l => l.x));
    const top = Math.min(...layers.map(l => l.y));
    const width = Math.max(...layers.map(l => l.x + l.image.width)) - left;
    const height = Math.max(...layers.map(l => l.y + l.image.height)) - top;
    // Avoid sparse atlases that cost much more texture memory than they save.
    if (width * height > Math.min(MAX_PIXELS, 3 * area) || Math.max(width, height) > maxDimension) return;
    const bytes = (format === 'svg' ? drawSVG : drawPNG)(layers, width, height, left, top);
    const sourceBytes = Array.from(parsed.values()).reduce((sum, image) => sum + image.sourceBytes, 0);
    if (bytes.length > MAX_SOURCE || bytes.length > sourceBytes + Math.max(32768, sourceBytes / 2)) return;
    let id = 'static' + index;
    while (files.has(id + '.' + format)) id += '_';
    const md5ext = id + '.' + format;
    files.set(md5ext, {async: async () => bytes});
    const sprite = state.targets[index];
    // Standard rendering rounds sprite positions. Keep the anchor integral
    // and put any subpixel remainder into the costume's rotation center.
    sprite.x = Math.round((left + width / 2) / scale);
    sprite.y = Math.round(-(top + height / 2) / scale);
    sprite.costumes = [{name: 'c0', assetId: id, md5ext, dataFormat: format, bitmapResolution: scale,
      rotationCenterX: sprite.x * scale - left, rotationCenterY: -sprite.y * scale - top}];
    for (let j = 1; j < layers.length; j++) removed.add(layers[j].index);
    report.bakedLayers++;
  };
  for (const index of indices) {
    checkAbort();
    let layer;
    try {
      layer = await load(index);
    } catch (e) {
      // A valid project may use a format outside the supported geometry subset.
      // Keep the original reference; writeAssets still checks for missing files.
      layer = null;
    }
    const pixels = layer ? layer.image.width * layer.image.height : 0;
    const length = layer && layer.image.body ? layer.image.body.length : 0;
    const previous = layers[layers.length - 1];
    const adjacent = previous && layer && previous.format === layer.format && previous.order + 1 === layer.order;
    const separateSVG = adjacent && layer.format === 'svg' && layers.some(other => overlaps(layer, other));
    if (separateSVG) report.svgSeparations++;
    // Hidden, scripted and otherwise ineligible targets are barriers too.
    // Never allow two batches to combine across an intervening sprite.
    if (!adjacent || separateSVG ||
        area + pixels > MAX_PIXELS || bodyLength + length > MAX_SOURCE || layers.length >= 64) {
      flush();
      layers = [];
      parsed.clear();
      area = 0;
      bodyLength = 0;
    }
    if (layer) {
      layers.push(layer);
      parsed.set(layer.name, layer.image);
      area += pixels;
      bodyLength += length;
    }
  }
  flush();
  if (removed.size) {
    const keep = (_, i) => !removed.has(i);
    state.targets = state.targets.filter(keep);
    const remaining = groups.filter(keep);
    groups.length = 0;
    for (const group of remaining) groups.push(group);
    report.mergedSprites = removed.size;
  }
};
