'use strict';

// Shipped verbatim with the Node CLI alongside zero-container.js.
const JSZip = require('@turbowarp/jszip');
const {openContainer, deriveKeyFromContainer} = require('./zero-container');
const sb3 = require('scratch-vm/src/serialization/sb3');
const execute = require('scratch-vm/src/compiler/jsexecute');

const check = condition => {
  if (!condition) throw new Error('Invalid or unsupported ZeroBreach release.');
};

const register = (runtime, entries, factories, version) => {
  const originals = runtime.targets.filter(t => t.isOriginal);
  check(Array.isArray(entries) && entries.length === originals.length &&
    Array.isArray(factories) && (version === 3 || factories.length === originals.length));
  const compiled = [];
  const hats = new Map();
  for (let i = 0; i < originals.length; i++) {
    const target = originals[i];
    const scripts = Object.create(null);
    const [events, count, indices] = entries[i];
    if (version === 3) check(Array.isArray(indices) && indices.every(n =>
      Number.isSafeInteger(n) && n >= 0 && n < factories.length));
    const functions = version === 3 ? indices.map(n => factories[n]) : factories[i];
    check(Array.isArray(events) && Number.isSafeInteger(count) && count >= 0 &&
      Array.isArray(functions) && functions.length === events.length + count &&
      functions.every(f => typeof f === 'function'));
    for (let k = 0; k < events.length; k++) {
      const [opcode, fields, executableHat] = events[k];
      check(typeof opcode === 'string' && typeof executableHat === 'boolean' && Array.isArray(fields));
      const topBlockId = 's' + k;
      scripts[topBlockId] = {startingFunction: functions[k], executableHat};
      const fieldsOfInputs = Object.create(null);
      for (const [key, value] of fields) fieldsOfInputs[key] = {value};
      if (!hats.has(opcode)) hats.set(opcode, []);
      hats.get(opcode).push({targetId: target.id, topBlockId, fieldsOfInputs});
    }
    compiled.push({scripts, procedures: functions.slice(events.length)});
  }

  // Use the VM's existing thread, restart and clone paths. No dispatch wrapper
  // on each frame, and no reconstruction of blocks or per-script JS evaluation.
  runtime.clearCompiledProjectData();
  originals.forEach((target, i) => {
    target.compiledScripts = compiled[i].scripts;
    target.compiledProcedures = compiled[i].procedures;
    runtime._compiledTargetScripts.set(target.id, compiled[i]);
  });
  for (const [opcode, value] of hats) runtime._compiledHats.set(opcode, value);
};

module.exports = async function loadRelease (vm, input, keyBytes, ds = false, cfg = null) {
  const bytes = ArrayBuffer.isView(input) ?
    new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  // Only keyless legacy callers may select v2. A damaged v3 payload cannot
  // cause a downgrade to the unencrypted format.
  const legacy = !keyBytes && bytes[0] === 0x50 && bytes[1] === 0x4b;
  const zip = legacy ? await JSZip.loadAsync(bytes) : await openContainer(bytes, keyBytes, ds, cfg);
  const manifest = zip.file('state.json');
  const program = zip.file('program.js');
  check(manifest && program);
  const {version, state, kernels, entries: legacyEntries} = JSON.parse(await manifest.async('string'));
  check(version === (legacy ? 2 : 3) && state && Array.isArray(state.targets) && state.targets.length &&
    Number.isSafeInteger(kernels) && kernels >= 0);
  for (const target of state.targets) {
    check(!target.blocks);
    target.blocks = {};
    target.comments = target.comments || {};
  }
  let math = null;
  if (kernels) {
    const wasm = zip.file('math.wasm');
    check(wasm);
    if (typeof WebAssembly === 'undefined') throw new Error('This release requires WebAssembly.');
    const {instance} = await WebAssembly.instantiate(await wasm.async('uint8array'), {});
    math = instance.exports;
    check(Object.keys(math).length === kernels);
  }
  const source = await program.async('string');
  vm.clear();
  const runtime = vm.runtime;
  const {targets, extensions} = await sb3.deserialize(state, runtime, zip);
  if (!legacy) await zip.verify();
  const link = execute.scopedEval(source);
  check(typeof link === 'function');
  // Early v2 preview builds stored the event table in the manifest.
  const linked = link(math);
  const [entries, factories] = legacy && Array.isArray(legacyEntries) ? [legacyEntries, linked] : linked;
  for (const id of state.extensions || []) extensions.extensionIDs.add(id);
  await vm.installTargets(targets, extensions, true);
  register(runtime, entries, factories, version);
  runtime.setCompilerOptions({enabled: false, warpTimer: runtime.compilerOptions.warpTimer});
  runtime.handleProjectLoaded();
};
module.exports.deriveKeyFromContainer = deriveKeyFromContainer;
module.exports.loadDS = async (vm, input, cfg) => {
  const bytes = ArrayBuffer.isView(input) ?
    new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  const keyBytes = await deriveKeyFromContainer(cfg, bytes);
  return module.exports(vm, bytes, keyBytes, true, cfg);
};
