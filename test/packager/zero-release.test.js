import fs from 'fs';
import path from 'path';
import VM from 'scratch-vm';
import Storage from '@turbowarp/scratch-storage';
import JSZip from '@turbowarp/jszip';
import Packager from '../../src/packager/packager';
import {setAdapter} from '../../src/packager/adapter';
import {downloadProject} from '../../src/packager/download-project';
import {compileRelease} from '../../src/packager/zero/compiler';
import {prepareState} from '../../src/packager/zero/state';
import {writeAssets} from '../../src/packager/zero/assets';
import {openContainer, deriveKeyFromContainer} from '../../src/common/zero-container';
import loadRelease from '../../src/common/zero-runtime';

const sample = fs.readFileSync(path.join(__dirname, 'projects/zero-release.sb3'));
const withVM = async fn => {
  const vm = new VM();
  vm.attachStorage(new Storage());
  try {
    return await fn(vm);
  } finally {
    vm.quit();
  }
};
const run = vm => {
  vm.setTurboMode(true);
  vm.greenFlag();
  for (let i = 0; i < 500 && vm.runtime.threads.length; i++) vm.runtime._step();
  expect(vm.runtime.threads).toHaveLength(0);
  return Object.values(vm.runtime.getTargetForStage().variables).filter(v => !v.type).map(v => v.value).sort((a, b) => a - b);
};
const release = async data => {
  const project = await downloadProject(data);
  const archive = await JSZip.loadAsync(project.arrayBuffer);
  const json = JSON.parse(await archive.file('project.json').async('string'));
  return withVM(vm => compileRelease(vm, json, archive, Packager.DEFAULT_OPTIONS(), () => {}, () => {}));
};

const packageSample = async (target, release = true, compiledProject = false, dsSuperEncryption = false) => {
  const packager = new Packager();
  packager.project = await downloadProject(sample);
  packager.options.target = target;
  Object.assign(packager.options.compiler, {enabled: false, compiledProject, zeroBreach: release, dsSuperEncryption});
  packager.loadResources = async () => { packager.script = ''; };
  const result = await packager.package();
  return {
    ...result, report: packager.releaseReport, keyBytes: packager._releaseKey,
    seed: packager._releaseSeed, dsConfig: packager._dsConfig
  };
};

beforeAll(() => {
  setAdapter({});
  if (!global.crypto) global.crypto = require('crypto').webcrypto;
  global.__ZERO_RUNTIME_SOURCE__ = fs.readFileSync(path.join(__dirname, '../../src/common/zero-runtime.js'), 'utf8');
  global.__ZERO_CONTAINER_SOURCE__ = fs.readFileSync(path.join(__dirname, '../../src/common/zero-container.js'), 'utf8');
});
afterAll(() => {
  setAdapter(null);
  delete global.__ZERO_RUNTIME_SOURCE__;
  delete global.__ZERO_CONTAINER_SOURCE__;
});

test('green flag, 10,000 iterations, native arithmetic, static broadcast and wait match the regular VM', async () => {
  const normal = await withVM(async vm => {
    await vm.loadProject(sample);
    return run(vm);
  });
  expect(normal).toEqual([10001, 80083]);
  const {data, report, keyBytes} = await packageSample('zip');
  expect(report).toMatchObject({version: 3, scripts: 2, privateVariables: 2, staticBroadcasts: true, kernels: 1});
  const output = await JSZip.loadAsync(data);
  expect(Object.keys(output.files).sort()).toEqual(['index.html', 'release.o2', 'script.js']);
  const bytes = await output.file('release.o2').async('uint8array');
  expect(Buffer.from(bytes).includes(keyBytes)).toBe(false);
  expect(Buffer.from(bytes).toString('latin1')).not.toMatch(/state\.json|program\.js|project\.json|<svg/);
  expect(await output.file('index.html').async('string')).toContain('new Uint8Array([' + keyBytes + '])');
  const archive = await openContainer(bytes, keyBytes);
  const manifest = await archive.file('state.json').async('string');
  const code = await archive.file('program.js').async('string');
  expect(manifest + code).not.toMatch(/Private |private_|factorySource|compiledTargets|topBlockId|"blocks"/);
  expect(archive.file('project.json')).toBeNull();
  expect(archive.file('math.wasm')).toBeTruthy();
  await withVM(async vm => {
    await loadRelease(vm, bytes, keyBytes);
    expect(run(vm)).toEqual(normal);
    expect(run(vm)).toEqual(normal);
  });
}, 30000);

