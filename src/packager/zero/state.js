import {analyzeReferences, trimResources, customAccess} from './references';
import StringUtil from 'scratch-vm/src/util/string-util';
import * as ExtendedJSON from '@turbowarp/json';

const pick = (object, keys) => {
  const result = {};
  for (const key of keys.split(' ')) {
    if (Object.prototype.hasOwnProperty.call(object, key)) result[key] = object[key];
  }
  return result;
};

const config = target => {
  if (!target.isStage) return;
  const magic = ' // _twconfig_';
  const comment = Object.values(target.comments || {}).find(c => c.text.includes(magic));
  if (!comment) return;
  const line = comment.text.split('\n').find(l => l.endsWith(magic));
  if (!line) return;
  const data = ExtendedJSON.parse(line.slice(0, -magic.length));
  const options = pick(data, 'framerate opsPerFrame turbo interpolation hq width height');
  if (data.runtimeOptions) {
    options.runtimeOptions = pick(data.runtimeOptions, 'maxClones miscLimits fencing offscreenTouching removeFencing');
  }
  return {config: {text: ExtendedJSON.stringify(options) + magic, minimized: true, blockId: null}};
};

const snapshot = target => ({
  ...pick(target, 'isStage name currentCostume volume layerOrder tempo videoTransparency videoState ' +
    'textToSpeechLanguage visible x y size direction draggable rotationStyle extensionStorage'),
  comments: config(target),
  costumes: (target.costumes || []).map(asset => pick(asset,
    'assetId md5ext name dataFormat bitmapResolution rotationCenterX rotationCenterY textLayerMD5')),
  sounds: (target.sounds || []).map(asset => pick(asset, 'assetId md5ext name dataFormat format rate sampleCount')),
  broadcasts: target.broadcasts || {},
  variables: Object.create(null),
  lists: Object.create(null)
});

// Do not change the name contract when authors can construct names at runtime.
// For literal-only broadcasts, change definitions and all referenced menus as a unit.
const compactBroadcasts = (targets, blocks) => {
  const references = [];
  const dictionaries = targets.map(t => t.broadcasts || {});
  for (const block of blocks) {
    if (block.opcode === 'event_broadcast' || block.opcode === 'event_broadcastandwait') {
      const input = block.inputs && block.inputs.BROADCAST_INPUT;
      const menu = input && input[1];
      if (!Array.isArray(menu) || menu[0] !== 11) return false;
      references.push([menu, 1, 2]);
    } else if (block.opcode === 'event_whenbroadcastreceived' || block.opcode === 'event_broadcast_menu') {
      const field = block.fields && block.fields.BROADCAST_OPTION;
      if (!field) return false;
      references.push([field, 0, 1]);
    }
  }
  const ids = new Map();
  const names = new Map();
  const reserved = new Set(targets.flatMap(t => [...Object.keys(t.variables || {}), ...Object.keys(t.lists || {})]));
  let next = 0;
  for (const dict of dictionaries) {
    for (const [id, name] of Object.entries(dict)) {
      if (!name || ids.has(id)) return false;
      const upper = name.toUpperCase();
      if (!names.has(upper)) names.set(upper, 'b' + names.size);
      let slot;
      do { slot = 'm' + next++; } while (reserved.has(slot));
      ids.set(id, [slot, names.get(upper), upper]);
    }
  }
  if (!references.every(([a, n, id]) => ids.has(a[id]) && ids.get(a[id])[2] === String(a[n]).toUpperCase())) {
    return false;
  }
  for (const [a, n, id] of references) {
    const [slot, name] = ids.get(a[id]);
    a[n] = name;
    a[id] = slot;
  }
  targets.forEach((t, i) => {
    t.broadcasts = {};
    for (const id of Object.keys(dictionaries[i])) {
      const [slot, name] = ids.get(id);
      t.broadcasts[slot] = name;
    }
  });
  return true;
};

