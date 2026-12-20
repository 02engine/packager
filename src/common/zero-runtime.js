'use strict';

// This file is also shipped verbatim with Node CLI exports. Only use dependencies
// declared by the CLI. Keep the VM boundary here, alongside the v2 format checks.
const JSZip = require('@turbowarp/jszip');
const sb3 = require('scratch-vm/src/serialization/sb3');
const execute = require('scratch-vm/src/compiler/jsexecute');

const check = condition => {
  if (!condition) throw new Error('Invalid or unsupported ZeroBreach release (expected v2).');
};

const register = (runtime, entries, factories) => {
  const originals = runtime.targets.filter(t => t.isOriginal);
  check(Array.isArray(entries) && entries.length === originals.length &&
    Array.isArray(factories) && factories.length === originals.length);
  const compiled = [];
  const hats = new Map();
  for (let i = 0; i < originals.length; i++) {
    const target = originals[i];
    const scripts = Object.create(null);
    const [events, count] = entries[i];
    const functions = factories[i];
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

module.exports = async function loadRelease (vm, bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const manifest = zip.file('state.json');
  const program = zip.file('program.js');
  check(manifest && program);
  const {version, state, kernels} = JSON.parse(await manifest.async('string'));
  check(version === 2 && state && Array.isArray(state.targets) && state.targets.length &&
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
  const link = execute.scopedEval(await program.async('string'));
  check(typeof link === 'function');
  const [entries, factories] = link(math);
  vm.clear();
  const runtime = vm.runtime;
  const {targets, extensions} = await sb3.deserialize(state, runtime, zip);
  for (const id of state.extensions || []) extensions.extensionIDs.add(id);
  await vm.installTargets(targets, extensions, true);
  register(runtime, entries, factories);
  runtime.setCompilerOptions({enabled: false, warpTimer: runtime.compilerOptions.warpTimer});
  runtime.handleProjectLoaded();
};