test('HTML selects the v3 loader even if legacy compiler flags were off', async () => {
  const {data} = await packageSample('html');
  const html = new TextDecoder().decode(data);
  expect(html).toContain('await scaffolding.loadRelease(projectData, new Uint8Array(');
  expect(html).not.toContain('compiled-project.json');
  expect(html).not.toContain('Private Counter');
  expect(html).not.toContain('window.vm =');
  const boot = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  expect(() => new Function(boot)).not.toThrow();
});

test('HTML compiles once, retains segments until requested and keeps the source JSON intact', async () => {
  const pack = new Packager();
  pack.project = await downloadProject(sample);
  pack.options.target = 'html';
  pack.options.compiler.zeroBreach = true;
  pack.loadResources = async () => { pack.script = ''; };
  const original = JSON.stringify(await pack.getProjectJSON());
  await pack.package();
  expect(JSON.stringify(await pack.getProjectJSON())).toEqual(original);
  const parts = await pack._compiledProjectPromise;
  expect(Array.isArray(parts)).toBe(true);
  const contiguous = await pack.getCompiledProjectData();
  expect(contiguous.byteLength).toBe(pack.releaseReport.releaseBytes);
  expect(Buffer.from(contiguous)).toEqual(Buffer.concat(parts));
  expect(await pack.getCompiledProjectData()).toBe(contiguous);
  await withVM(async vm => {
    await loadRelease(vm, contiguous, pack._releaseKey);
    expect(run(vm)).toEqual([10001, 80083]);
  });
});

test('standard archive tools see the shell only, without the original SB3, raw images or asset names', async () => {
  const project = await JSZip.loadAsync(sample);
  const originalName = Object.keys(project.files).find(name => name.endsWith('.svg'));
  const svg = await project.file(originalName).async('uint8array');
  const checkShell = bytes => {
    const content = Buffer.from(bytes);
    for (const marker of [sample, svg, originalName, 'Private Counter']) {
      expect(content.includes(marker)).toBe(false);
    }
  };
  checkShell((await packageSample('html')).data);
  for (const target of ['zip', 'node-cli-win64']) {
    const {data, report, keyBytes} = await packageSample(target);
    const shell = await JSZip.loadAsync(data);
    expect(JSON.stringify(report)).not.toContain(String(keyBytes));
    for (const [name, file] of Object.entries(shell.files)) {
      expect(name).not.toMatch(/project\.(sb3|json|zip)|\.(png|svg|wav|mp3)$/);
      checkShell(await file.async('uint8array'));
    }
    const payload = await shell.file('release.o2').async('uint8array');
    await expect(JSZip.loadAsync(payload)).rejects.toThrow();
    const reader = await openContainer(payload, keyBytes);
    const manifest = JSON.parse(await reader.file('state.json').async('string'));
    const costume = manifest.state.targets[0].costumes[0];
    expect(costume.md5ext).not.toBe(originalName);
    expect(await reader.file(costume.md5ext).async('uint8array')).toEqual(svg);
    expect(reader.file(originalName)).toBeNull();
    expect(reader.file('project.json')).toBeNull();
  }
});

