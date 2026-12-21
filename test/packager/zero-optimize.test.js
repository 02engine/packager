import {webcrypto, randomBytes} from 'crypto';
import fs from 'fs';
import path from 'path';
import JSZip from '@turbowarp/jszip';
import {PNG} from 'pngjs';
import VM from 'scratch-vm';
import Storage from '@turbowarp/scratch-storage';
import {InputOpcode as I, InputType} from 'scratch-vm/src/compiler/enums';
import {IntermediateInput} from 'scratch-vm/src/compiler/intermediate';
import Packager from '../../src/packager/packager';
import {prepareState} from '../../src/packager/zero/state';
import {metadataOnly, pruneDisconnected} from '../../src/packager/zero/references';
import {bakeScene} from '../../src/packager/zero/scene';
import {indexAssets, writeAssets} from '../../src/packager/zero/assets';
import {compileRelease} from '../../src/packager/zero/compiler';
import {fold} from '../../src/packager/zero/fold';
import MathKernels from '../../src/packager/zero/kernels';
import {inlinePayload} from '../../src/packager/zero/inline';
import {encode} from '../../src/packager/base85';
import encodeBigString from '../../src/packager/encode-big-string';
import {openContainer} from '../../src/common/zero-container';
import loadRelease from '../../src/common/zero-runtime';

const originalCrypto = global.crypto;
beforeAll(() => { if (!global.crypto) global.crypto = webcrypto; });
afterAll(() => { if (!originalCrypto) delete global.crypto; });
const noop = () => {};
const makeStage = () => ({name: 'Stage', isStage: true, blocks: {}, currentCostume: 0, layerOrder: 0});
const makeSprite = i => ({
  name: 'Enemy' + i, layerOrder: i, currentCostume: 0, blocks: {}, sounds: [{name: 'Hit'}, {name: 'Miss'}],
  costumes: [{name: 'Idle'}, {name: 'Walk'}, {name: 'Run'}], variables: {['n' + i]: ['Speed', i]}
});
const prepare = (targets, monitors = []) => {
  const report = {privateVariables: 0, publicVariables: 0};
  return {...prepareState({targets, monitors}, Packager.DEFAULT_OPTIONS(), report), report};
};

test('one static property query no longer disables pruning for 50 sprites', () => {
  const stage = makeStage();
  stage.blocks.read = {opcode: 'sensing_of', fields: {PROPERTY: ['x position']}, inputs: {OBJECT: [1, 'menu']}};
  stage.blocks.menu = {opcode: 'sensing_of_object_menu', fields: {OBJECT: ['Enemy1']}};
  const targets = [stage, ...Array.from({length: 50}, (_, i) => makeSprite(i + 1))];
  const {state, report} = prepare(targets);
  expect(state.targets.flatMap(t => t.costumes)).toHaveLength(50);
  expect(state.targets[1].name).toBe('Enemy1');
  expect(state.targets[2].name).not.toBe('Enemy2');
  expect(report.removedAssets).toBe(200);
  stage.blocks.read.fields.PROPERTY = ['Speed'];
  const result = prepare(targets);
  expect(result.state.targets[1].variables.n1).toEqual(['Speed', 1]);
  expect(result.state.targets[2].variables).toEqual({});
  stage.blocks.read.inputs.OBJECT = [3, 'expression', 'menu'];
  const dynamic = prepare(targets);
  expect(dynamic.state.targets[2].variables.n2).toEqual(['Speed', 2]);
  expect(dynamic.state.targets[2].name).toBe('Enemy2');
  expect(dynamic.state.targets[2].costumes).toHaveLength(1);
});

