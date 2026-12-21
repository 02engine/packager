import StringUtil from 'scratch-vm/src/util/string-util';

const coreBlock = /^(?:(event|looks|sensing|control|operator|motion|procedures|argument|data|sound|math|colour)_|text$)/;
const builtins = new Set(['pen', 'music', 'videoSensing', 'text2speech', 'translate']);
const codeComments = target => Object.values(target.comments || {}).some(c =>
  ((c.text || '') + (c.extraText || '')).includes('#code'));
export const customAccess = (project, options, blocks) => !!(options.custom.js || options.extensions.length ||
  (project.extensions || []).some(id => !builtins.has(id)) ||
  blocks.some(b => b.opcode && !coreBlock.test(b.opcode) && !builtins.has(b.opcode.split('_')[0])) ||
  Object.keys(project.extensionURLs || {}).length || project.targets.some(codeComments));

// Standard SB3 compilation needs costume and sound names for numeric-string
// coercion, but never samples pixels, audio or fonts. Extensions can do more.
export const metadataOnly = (project, options) => !options.custom.js && !options.extensions.length &&
  !(project.extensions || []).length && !Object.keys(project.extensionURLs || {}).length &&
  !Object.keys(project.extensionStorage || {}).length && Array.isArray(project.targets) && project.targets.every(t =>
    !Object.keys(t.extensionStorage || {}).length && !codeComments(t) &&
    Object.values(t.blocks || {}).every(b => !b.opcode || coreBlock.test(b.opcode)));

// Walk the compressed graph before loading it into the compiler VM. Start at
// every event, including clone and broadcast handlers. Follow calls by local
// procedure code and keep the original insertion order for event registration.
// Only run on a private copy of a project with no extension-defined entry points.
export const pruneDisconnected = (target, runtime) => {
  const blocks = target.blocks;
  if (!blocks) return 0;
  const ids = Object.keys(blocks);
  const definitions = new Map();
  const pending = [];
  for (const id of ids) {
    const b = blocks[id];
    if (runtime.getIsHat(b.opcode)) pending.push(id);
    if (b.opcode === 'procedures_definition') {
      const prototype = b.inputs && b.inputs.custom_block;
      const inner = prototype && blocks[prototype[1]];
      const code = inner && inner.mutation && inner.mutation.proccode;
      if (typeof code !== 'string' || definitions.has(code)) return 0;
      definitions.set(code, id);
    }
  }
  const reachable = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (reachable.has(id)) continue;
    if (!Object.prototype.hasOwnProperty.call(blocks, id)) return 0;
    reachable.add(id);
    const b = blocks[id];
    if (b.next) pending.push(b.next);
    if (b.opcode === 'procedures_call') {
      const code = b.mutation && b.mutation.proccode;
      if (!definitions.has(code)) return 0;
      pending.push(definitions.get(code));
    }
    for (const input of Object.values(b.inputs || {})) {
      if (!Array.isArray(input)) return 0;
      if (typeof input[1] === 'string') pending.push(input[1]);
      if (typeof input[2] === 'string') pending.push(input[2]);
    }
  }
  for (const id of ids) if (!reachable.has(id)) delete blocks[id];
  return ids.length - reachable.size;
};

// Analyse SB3 inputs before the VM expands the compressed menu and literal
// representation. An active reporter (type 3) overrides its shadow menu.
const inputName = (target, block, key, menu, field) => {
  const input = block.inputs && block.inputs[key];
  const value = input && input[1];
  if (Array.isArray(value) && value[0] === 10 && typeof value[1] === 'string') return value[1];
  const child = typeof value === 'string' && target.blocks[value];
  if (child && child.opcode === menu && child.fields && child.fields[field]) {
    const name = child.fields[field][0];
    if (typeof name === 'string') return name;
  }
  return null;
};