test('nested calls, arguments, warp, wait, clones, unused procedures and private data', async () => {
  const data = fs.readFileSync(path.join(__dirname, 'projects/zero-procedures.sb3'));
  const normal = await withVM(async vm => {
    await vm.loadProject(data);
    run(vm);
    return vm.runtime.getTargetForStage().variables.score.value;
  });
  expect(normal).toBe(28);
  const {bytes, keyBytes, report} = await release(data);
  expect(report).toMatchObject({scripts: 3, procedures: 1, inlinedCalls: 1, privateVariables: 1});
  const zip = await openContainer(bytes, keyBytes);
  for (const file of ['program.js', 'state.json']) {
    expect(await zip.file(file).async('string')).not.toMatch(/Discard|Private|Hidden Amount|Spawn Actor|procedures_definition/);
  }
  await withVM(async vm => {
    await loadRelease(vm, bytes, keyBytes);
    expect(run(vm)).toEqual([normal]);
    expect(vm.runtime.targets).toHaveLength(2);
    expect(run(vm)).toEqual([normal]);
  });
});

test('only referenced assets are published, including subdirectory assets and custom fonts', async () => {
  const state = {
    targets: [{costumes: [{md5ext: 'a.svg'}], sounds: [{md5ext: 'b.wav'}]}],
    customFonts: [{system: false, md5ext: 'c.ttf'}]
  };
  const src = new JSZip();
  for (const name of ['dir/a.svg', 'b.wav', 'c.ttf', 'project.json', 'x/project.json', 'unused.png']) {
    src.file(name, 'sample');
  }
  const files = [];
  const dest = {add: async name => files.push(name)};
  await writeAssets(src, dest, state, {customAccess: true}, () => {}, true);
  expect(files.sort()).toEqual(['a.svg', 'b.wav', 'c.ttf']);
  src.remove('c.ttf');
  await expect(writeAssets(src, dest, state, {customAccess: true}, () => {}, true)).rejects.toThrow(/c\.ttf/);
});

test('monitors, cloud variables, reflective reads and dynamic broadcasts keep their contracts', () => {
  const stage = {
    name: 'Stage', isStage: true, variables: {a: ['Shown', 10], b: ['Cloud', 0, true], c: ['private', 1]},
    broadcasts: {key: 'Menu'}, blocks: {send: {opcode: 'event_broadcast', inputs: {BROADCAST_INPUT: [2, 'expr']}}},
    comments: {config: {text: 'Discard note\n{"framerate":60,"editor":"Discard"} // _twconfig_'}},
    extra: 'Discard'
  };
  const project = {targets: [stage], monitors: [{id: 'a', value: 'Discard'}], meta: {platform: {git: 'Discard'}}};
  const report = {publicVariables: 0};
  const {state} = prepareState(project, Packager.DEFAULT_OPTIONS(), report);
  expect(state.targets[0].variables).toEqual({a: ['Shown', 10], b: ['Cloud', 0, true]});
  expect(state.targets[0].broadcasts).toEqual({key: 'Menu'});
  expect(report.staticBroadcasts).toBe(false);
  expect(JSON.stringify(state)).not.toContain('Discard');
  expect(state.targets[0].comments.config.text).toContain('framerate');
  stage.blocks.lookup = {opcode: 'sensing_of'};
  expect(prepareState(project, Packager.DEFAULT_OPTIONS(), report).state.targets[0].variables.c).toEqual(['private', 1]);
});