test('static menus select named assets while numeric, computed and monitored indices preserve order', () => {
  const sprite = makeSprite(1);
  sprite.currentCostume = 2;
  sprite.blocks = {
    change: {opcode: 'looks_switchcostumeto', inputs: {COSTUME: [1, 'choice']}},
    choice: {opcode: 'looks_costume', fields: {COSTUME: ['Idle']}},
    play: {opcode: 'sound_playuntildone', inputs: {SOUND_MENU: [1, 'sound']}},
    sound: {opcode: 'sound_sounds_menu', fields: {SOUND_MENU: ['Hit']}}
  };
  const targets = [makeStage(), sprite];
  const reduced = prepare(targets).state.targets[1];
  expect(reduced.costumes.map(c => c.name)).toEqual(['Idle', 'Run']);
  expect(reduced.currentCostume).toBe(1);
  expect(reduced.sounds).toEqual([{name: 'Hit'}]);
  const monitor = {opcode: 'looks_costumenumbername', params: {NUMBER_NAME: 'number'}, spriteName: sprite.name};
  expect(prepare(targets, [monitor]).state.targets[1].costumes).toEqual(sprite.costumes);
  sprite.blocks.change.inputs.COSTUME = [3, 'dynamicName', 'choice'];
  sprite.blocks.play.inputs.SOUND_MENU = [1, [10, '2']];
  const dynamic = prepare(targets).state.targets[1];
  expect(dynamic.costumes).toEqual(sprite.costumes);
  expect(dynamic.sounds).toEqual(sprite.sounds);
});

test('constant reads honor local scope, stage writes, monitors and VM name fallback', () => {
  const stage = makeStage();
  stage.variables = {shared: ['shared', 5], read: ['read', 7]};
  const sprite = makeSprite(1);
  const other = makeSprite(2);
  other.variables = {n1: ['Speed', 9]};
  sprite.blocks = {
    write: {opcode: 'data_setvariableto', fields: {VARIABLE: ['shared', 'shared']}},
    local: {opcode: 'control_for_each', fields: {VARIABLE: ['Speed', 'n1']}}
  };
  const targets = [stage, sprite, other];
  const {constantFor} = prepare(targets);
  expect(constantFor(0, {id: 'shared', scope: 'target'})).toBeUndefined();
  expect(constantFor(1, {id: 'n1', scope: 'target'})).toBeUndefined();
  expect(constantFor(2, {id: 'n1', scope: 'target'})).toBe(9);
  const read = {id: 'read', scope: 'stage'};
  expect(constantFor(1, read)).toBe(7);
  expect(prepare(targets, [{id: 'read'}]).constantFor(1, read)).toBeUndefined();
  sprite.blocks.write.fields.VARIABLE = ['read', 'outdated'];
  expect(prepare(targets).constantFor(1, read)).toBeUndefined();
});

test('the reachability pass follows recursive procedure calls, branches and shadows without reordering hats', () => {
  const runtime = {getIsHat: op => op === 'event_whenflagclicked'};
  const call = {opcode: 'procedures_call', mutation: {proccode: 'loop'}};
  const target = {blocks: {
    flag2: {opcode: 'event_whenflagclicked', next: 'call'},
    call,
    unknown: {opcode: 'sound_play'},
    def: {opcode: 'procedures_definition', next: 'check', inputs: {custom_block: [1, 'proto']}},
    proto: {opcode: 'procedures_prototype', mutation: {proccode: 'loop'}},
    check: {opcode: 'control_if', inputs: {CONDITION: [3, 'test', 'shadow'], SUBSTACK: [2, 'recur']}},
    recur: call,
    test: {opcode: 'operator_equals'},
    shadow: {opcode: 'text'},
    flag1: {opcode: 'event_whenflagclicked'}
  }};
  expect(pruneDisconnected(target, runtime)).toBe(1);
  expect(Object.keys(target.blocks)).toEqual(['flag2', 'call', 'def', 'proto', 'check', 'recur', 'test', 'shadow', 'flag1']);
  const project = {targets: [target]};
  expect(metadataOnly(project, Packager.DEFAULT_OPTIONS())).toBe(true);
  project.extensions = ['pen'];
  expect(metadataOnly(project, Packager.DEFAULT_OPTIONS())).toBe(false);
});

test('shared references never inflate physical file savings', async () => {
  const zip = new JSZip();
  zip.file('only.png', new Uint8Array(65536));
  const state = {customFonts: [], targets: Array.from({length: 10}, () => ({
    costumes: [{md5ext: 'only.png', dataFormat: 'png'}], sounds: []
  }))};
  const report = {};
  await writeAssets(zip, {add: noop}, state, report, noop, true);
  expect(report).toMatchObject({assets: 1, assetReferences: 10, sharedReferenceBytes: 589824,
    assetInputBytes: 65536, assetOutputBytes: 65536, deduplicatedBytes: 0, metadataBytes: 0});
});