const objectInputs = {
  motion_goto: ['TO', 'motion_goto_menu', 'TO'],
  motion_glideto: ['TO', 'motion_glideto_menu', 'TO'],
  motion_pointtowards: ['TOWARDS', 'motion_pointtowards_menu', 'TOWARDS'],
  control_create_clone_of: ['CLONE_OPTION', 'control_create_clone_of_menu', 'CLONE_OPTION'],
  sensing_distanceto: ['DISTANCETOMENU', 'sensing_distancetomenu', 'DISTANCETOMENU'],
  sensing_touchingobject: ['TOUCHINGOBJECTMENU', 'sensing_touchingobjectmenu', 'TOUCHINGOBJECTMENU'],
  sensing_of: ['OBJECT', 'sensing_of_object_menu', 'OBJECT']
};

const usage = () => ({
  named: false, allCostumes: false, nameRead: false, indexRead: false,
  allSounds: false, costumes: new Set(), sounds: new Set(), properties: new Set()
});

const costumeReporter = (use, kind) => {
  if (kind !== 'number') use.nameRead = true;
  if (kind !== 'name') use.indexRead = true;
};

export const analyzeReferences = (targets, monitors) => {
  const uses = targets.map(usage);
  const stage = uses[0];
  const named = new Map();
  const reserved = new Set();
  const writes = targets.map(() => new Set());
  const variableNames = new Set();
  const dynamicProperties = new Set();
  let unknownWrites = false;
  let reflective = false;
  let unknownProperty = false;
  let dynamicTargets = false;
  let sceneObservable = false;
  // The player moves a sprite to the front when dragging starts. Even a
  // different sprite moving by N layers can expose a removed decoration.
  let layerChanges = targets.some(t => t.draggable);
  targets.forEach((t, i) => {
    reserved.add(t.name);
    if (!t.isStage) {
      if (!named.has(t.name)) named.set(t.name, []);
      named.get(t.name).push(uses[i]);
    }
  });
  const every = uses.slice(1);
  const lookup = name => {
    if (name === null) {
      dynamicTargets = true;
      return [];
    }
    reserved.add(name);
    if (name === '_stage_') return [stage];
    return named.get(name) || [];
  };

  for (const monitor of monitors) {
    const affected = monitor.spriteName ? lookup(monitor.spriteName) :
      (monitor.opcode === 'looks_costumenumbername' ? uses : []);
    for (const u of affected) {
      if (monitor.spriteName) u.named = true;
      if (monitor.opcode === 'looks_costumenumbername') costumeReporter(u, (monitor.params || {}).NUMBER_NAME);
    }
    if (monitor.opcode === 'looks_backdropnumbername') costumeReporter(stage, (monitor.params || {}).NUMBER_NAME);
  }

  targets.forEach((t, i) => {
    const u = uses[i];
    for (const b of Object.values(t.blocks || {})) {
      const op = b.opcode;
      if (!op) continue;
      const fields = b.fields || {};
      if (/^(data_(setvariableto|changevariableby)|control_for_each)$/.test(op)) {
        const id = fields.VARIABLE && fields.VARIABLE[1];
        // IRGenerator checks the local table before the stage and falls back to
        // lookup by name when an imported block has a missing or outdated ID.
        if (id && Object.prototype.hasOwnProperty.call(t.variables || {}, id)) writes[i].add(StringUtil.replaceUnsafeChars(id));
        else if (id && Object.prototype.hasOwnProperty.call(targets[0].variables || {}, id)) writes[0].add(StringUtil.replaceUnsafeChars(id));
        else unknownWrites = true;
      }
      if (op === 'looks_gotofrontback' || op === 'looks_goforwardbackwardlayers' ||
          op === 'control_create_clone_of' || op === 'sensing_setdragmode') layerChanges = true;
      if (/^(event_when(thissprite|stage)clicked|event_whentouching|sensing_(touching|coloris)|pen_|videoSensing_)/.test(op)) {
        sceneObservable = true;
      }
      if (/^event_(whentouching|touching)/.test(op)) dynamicTargets = true;
      if (Object.prototype.hasOwnProperty.call(objectInputs, op)) {
        const name = inputName(t, b, ...objectInputs[op]);
        const affected = lookup(name);
        for (const other of affected) other.named = true;
        if (op === 'sensing_of') {
          reflective = true;
          const property = fields.PROPERTY && fields.PROPERTY[0];
          if (typeof property !== 'string' || (b.inputs && b.inputs.PROPERTY)) {
            unknownProperty = true;
          } else {
            variableNames.add(property);
            if (name === null) dynamicProperties.add(property);
            for (const other of affected) {
              other.properties.add(property);
              if (property === 'costume name' || property === 'backdrop name') other.nameRead = true;
              if (['costume #', 'backdrop #', 'background #'].includes(property)) other.indexRead = true;
            }
          }
        }
      }
      if (/^looks_(costume|backdrop)numbername$/.test(op)) {
        costumeReporter(op === 'looks_costumenumbername' ? u : stage, fields.NUMBER_NAME && fields.NUMBER_NAME[0]);
      }
      if (op === 'looks_nextcostume') u.allCostumes = true;
      if (op === 'looks_nextbackdrop') stage.allCostumes = true;
      if (op === 'event_whenbackdropswitchesto') stage.nameRead = true;
      if (/^looks_switch(costume|backdrop)to/.test(op)) {
        const backdrop = op.startsWith('looks_switchbackdrop');
        const key = backdrop ? 'BACKDROP' : 'COSTUME';
        const owner = backdrop ? stage : u;
        const name = inputName(t, b, key, backdrop ? 'looks_backdrops' : 'looks_costume', key);
        if (!name || !isNaN(Number(name)) || /^(next|previous|random) (costume|backdrop)$/.test(name)) {
          owner.allCostumes = true;
        } else {
          owner.costumes.add(name);
        }
      }
      if (op === 'sound_play' || op === 'sound_playuntildone') {
        const name = inputName(t, b, 'SOUND_MENU', 'sound_sounds_menu', 'SOUND_MENU');
        if (!name || !isNaN(parseInt(name, 10))) u.allSounds = true;
        else u.sounds.add(name);
      }
      if (/^data_(show|hide)(variable|list)$/.test(op)) u.named = true;
    }
  });
  if (dynamicTargets) for (const use of every) use.named = true;
  if (dynamicProperties.size) {
    for (const use of uses) {
      if (dynamicProperties.has('costume name') || dynamicProperties.has('backdrop name')) use.nameRead = true;
      if (['costume #', 'backdrop #', 'background #'].some(p => dynamicProperties.has(p))) use.indexRead = true;
    }
  }
  return {
    uses, reserved, writes, unknownWrites, variableNames, dynamicProperties, reflective,
    unknownProperty, sceneObservable, layerChanges
  };
};

