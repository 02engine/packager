import fs from 'fs';
import path from 'path';
import VM from 'scratch-vm';
import Storage from '@turbowarp/scratch-storage';
import JSZip from '@turbowarp/jszip';
import Packager from '../../src/packager/packager';
import {setAdapter} from '../../src/packager/adapter';
import {downloadProject} from '../../src/packager/download-project';
import {compileRelease} from '../../src/packager/zero/compiler';
import {prepareState, copyAssets} from '../../src/packager/zero/state';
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
  return withVM(vm => compileRelease(vm, json, archive, Packager.DEFAULT_OPTIONS(), JSZip, () => {}, () => {}));
};

const packageSample = async (target, release = true, compiledProject = false) => {
  const packager = new Packager();
  packager.project = await downloadProject(sample);
  packager.options.target = target;
  Object.assign(packager.options.compiler, {enabled: false, compiledProject, zeroBreach: release});
  packager.loadResources = async () => { packager.script = ''; };
  const result = await packager.package();
  return {...result, report: packager.releaseReport};
};

beforeAll(() => {
  setAdapter({});
  global.__ZERO_RUNTIME_SOURCE__ = fs.readFileSync(path.join(__dirname, '../../src/common/zero-runtime.js'), 'utf8');
});
afterAll(() => {
  setAdapter(null);
  delete global.__ZERO_RUNTIME_SOURCE__;
});

test('green flag, 10,000 iterations, native arithmetic, static broadcast and wait match the regular VM', async () => {
  const normal = await withVM(async vm => {
    await vm.loadProject(sample);
    return run(vm);
  });
  expect(normal).toEqual([10001, 80083]);
  const {data, report} = await packageSample('zip');
  expect(report).toMatchObject({version: 2, scripts: 2, privateVariables: 2, staticBroadcasts: true, kernels: 1});
  const output = await JSZip.loadAsync(data);
  expect(Object.keys(output.files).sort()).toEqual(['index.html', 'release.o2', 'script.js']);
  const bytes = await output.file('release.o2').async('uint8array');
  const archive = await JSZip.loadAsync(bytes);
  const manifest = await archive.file('state.json').async('string');
  const code = await archive.file('program.js').async('string');
  expect(manifest + code).not.toMatch(/Private |private_|factorySource|compiledTargets|topBlockId|"blocks"/);
  expect(archive.file('project.json')).toBeNull();
  expect(archive.file('math.wasm')).toBeTruthy();
  await withVM(async vm => {
    await loadRelease(vm, bytes);
    expect(run(vm)).toEqual(normal);
    expect(run(vm)).toEqual(normal);
  });
}, 30000);

test('HTML selects the v2 loader even if legacy compiler flags were off', async () => {
  const {data} = await packageSample('html');
  const html = new TextDecoder().decode(data);
  expect(html).toContain('await scaffolding.loadRelease(projectData)');
  expect(html).not.toContain('compiled-project.json');
  expect(html).not.toContain('Private Counter');
  expect(html).not.toContain('window.vm =');
  const boot = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  expect(() => new Function(boot)).not.toThrow();
});

test('nested calls, arguments, warp, wait, clones, unused procedures and private data', async () => {
  const data = fs.readFileSync(path.join(__dirname, 'projects/zero-procedures.sb3'));
  const normal = await withVM(async vm => {
    await vm.loadProject(data);
    run(vm);
    return vm.runtime.getTargetForStage().variables.score.value;
  });
  expect(normal).toBe(28);
  const {bytes, report} = await release(data);
  expect(report).toMatchObject({scripts: 3, procedures: 1, inlinedCalls: 1, privateVariables: 1});
  const zip = await JSZip.loadAsync(bytes);
  for (const file of ['program.js', 'state.json']) {
    expect(await zip.file(file).async('string')).not.toMatch(/Discard|Private|Hidden Amount|Spawn Actor|procedures_definition/);
  }
  await withVM(async vm => {
    await loadRelease(vm, bytes);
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
  const dest = new JSZip();
  await copyAssets(src, dest, state, () => {});
  expect(Object.keys(dest.files)).toEqual(['a.svg', 'b.wav', 'c.ttf']);
  src.remove('c.ttf');
  await expect(copyAssets(src, new JSZip(), state, () => {})).rejects.toThrow(/c\.ttf/);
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
  expect(zip.file('project.zip')).toBeNull();
  const main = await zip.file('main.js').async('string');
  expect(main).toContain("require('./zero-runtime')");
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
    const {bytes} = await release(fs.readFileSync(path.join(__dirname, 'projects', name)));
    const zip = await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files).some(file => file.endsWith('project.json'))).toBe(false);
    await withVM(async vm => {
      await loadRelease(vm, bytes);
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