test.each([1, 3, 4, 65535, 65536, 65537, 262151])('segmented HTML is byte-identical at size %d', n => {
  const input = randomBytes(n);
  const parts = [input.subarray(0, 1), input.subarray(1, 24), input.subarray(24, 1345), input.subarray(1345)];
  const section = inlinePayload(parts);
  let expected = '';
  for (let i = 0; i < n; i += 65536) {
    const chunk = input.subarray(i, i + 65536);
    expected += '<script type="application/x-o2-project-chunk" data-size="' + chunk.length + '">' +
      encode(chunk) + '</script>\n';
  }
  expect(new TextDecoder().decode(encodeBigString`${section}`)).toEqual(expected);
});

const input = (op, inputs, type = InputType.NUMBER) => new IntermediateInput(op, type, inputs);
const number = value => input(I.CONSTANT, {value});
const string = value => input(I.CONSTANT, {value}, InputType.STRING);
const unary = (op, value) => input(op, {value});
test('pure folding handles Scratch modulo, Unicode and booleans without evaluating runtime inputs', () => {
  expect(fold(input(I.OP_MOD, {left: number(-3), right: number(2)}), noop)).toBe(1);
  expect(fold(input(I.OP_LENGTH, {string: string('🌱')}), noop)).toBe(2);
  expect(fold(input(I.OP_CONTAINS, {string: string('Hello'), contains: string('L')}), noop)).toBe(true);
  expect(fold(input(I.OP_LETTER_OF, {string: string('cat'), letter: number(2)}), noop)).toBe('a');
  expect(fold(input(I.OP_NOT, {operand: input(I.CAST_BOOLEAN, {target: string('false')})}), noop)).toBe(true);
  expect(fold(input(I.OP_RANDOM, {low: number(1), high: number(3)}), noop)).toBeUndefined();
  expect(fold(input(I.OP_DIVIDE, {left: number(1), right: number(0)}), noop)).toBeUndefined();
  expect(fold(input(I.OP_ADD, {left: input(I.PROCEDURE_ARGUMENT, {index: 0}), right: number(2)}),
    noop, [8])).toBe(10);
});

test('numeric Wasm module supports a pure chain with sqrt, floor, abs and ceil', async () => {
  const kernels = new MathKernels();
  const leaf = input(I.VAR_GET, {variable: {id: 'x'}});
  const root = unary(I.OP_CEILING, unary(I.OP_SQRT, unary(I.OP_ABS,
    unary(I.OP_FLOOR, input(I.OP_SUBTRACT, {left: leaf, right: number(5)})))));
  expect(kernels.emit(root, () => 'x', src => src)).toBeTruthy();
  const {instance} = await WebAssembly.instantiate(kernels.encode());
  for (const x of [-2.5, -0, 0.5, 8, 16, 200]) {
    expect(instance.exports[0](0, x)).toBe(Math.ceil(Math.sqrt(Math.abs(Math.floor(x - 5)))));
  }
});

const withVM = async fn => {
  const vm = new VM();
  vm.attachStorage(new Storage());
  try {
    return await fn(vm);
  } finally {
    vm.quit();
  }
};

const fixture = async () => {
  const archive = await JSZip.loadAsync(fs.readFileSync(path.join(__dirname, 'projects/zero-procedures.sb3')));
  const project = JSON.parse(await archive.file('project.json').async('string'));
  const [stage, actor] = project.targets;
  stage.blocks = {};
  stage.broadcasts = {};
  stage.variables = {};
  actor.blocks = {};
  const other = JSON.parse(JSON.stringify(actor));
  Object.assign(other, {id: 'other', name: 'Other', layerOrder: 2, x: 86});
  project.targets.push(other);
  return {project, archive};
};
const build = async ({project, archive}, overrides = {}) => {
  const opts = Packager.DEFAULT_OPTIONS();
  Object.assign(opts.compiler, overrides);
  const result = await withVM(vm => compileRelease(vm, JSON.parse(JSON.stringify(project)), archive, opts, noop, noop));
  const reader = await openContainer(result.bytes, result.keyBytes);
  const {state} = JSON.parse(await reader.file('state.json').async('string'));
  return {...result, state, reader};
};

