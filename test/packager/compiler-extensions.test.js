import fs from 'fs';
import path from 'path';
import JSZip from '@turbowarp/jszip';
import Storage from '@turbowarp/scratch-storage';
import VM from 'scratch-vm';
import {setAdapter} from '../../src/packager/adapter';
import {downloadProject} from '../../src/packager/download-project';
import prepareCompilerExtensions from '../../src/packager/node/compiler-extensions';
import Packager from '../../src/packager/packager';
import loadRelease from '../../src/common/zero-runtime';

const embedded = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const legacy = embedded(`
  if (!Scratch.runtime || !window.playerReady) throw new Error('Requires player');
  class BrowserExtension {
    constructor(runtime) { this.runtime = runtime; }
    getInfo() { return {id: 'legacyDemo', blocks: [{opcode: 'value', blockType: 'reporter'}]}; }
    value() { return this.runtime === Scratch.vm.runtime ? 42 : -1; }
  }
  window.tempExt = {Extension: BrowserExtension, info: {extensionId: 'legacyDemo'}};
`);
const modern = embedded(`
  if (!window.playerReady) throw new Error('Requires player');
  class Modern {
    getInfo() {
      return {id: 'modernDemo', blocks: [
        {opcode: 'save', blockType: Scratch.BlockType.COMMAND}
      ]};
    }
    save(args) { Scratch.runtime.result = args.VALUE; }
  }
  Scratch.extensions.register(new Modern());
`);

const makeProject = async () => {
  const zip = await JSZip.loadAsync(fs.readFileSync(path.join(__dirname, 'projects/no-music.sb3')));
  const project = JSON.parse(await zip.file('project.json').async('string'));
  project.extensions = ['legacyDemo', 'modernDemo'];
  project.extensionURLs = {legacyDemo: legacy, modernDemo: modern};
  project.targets[0].blocks = {
    hat: {opcode: 'event_whenflagclicked', topLevel: true, next: 'save', parent: null, inputs: {}, fields: {}},
    save: {opcode: 'modernDemo_save', parent: 'hat', next: null, inputs: {VALUE: [2, 'read']}, fields: {}},
    read: {opcode: 'legacyDemo_value', parent: 'save', next: null, inputs: {}, fields: {}}
  };
  zip.file('project.json', JSON.stringify(project));
  return downloadProject(await zip.generateAsync({type: 'uint8array'}));
};

const globals = ['window', 'playerReady', 'Scratch', 'ScratchExtensions', 'tempExt', 'crypto', 'fetch'];
const original = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(global, key)]));
beforeEach(() => {
  setAdapter({prepareCompilerExtensions});
  if (!global.crypto) global.crypto = require('crypto').webcrypto;
  // Jest 27 doesn't expose Node's native fetch in every environment.
  if (!global.fetch) global.fetch = async url => ({
    ok: true, text: async () => Buffer.from(url.split(',')[1], 'base64').toString('utf8')
  });
});
afterEach(() => {
  setAdapter(null);
  for (const [key, descriptor] of original) {
    if (descriptor) Object.defineProperty(global, key, descriptor);
    else delete global[key];
  }
});

test.each([false, true])('headless compilation keeps real browser extensions for playback (ZeroBreach %s)', async zero => {
  const pack = new Packager();
  pack.project = await makeProject();
  Object.assign(pack.options.compiler, {compiledProject: true, zeroBreach: zero});
  const output = await pack.getCompiledProjectData();
  const vm = new VM();
  try {
    vm.attachStorage(new Storage());
    vm.securityManager.usePrivateUnsandboxedExtensionAPI = () => zero;
    global.window = global;
    global.playerReady = true;
    if (zero) await loadRelease(vm, output, pack._releaseKey);
    else await vm.loadCompiledProject(output, await pack.getProjectArchive());
    expect(vm.extensionManager.getExtensionURLs()).toEqual({legacyDemo: legacy, modernDemo: modern});
    expect(global.tempExt).toBeUndefined();
    if (zero) expect(global.Scratch).toBeUndefined();
    vm.greenFlag();
    for (let i = 0; i < 10 && vm.runtime.threads.length; i++) vm.runtime._step();
    expect(vm.runtime.result).toBe(42);
  } finally {
    vm.quit();
  }
});

test('incomplete metadata and remote extensions stay on the normal VM path', async () => {
  const manager = {isBuiltinExtension: () => false, addBuiltinExtension: () => { throw new Error('unexpected'); }};
  await prepareCompilerExtensions({extensionManager: manager}, {
    targets: [{blocks: {a: {opcode: 'legacyDemo_unknown'}, b: {opcode: 'remote_op'}}}],
    extensionURLs: {legacyDemo: legacy, remote: 'https://example.com/remote.js'}
  });
});