test.each(['node-cli-win64', 'node-cli-linux64', 'node-cli-mac'])('CLI %s ships only the release', async target => {
  const result = await packageSample(target);
  const zip = await JSZip.loadAsync(result.data);
  expect(zip.file('release.o2')).toBeTruthy();
  expect(zip.file('zero-runtime.js')).toBeTruthy();
  expect(zip.file('zero-container.js')).toBeTruthy();
  expect(JSON.parse(await zip.file('package.json').async('string')).dependencies.pako).toBe('1.0.11');
  expect(zip.file('project.zip')).toBeNull();
  const main = await zip.file('main.js').async('string');
  expect(main).toContain("require('./zero-runtime')");
  expect(main).toContain('new Uint8Array([' + result.keyBytes + '])');
  expect(main).toContain('if (question === null) return');
  expect(main).not.toMatch(/vm\.loadProject\(|embeddedProject|base64/);
});

test('v1 compiled CLI also avoids falling back to the source buffer', async () => {
  const result = await packageSample('node-cli-linux64', false, true);
  const zip = await JSZip.loadAsync(result.data);
  expect(zip.file('compiled-project.json')).toBeTruthy();
  const main = await zip.file('main.js').async('string');
  expect(main).toContain('vm.loadCompiledProject(');
  expect(main).not.toContain('vm.loadProject(');
});

test('unsupported projects and invalid releases fail closed', async () => {
  const packager = new Packager();
  packager.project = {type: 'blob'};
  packager.options.compiler.zeroBreach = true;
  await expect(packager.package()).rejects.toThrow(/Scratch 3/);
  const bad = new JSZip();
  bad.file('state.json', '{"version":3}');
  bad.file('program.js', '');
  const bytes = await bad.generateAsync({type: 'uint8array'});
  await withVM(vm => expect(loadRelease(vm, bytes)).rejects.toThrow(/unsupported/));
});

test.each(['comments.sb3', 'subdirectory.sb3', 'implied-cloud-variables.sb3', 'no-music.sb3', 'music.sb3'])(
  'release loader accepts %s and never includes a second project', async name => {
    const {bytes, keyBytes} = await release(fs.readFileSync(path.join(__dirname, 'projects', name)));
    const zip = await openContainer(bytes, keyBytes);
    expect(zip.file('project.json')).toBeNull();
    await withVM(async vm => {
      await loadRelease(vm, bytes, keyBytes);
      expect(vm.runtime.getTargetForStage()).toBeTruthy();
    });
  }
);

test.each([['zip-one-asset', ''], ['cordova-android', 'www/']])('release archive layout for %s', async (target, prefix) => {
  const result = await packageSample(target);
  const zip = await JSZip.loadAsync(result.data);
  expect(zip.file(prefix + 'release.o2')).toBeTruthy();
  expect(await zip.file(prefix + 'index.html').async('string')).toContain('./release.o2');
  expect(Object.keys(zip.files).some(f => /project\.(zip|json|sb3)$/.test(f))).toBe(false);
});

test('standard packaging stays opt-in and the default SB3 player still works', async () => {
  expect(Packager.DEFAULT_OPTIONS().compiler.zeroBreach).toBe(false);
  const result = await packageSample('zip', false, false);
  const zip = await JSZip.loadAsync(result.data);
  expect(zip.file('release.o2')).toBeNull();
  expect(zip.file('assets/project.json')).toBeTruthy();
  expect(await zip.file('index.html').async('string')).toContain('await scaffolding.loadProject(projectData)');
});

test.each([false, true])('keyless v2 compatibility (preview format: %s)', async preview => {
  const archive = await JSZip.loadAsync(sample);
  const project = JSON.parse(await archive.file('project.json').async('string'));
  const stage = project.targets[0];
  delete stage.blocks;
  stage.variables = {};
  stage.broadcasts = {};
  archive.remove('project.json');
  const manifest = {version: 2, state: project, kernels: 0};
  if (preview) manifest.entries = [[[], 0]];
  archive.file('state.json', JSON.stringify(manifest));
  archive.file('program.js', preview ? '(() => [[]])' : '(() => [[[[],0]], [[]]])');
  const bytes = await archive.generateAsync({type: 'uint8array'});
  await withVM(async vm => {
    await loadRelease(vm, bytes);
    expect(vm.runtime.getTargetForStage()).toBeTruthy();
    await expect(loadRelease(vm, bytes, new Uint8Array(32))).rejects.toThrow(/unsupported/);
  });
});

test('default trimming keeps dynamic costume, sound, sprite and property contracts', () => {
  const opts = Packager.DEFAULT_OPTIONS();
  expect(opts.compiler).toMatchObject({zeroOptimize: true, zeroShare: true, zeroPrecompute: true});
  const stage = {isStage: true, name: 'Stage', blocks: {}, variables: {x: ['Needed', 3], y: ['Unused', 4]}};
  const sprite = {name: 'Enemy', currentCostume: 0, blocks: {},
    costumes: [{name: 'Idle'}, {name: 'Attack'}], sounds: [{name: 'Jump'}]};
  const project = {targets: [stage, sprite]};
  const prepare = () => prepareState(project, opts, {publicVariables: 0, privateVariables: 0}).state;
  expect(prepare().targets[1]).toMatchObject({name: 'r1', costumes: [{name: 'c0'}], sounds: []});
  expect(sprite.costumes).toHaveLength(2);
  opts.compiler.zeroOptimize = false;
  expect(prepare().targets[1].costumes).toEqual(sprite.costumes);
  opts.compiler.zeroOptimize = true;
  sprite.blocks = {
    n: {opcode: 'looks_nextcostume'}, s: {opcode: 'sound_play'}, c: {opcode: 'control_create_clone_of'}
  };
  expect(prepare().targets[1]).toMatchObject({name: 'Enemy', costumes: sprite.costumes, sounds: sprite.sounds});
  sprite.blocks = {o: {opcode: 'sensing_of', fields: {PROPERTY: ['Needed', null]}}};
  expect(prepare().targets[0].variables).toEqual({x: ['Needed', 3]});
  opts.custom.js = 'void 0;';
  expect(prepare().targets[0].variables).toEqual(stage.variables);
  expect(prepare().targets[1]).toMatchObject({name: 'Enemy', costumes: sprite.costumes, sounds: sprite.sounds});
});

test('global factories are shared without sharing sprite state and literal folding respects UTF-16', async () => {
  const archive = await JSZip.loadAsync(fs.readFileSync(path.join(__dirname, 'projects/zero-procedures.sb3')));
  const project = JSON.parse(await archive.file('project.json').async('string'));
  const [stage, actor] = project.targets;
  stage.blocks = {};
  stage.variables = {};
  stage.broadcasts = {};
  actor.blocks = {
    hat: {opcode: 'event_whenflagclicked', parent: null, next: 'move', inputs: {}, fields: {}, topLevel: true},
    move: {opcode: 'motion_changexby', parent: 'hat', next: null, inputs: {DX: [2, 'size']}, fields: {}},
    size: {opcode: 'operator_length', parent: 'move', inputs: {STRING: [2, 'join']}, fields: {}},
    join: {opcode: 'operator_join', parent: 'size', inputs: {STRING1: [1, [10, '测']], STRING2: [1, [10, '😀']]}, fields: {}}
  };
  project.targets.push({...actor, name: 'Copy', id: 'second', x: 40, layerOrder: 2});
  const build = async enabled => {
    const opts = Packager.DEFAULT_OPTIONS();
    opts.compiler.zeroShare = opts.compiler.zeroPrecompute = enabled;
    const {bytes, keyBytes, report} = await withVM(vm => compileRelease(vm, JSON.parse(JSON.stringify(project)),
      archive, opts, () => {}, () => {}));
    expect(report.sharedFactories).toBe(enabled ? 1 : 0);
    expect(report.precomputed).toBe(enabled ? 2 : 0);
    await withVM(async vm => {
      await loadRelease(vm, bytes.buffer, keyBytes);
      run(vm);
      expect(vm.runtime.targets.filter(t => !t.isStage).map(t => t.x)).toEqual([3, 43]);
    });
  };
  await build(true);
  await build(false);
});

test('DS super encryption is opt-in and resists automated unpacking while the offline player still loads it', async () => {
  expect(Packager.DEFAULT_OPTIONS().compiler.dsSuperEncryption).toBe(false);
  const standard = await packageSample('zip');
  const standardBytes = await (await JSZip.loadAsync(standard.data)).file('release.o2').async('uint8array');
  expect(Buffer.from(standardBytes).readUInt32BE(0)).toBe(0x4f325a33);

  const {data, report, keyBytes, seed, dsConfig} = await packageSample('zip', true, false, true);
  const shell = await JSZip.loadAsync(data);
  const bytes = await shell.file('release.o2').async('uint8array');
  const html = await shell.file('index.html').async('string');
  // Every build uses a randomized magic, so no fixed magic constant matches all.
  expect(Buffer.from(bytes).readUInt32BE(0)).toBe(dsConfig.magic);
  expect(dsConfig.magic).not.toBe(0x4f325a33);
  expect(html).not.toMatch(/loadRelease\s*\(\s*projectData\s*,\s*new Uint8Array\(\[/);
  expect(html).not.toContain('new Uint8Array([' + keyBytes + '])');
  expect(html).toContain('await scaffolding.loadDS(projectData, ');
  const boot = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  expect(() => new Function(boot)).not.toThrow();
  expect(html).not.toContain(dsConfig.names.state);
  expect(html).not.toContain(dsConfig.names.program);
  expect(html).not.toContain('"state.json"');
  // The seed is not the AES key, and the key is derived from the release ID.
  expect(seed).toEqual(Uint8Array.from(dsConfig.seed));
  expect(Buffer.from(await deriveKeyFromContainer(dsConfig, bytes)).equals(keyBytes)).toBe(true);
  expect(report.dsSuperEncryption).toBe(true);

  const archive = await openContainer(bytes, keyBytes, true, dsConfig);
  const program = await archive.file('program.js').async('string');
  const wasm = await archive.file('math.wasm').async('uint8array');
  expect(archive.file('state.json')).not.toBeNull();
  // The linker is bound to globalState with a randomized name and literal table.
  expect(program).toContain('globalState');
  expect(program).not.toContain('releaseData[0]');
  expect(program).not.toContain(dsConfig.dataName + '[0]');
  expect(program).not.toContain('(w,l)=>[');
  // Each Wasm kernel ends with a randomized even number of f64.neg (0x9a).
  expect(report.kernels).toBeGreaterThan(0);
  const negs = wasm.filter(b => b === 0x9a).length;
  expect(negs).toBeGreaterThanOrEqual(report.kernels * dsConfig.wasmNegs);
  await withVM(async vm => {
    await loadRelease.loadDS(vm, bytes, dsConfig);
    expect(run(vm)).toEqual([10001, 80083]);
  });
});

test('DS single-file HTML bootstrap parses and loads the embedded release', async () => {
  const {data} = await packageSample('html', true, false, true);
  const html = new TextDecoder().decode(data);
  const boot = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  expect(() => new Function(boot)).not.toThrow();
  const match = html.match(/await scaffolding\.loadDS\(projectData, ([\s\S]*?)\);\s*setProgress/);
  expect(match).toBeTruthy();
  const cfg = eval(match[1]);
  expect(cfg.magic).toBeGreaterThan(0);
  expect(cfg.seed).toHaveLength(32);
  expect(cfg.pepper).toHaveLength(32);
  const chunks = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/x-o2-project-chunk["'][^>]*data-size="(\d+)"[^>]*>([\s\S]*?)<\/script>/g)];
  const {decode} = require('../../src/packager/base85');
  const parts = chunks.map(m => {
    const out = new ArrayBuffer(Math.ceil(m[2].length / 5 * 4));
    decode(m[2], out, 0);
    return Buffer.from(out, 0, Number(m[1]));
  });
  const bytes = Buffer.concat(parts);
  expect(bytes.readUInt32BE(0)).toBe(cfg.magic);
  await withVM(async vm => {
    await loadRelease.loadDS(vm, bytes, cfg);
    expect(run(vm)).toEqual([10001, 80083]);
  });
});