test('standard projects skip compile-time media decoding and trim references from disconnected stacks', async () => {
  const sample = await fixture();
  const actor = sample.project.targets[1];
  actor.blocks = {loose: {opcode: 'looks_nextcostume', topLevel: true, inputs: {}, fields: {}}};
  actor.costumes.push({...actor.costumes[0], name: 'dormant', md5ext: 'unused.svg', assetId: 'unused'});
  const requests = [];
  const opts = Packager.DEFAULT_OPTIONS();
  opts.compiler.zeroBake = false;
  const {report} = await withVM(vm => {
    const request = vm.runtime.wrapAssetRequest.bind(vm.runtime);
    vm.runtime.wrapAssetRequest = callback => {
      requests.push(true);
      return request(callback);
    };
    return compileRelease(vm, sample.project, sample.archive, opts, noop, noop);
  });
  expect(requests).toEqual([]);
  expect(report).toMatchObject({metadataOnly: true, disconnectedBlocks: 1, removedAssets: 1, assets: 2});
});

test('VM-normalized variable IDs keep their original binding for reads and writes', async () => {
  const sample = await fixture();
  const stage = sample.project.targets[0];
  stage.variables = {'a&b': ['count', 18]};
  stage.blocks = {
    hat: {opcode: 'event_whenflagclicked', next: 'step', inputs: {}, fields: {}, topLevel: true},
    step: {opcode: 'data_changevariableby', parent: 'hat', fields: {VARIABLE: ['count', 'a&b']},
      inputs: {VALUE: [1, [4, '3']]}}
  };
  const {report, bytes, keyBytes} = await build(sample);
  expect(report.privateVariables).toBe(1);
  await withVM(async vm => {
    await loadRelease(vm, bytes, keyBytes);
    vm.greenFlag();
    vm.runtime._step();
    expect(Object.values(vm.runtime.getTargetForStage().variables)[0].value).toBe(21);
  });
});

test('private propagation, branch pruning and zero-trip loops preserve VM results and mutable reads', async () => {
  const sample = await fixture();
  const stage = sample.project.targets[0];
  stage.variables = {fixed: ['fixed', 6], x: ['x', 0], y: ['y', 0], result: ['result', 0]};
  const ref = id => [3, [12, id, id], [10, '']];
  const num = n => [1, [4, String(n)]];
  const set = (id, value, parent, next = null) => ({
    opcode: 'data_setvariableto', parent, next, fields: {VARIABLE: [id, id]}, inputs: {VALUE: value}
  });
  stage.blocks = {
    start: {opcode: 'event_whenflagclicked', topLevel: true, next: 'first', fields: {}, inputs: {}},
    first: set('x', ref('fixed'), 'start', 'copy'),
    copy: set('y', [2, 'add'], 'first', 'overwrite'),
    add: {opcode: 'operator_add', parent: 'copy', inputs: {NUM1: ref('x'), NUM2: num(3)}, fields: {}},
    overwrite: set('x', num(4), 'copy', 'check'),
    check: {opcode: 'control_if_else', parent: 'overwrite', next: 'skip', fields: {},
      inputs: {CONDITION: [2, 'test'], SUBSTACK: [2, 'yes'], SUBSTACK2: [2, 'no']}},
    test: {opcode: 'operator_gt', parent: 'check', inputs: {OPERAND1: ref('y'), OPERAND2: ref('x')}, fields: {}},
    yes: set('result', ref('y'), 'check'),
    no: set('result', num(-1), 'check'),
    skip: {opcode: 'control_repeat', parent: 'check', fields: {}, inputs: {TIMES: num(0.25), SUBSTACK: [2, 'bad']}},
    bad: set('result', num(-2), 'skip')
  };
  for (const enabled of [true, false]) {
    const {report, bytes, keyBytes} = await build(sample, {zeroPrecompute: enabled});
    expect(report.eliminatedStores).toBe(enabled ? 1 : 0);
    expect(report.removedBranches).toBe(enabled ? 2 : 0);
    expect(report.removedVariables).toBe(enabled ? 1 : 0);
    await withVM(async vm => {
      await loadRelease(vm, bytes, keyBytes);
      vm.greenFlag();
      for (let i = 0; i < 4; i++) vm.runtime._step();
      const values = Object.values(vm.runtime.getTargetForStage().variables).map(v => Number(v.value));
      expect(values.sort()).toEqual(enabled ? [4, 9, 9] : [4, 6, 9, 9]);
    });
  }
  stage.blocks.copy.inputs.VALUE = [2, 'random'];
  stage.blocks.random = {opcode: 'operator_random', parent: 'copy', fields: {}, inputs: {FROM: num(1), TO: num(10)}};
  const {report} = await build(sample);
  expect(report.eliminatedStores).toBe(0);
  expect(report.removedBranches).toBe(1);
});