// Called on a private copy before sb3.deserialize expands compressed blocks.
export const prepareState = (project, options, report) => {
  const targets = project.targets;
  if (!Array.isArray(targets) || !targets.length || !targets[0].isStage) {
    throw new Error('ZeroBreach requires a Scratch 3 project with a stage.');
  }
  const blocks = targets.flatMap(t => Object.values(t.blocks || {}));
  const monitors = project.monitors || [];
  const watched = new Set(monitors.map(m => m.id));
  const dynamic = customAccess(project, options, blocks);
  const analysis = analyzeReferences(targets, monitors);
  const unknownProperty = dynamic || analysis.unknownProperty;
  const opaque = unknownProperty || [project, ...targets].some(t =>
    t.extensionStorage && Object.keys(t.extensionStorage).length);
  const reflective = opaque || analysis.reflective;
  const properties = analysis.variableNames;
  for (const block of blocks) {
    if (/^data_(show|hide)(variable|list)$/.test(block.opcode)) {
      const fields = block.fields || {};
      const field = fields.VARIABLE || fields.LIST;
      if (field) watched.add(field[1]);
    }
  }
  report.dynamicNames = reflective;
  report.customAccess = opaque;
  report.dynamicAssets = 0;
  report.removedAssets = 0;
  report.hiddenNames = 0;
  report.externalContent = !!(options.custom.js || options.custom.css || options.app.icon ||
    options.loadingScreen.image || options.cursor.custom || options.extensions.length ||
    Object.keys(project.extensionURLs || {}).length);
  report.staticBroadcasts = !dynamic && compactBroadcasts(targets, blocks);
  const state = {
    projectVersion: 3,
    targets: targets.map(snapshot),
    monitors: monitors.map(m => ({
      ...pick(m, 'id mode opcode params spriteName width height x y visible sliderMin sliderMax isDiscrete'),
      value: m.opcode === 'data_listcontents' ? [] : 0
    })),
    extensions: (project.extensions || []).slice(),
    extensionURLs: {...project.extensionURLs},
    extensionStorage: project.extensionStorage,
    customFonts: (project.customFonts || []).map(font => pick(font, 'system family fallback md5ext'))
  };
  if (!opaque && options.compiler.zeroOptimize !== false) trimResources(state, analysis, report);
  // IDs must be unique across the stage and sprites. Preserve public IDs, even
  // if the corresponding variable has no direct reference in a compiled script.
  const reserved = new Set(properties);
  for (const t of targets) {
    for (const dict of [t.variables, t.lists, t.broadcasts]) {
      for (const [id, data] of Object.entries(dict || {})) {
        reserved.add(id);
        if (Array.isArray(data)) reserved.add(data[0]);
      }
    }
  }
  let next = 0;
  const maps = targets.map((target, i) => {
    const slots = new Map();
    for (const kind of ['variables', 'lists']) {
      for (const [id, data] of Object.entries(target[kind] || {})) {
        // sb3.deserialize normalizes both the definitions and the block IDs
        // before the IR generator sees them. Use the same ID in our lookup.
        const runtimeId = StringUtil.replaceUnsafeChars(id);
        const visible = opaque || analysis.uses[i].properties.has(data[0]) || analysis.dynamicProperties.has(data[0]) ||
          watched.has(id) || watched.has(runtimeId) || data[2] || String(data[0]).startsWith('☁');
        if (visible) {
          state.targets[i][kind][id] = data;
          report.publicVariables++;
        } else {
          let slot;
          do { slot = 'v' + next++; } while (reserved.has(slot));
          slots.set(runtimeId, {slot, kind, data});
        }
      }
    }
    return slots;
  });
  const slotFor = (index, variable) => {
    const owner = variable.scope === 'target' ? index : 0;
    const entry = maps[owner].get(variable.id);
    if (!entry) return variable.id;
    const {slot, kind, data} = entry;
    const table = state.targets[owner][kind];
    if (!table[slot]) {
      table[slot] = [slot, data[1]];
      report.privateVariables++;
    }
    return slot;
  };
  const unreferenced = () => maps.reduce((n, map) => n + map.size, 0) - report.privateVariables;
  const constantFor = (index, variable) => {
    const owner = variable.scope === 'target' ? index : 0;
    if (opaque || variable.isCloud || analysis.unknownWrites || analysis.writes[owner].has(variable.id)) return;
    const slot = maps[owner].get(variable.id);
    if (!slot || slot.kind !== 'variables') return;
    const value = slot.data[1];
    if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  };
  const isPrivate = (index, variable) => !variable.isCloud &&
    maps[variable.scope === 'target' ? index : 0].has(variable.id);
  return {state, slotFor, unreferenced, constantFor, isPrivate, analysis};
};