const uniqueNames = items => items.every(c => typeof c.name === 'string' && c.name.length) &&
  new Set(items.map(c => c.name)).size === items.length;

export const trimResources = (state, analysis, report) => {
  const {uses, reserved} = analysis;
  let next = 1;
  state.targets.forEach((t, i) => {
    const u = uses[i];
    if (!t.isStage && !u.named) {
      while (reserved.has('r' + next)) next++;
      t.name = 'r' + next++;
      report.hiddenNames++;
    }
    const initial = t.costumes[t.currentCostume];
    if (!u.allCostumes && initial && uniqueNames(t.costumes)) {
      const before = t.costumes.length;
      // Name switches survive removal of intermediate frames. Number reporters
      // require stable indices, so only an unobservable suffix can be dropped.
      let last = t.currentCostume;
      const selected = t.costumes.filter((c, k) => {
        if (c !== initial && !u.costumes.has(c.name)) return false;
        last = Math.max(last, k);
        return true;
      });
      t.costumes = u.indexRead ? t.costumes.slice(0, last + 1) : selected;
      t.currentCostume = t.costumes.indexOf(initial);
      report.removedAssets += before - t.costumes.length;
    }
    if (!u.allCostumes && !u.nameRead && !u.costumes.size) {
      t.costumes.forEach((c, j) => {
        c.name = 'c' + j;
        report.hiddenNames++;
      });
    }
    if (!u.allSounds && uniqueNames(t.sounds)) {
      const before = t.sounds.length;
      t.sounds = t.sounds.filter(s => u.sounds.has(s.name));
      report.removedAssets += before - t.sounds.length;
    }
    if (u.allCostumes || u.allSounds) report.dynamicAssets++;
  });
};