test('static SVG layers bake and preserve registration of later scripted targets', async () => {
  const sample = await fixture();
  const actor = sample.project.targets[1];
  sample.project.targets.push({...actor, id: 'animated', name: 'Moving', layerOrder: 3, x: 10, blocks: {
    start: {opcode: 'event_whenflagclicked', next: 'step', topLevel: true, fields: {}, inputs: {}},
    step: {opcode: 'motion_changexby', next: null, parent: 'start', fields: {}, inputs: {DX: [1, [4, '6']]}}
  }});
  const {report, state, bytes, keyBytes, reader} = await build(sample);
  expect(report).toMatchObject({bakedLayers: 1, mergedSprites: 1, scripts: 1});
  expect(state.targets).toHaveLength(3);
  const asset = state.targets[1].costumes[0];
  expect(await reader.file(asset.md5ext).async('string')).toContain('viewBox="0 0 166 80"');
  await withVM(async vm => {
    await loadRelease(vm, bytes, keyBytes);
    vm.greenFlag();
    vm.runtime._step();
    expect(vm.runtime.targets[2].x).toBe(16);
  });
  expect((await build(sample, {zeroBake: false})).state.targets).toHaveLength(4);
  sample.project.targets[0].blocks = {click: {opcode: 'event_whenstageclicked', topLevel: true, inputs: {}, fields: {}}};
  expect((await build(sample)).state.targets).toHaveLength(4);
});

test('odd merged bounds use whole sprite coordinates and preserve the original top left', async () => {
  const sample = await fixture();
  Object.assign(sample.project.targets[1], {x: -36});
  Object.assign(sample.project.targets[2], {x: 45, y: 7});
  const result = await build(sample);
  expect(result.report.mergedSprites).toBe(1);
  const merged = result.state.targets[1];
  const costume = merged.costumes[0];
  expect(Number.isInteger(merged.x)).toBe(true);
  expect(Number.isInteger(merged.y)).toBe(true);
  expect(merged.x - costume.rotationCenterX).toBe(-76);
  expect(-merged.y - costume.rotationCenterY).toBe(-47);
  sample.project.targets[2].x = 45.5;
  expect((await build(sample)).report.mergedSprites).toBe(0);
  sample.project.targets[2].x = 35;
  expect((await build(sample)).report).toMatchObject({mergedSprites: 0, svgSeparations: 1});
});

test('pane order, script binding and draw order survive two batches separated by an active sprite', async () => {
  const sample = await fixture();
  const [stage, actor] = sample.project.targets;
  const layer = (order, x, y) => ({
    ...actor, id: 'target' + order, name: 'Layer' + order, x, y, layerOrder: order
  });
  const moving = layer(3, 10, 0);
  moving.blocks = {
    hat: {opcode: 'event_whenflagclicked', topLevel: true, fields: {}, inputs: {}, next: 'step'},
    step: {opcode: 'motion_changexby', parent: 'hat', fields: {}, inputs: {DX: [1, [4, '7']]}}
  };
  sample.project.targets = [stage, layer(5, 41, 30), layer(2, 41, -30), moving, layer(4, -41, 30), layer(1, -41, -30)];
  const {report, state, bytes, keyBytes} = await build(sample);
  expect(report).toMatchObject({bakedLayers: 2, mergedSprites: 2, scripts: 1});
  expect(state.targets.map(t => t.layerOrder)).toEqual([0, 3, 4, 1]);
  await withVM(async vm => {
    await loadRelease(vm, bytes, keyBytes);
    vm.greenFlag();
    vm.runtime._step();
    const targets = vm.runtime.targets;
    expect(targets[1].x).toBe(17);
    expect(vm.runtime.executableTargets.map(t => targets.indexOf(t))).toEqual([0, 3, 1, 2]);
  });
  moving.blocks.step = {opcode: 'looks_goforwardbackwardlayers', parent: 'hat',
    fields: {FORWARD_BACKWARD: ['forward']}, inputs: {NUM: [1, [4, '1']]}};
  const dynamic = await build(sample);
  expect(dynamic.report).toMatchObject({mergedSprites: 0, bakeSkippedReason: 'dynamicLayers'});
  expect(dynamic.state.targets.map(t => t.layerOrder)).toEqual([0, 5, 2, 3, 4, 1]);
});

test('layer barriers include hidden sprites, gaps, ambiguous order, dragging, clones and layer commands', async () => {
  const {project, archive} = await fixture();
  const [stage, actor, other] = project.targets;
  const options = Packager.DEFAULT_OPTIONS();
  const verify = async (sprites, reason) => {
    const {state, analysis, report} = prepare([stage, ...sprites]);
    const groups = state.targets.map(() => ({events: []}));
    await bakeScene(state, groups, analysis, indexAssets(archive), options, report, noop);
    expect(report.mergedSprites).toBe(0);
    expect(report.bakeSkippedReason).toBe(reason);
    expect(state.targets).toHaveLength(sprites.length + 1);
    expect(groups).toHaveLength(sprites.length + 1);
  };
  await verify([actor, {...other, layerOrder: 3}], null);
  await verify([actor, {...other, layerOrder: 3}, {...other, name: 'gap', visible: false}], null);
  for (const layerOrder of [undefined, 1, -1, 2.5]) await verify([actor, {...other, layerOrder}], 'invalidOrder');
  await verify([actor, {...other, draggable: true}], 'dynamicLayers');
  for (const opcode of ['looks_gotofrontback', 'looks_goforwardbackwardlayers', 'control_create_clone_of', 'sensing_setdragmode']) {
    stage.blocks = {b: {opcode}};
    await verify([actor, other], 'dynamicLayers');
  }
  stage.blocks = {};
  const name = actor.costumes[0].md5ext;
  for (const body of [
    '<rect width="80" height="80" fill="red"/>',
    '<g transform="translate(-8 0)"><rect x="8" y="8" width="64" height="64"/></g>',
    '<path d="M10 10 Q 80 80 46 50" fill="red"/>'
  ]) {
    archive.file(name, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80">' + body + '</svg>');
    await verify([actor, other], null);
  }
});

test('binary-alpha PNG baking preserves pixel order and colors, skipping translucent sources', async () => {
  const sample = await fixture();
  const image = (color, alpha) => {
    const data = Buffer.alloc(16 * 16 * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i + color] = 255;
      data[i + 3] = alpha;
    }
    return PNG.sync.write({width: 16, height: 16, data});
  };
  sample.project.targets.slice(1).forEach((actor, j) => {
    actor.x = 6 * j;
    actor.costumes = [{assetId: 'pic' + j, md5ext: 'pic' + j + '.png', dataFormat: 'png', name: 'pixel',
      bitmapResolution: 2, rotationCenterX: 8, rotationCenterY: 8}];
    sample.archive.file('pic' + j + '.png', image(j, 255));
  });
  const {report, state, reader} = await build(sample);
  expect(report.mergedSprites).toBe(1);
  const asset = state.targets[1].costumes[0];
  const result = PNG.sync.read(Buffer.from(await reader.file(asset.md5ext).async('uint8array')));
  expect(result.width).toBe(28);
  expect([...result.data.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
  expect([...result.data.subarray(48, 52)]).toEqual([0, 255, 0, 255]);
  sample.project.targets[1].layerOrder = 2;
  sample.project.targets[2].layerOrder = 1;
  const reversed = await build(sample);
  const name = reversed.state.targets[1].costumes[0].md5ext;
  const pixels = PNG.sync.read(Buffer.from(await reversed.reader.file(name).async('uint8array'))).data;
  expect([...pixels.subarray(48, 52)]).toEqual([255, 0, 0, 255]);
  expect([...pixels.subarray(96, 100)]).toEqual([0, 255, 0, 255]);
  sample.archive.file('pic1.png', image(1, 120));
  expect((await build(sample)).report.mergedSprites).toBe(0);
});
