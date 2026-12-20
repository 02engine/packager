import Thread from 'scratch-vm/src/engine/thread';
import {_RuntimeScriptCache as RuntimeScriptCache} from 'scratch-vm/src/engine/blocks-runtime-cache';
import {IRGenerator} from 'scratch-vm/src/compiler/irgen';
import sb3 from 'scratch-vm/src/serialization/sb3';
import {IROptimizer} from 'scratch-vm/src/compiler/iroptimizer';
import JSGenerator from 'scratch-vm/src/compiler/jsgen';
import {InputOpcode as I, StackOpcode as S} from 'scratch-vm/src/compiler/enums';
import {minify} from 'terser';
import MathKernels from './kernels';
import {prepareState, copyAssets} from './state';
const Obfuscator = require('javascript-obfuscator');

// String table construction is intentionally separate from the executable
// factories. The decoder runs once at link time, never inside a game loop.
const linkProgram = (code, entries, literals) => {
  const values = JSON.stringify([entries, ...literals.keys()]);
  const init = Obfuscator.obfuscate('const releaseData=' + values + ';', {
    target: 'browser',
    compact: true,
    renameGlobals: false,
    reservedNames: ['^releaseData$'],
    stringArray: true,
    stringArrayEncoding: ['base64'],
    stringArrayShuffle: true,
    stringArrayRotate: false,
    stringArrayThreshold: 1,
    splitStrings: false,
    controlFlowFlattening: false,
    deadCodeInjection: false,
    debugProtection: false,
    selfDefending: false
  }).getObfuscatedCode();
  if (!init) throw new Error('ZeroBreach: missing link data.');
  return '(function(w){' + init + '\nreturn [releaseData[0],(' + code.replace(/;\s*$/, '') + ')(w,releaseData)]})';
};

// Only inline straight-line leaf procedures. No new yields, reordering of
// arguments, recursion, or changes to the caller's warp/loop/return handling.
const canInline = (proc, reporter) => {
  if (!proc || !proc.stack || proc.yields || proc.isRecursive || proc.customCode ||
      proc.dependedProcedures.length) return false;
  const blocks = proc.stack.blocks;
  if (reporter) return blocks.length === 1 && blocks[0].opcode === S.PROCEDURE_RETURN;
  return blocks.length > 0 && blocks.length <= 3 && blocks.every(b => b.opcode === S.VAR_SET);
};

class ReleaseGenerator extends JSGenerator {
  constructor (script, ir, link) {
    // Keep the VM's procedure cache intact. Generated call sites use numeric
    // slots, while recursion and type analysis still see the original IR.
    super(script, {...ir, procedures: Object.create(ir.procedures)}, link.target);
    this.link = link;
    this.inlineArgs = null;
  }

  getScriptName () { return ''; }
  getScriptFactoryName () { return ''; }

  referenceVariable (variable) {
    const id = this.link.slotFor(this.link.index, variable);
    return super.referenceVariable({...variable, id});
  }

  bindCall (block) {
    const {variant} = block.inputs;
    const {slots, queue} = this.link;
    const procedure = this.ir.procedures[variant];
    if (!procedure) throw new Error('ZeroBreach: unresolved procedure');
    if (!slots.has(variant)) {
      slots.set(variant, queue.length);
      queue.push({procedure, ir: this.ir});
    }
    const key = String(slots.get(variant));
    this.ir.procedures[key] = procedure;
    return {...block, inputs: {...block.inputs, variant: key}};
  }

  inline (block, reporter) {
    const node = block.inputs;
    const proc = this.ir.procedures[node.variant];
    if (this.isInHat || this.inlineArgs || !canInline(proc, reporter) ||
        proc.arguments.length !== node.arguments.length) return null;
    const args = node.arguments.map(arg => this.descendInput(arg));
    const locals = args.map(() => this.localVariables.next());
    this.inlineArgs = locals;
    this.link.report.inlinedCalls++;
    try {
      if (reporter) {
        const value = this.descendInput(proc.stack.blocks[0].inputs.value);
        return args.length ? '((' + locals.join(',') + ')=>(' + value + '))(' + args.join(',') + ')' : value;
      }
      this.source += '{\n';
      args.forEach((arg, i) => {
        this.source += 'const ' + locals[i] + ' = (' + arg + ');\n';
      });
      for (const command of proc.stack.blocks) super.descendStackedBlock(command);
      this.source += '}\n';
      return true;
    } finally {
      this.inlineArgs = null;
    }
  }

  descendInput (input) {
    if (input.opcode === I.CONSTANT && typeof input.inputs.value === 'string') {
      const {literals} = this.link;
      const value = input.inputs.value;
      if (!literals.has(value)) literals.set(value, literals.size + 1);
      return 'l[' + literals.get(value) + ']';
    }
    if (this.inlineArgs && input.opcode === I.PROCEDURE_ARGUMENT) {
      return this.inlineArgs[input.inputs.index];
    }
    if (input.opcode === I.PROCEDURE_CALL) {
      const inlined = this.inline(input, true);
      if (inlined !== null) return inlined;
      return super.descendInput(this.bindCall(input));
    }
    const kernel = this.link.kernels.emit(input, arg => this.descendInput(arg), source => this.evaluateOnce(source));
    return kernel || super.descendInput(input);
  }

  descendStackedBlock (block) {
    if (block.opcode === S.PROCEDURE_CALL) {
      if (this.inline(block, false)) return;
      return super.descendStackedBlock(this.bindCall(block));
    }
    return super.descendStackedBlock(block);
  }
}

const compileTarget = (target, index, context) => {
  const link = {...context, target, index, slots: new Map(), queue: []};
  const events = [];
  const sources = [];
  for (const id of target.blocks.getScripts()) {
    const block = target.blocks.getBlock(id);
    // Disconnected stacks and uncalled definitions are editor data.
    if (!block || !target.runtime.getIsHat(block.opcode)) continue;
    const thread = new Thread(id);
    thread.target = target;
    thread.blockContainer = target.blocks;
    const ir = new IRGenerator(thread).generate();
    new IROptimizer(ir).optimize();
    const cache = new RuntimeScriptCache(target.blocks, id);
    const fields = Object.entries(cache.fieldsOfInputs).map(([key, field]) => [key, field.value]);
    events.push([block.opcode, fields, !!ir.entry.executableHat]);
    sources.push(new ReleaseGenerator(ir.entry, ir, link).getSourceCode());
  }
  // The queue grows only for actual emitted calls, including transitive and
  // recursive dependencies. Order matters for the VM's per-thread procedure map.
  for (let i = 0; i < link.queue.length; i++) {
    const {procedure, ir} = link.queue[i];
    sources.push(new ReleaseGenerator(procedure, ir, link).getSourceCode());
  }
  context.report.scripts += events.length;
  context.report.procedures += link.queue.length;
  return {entry: [events, link.queue.length], code: '[' + sources.join(',') + ']'};
};

export const compileRelease = async (vm, project, archive, options, JSZip, checkAbort, progress) => {
  const report = {
    version: 2, scripts: 0, procedures: 0, inlinedCalls: 0, privateVariables: 0, publicVariables: 0
  };
  const {state, slotFor} = prepareState(project, options, report);
  project.projectVersion = 3;
  vm.clear();
  const decoded = await sb3.deserialize(project, vm.runtime, archive);
  await vm.installTargets(decoded.targets, decoded.extensions, true);
  // Some valid projects omit extensions from the root list. Once blocks are
  // removed, the runtime cannot infer those IDs a second time.
  state.extensions = Array.from(new Set([...state.extensions, ...decoded.extensions.extensionIDs]));
  for (const [id, url] of decoded.extensions.extensionURLs) state.extensionURLs[id] = url;
  checkAbort();
  const targets = vm.runtime.targets.filter(t => t.isOriginal);
  if (targets.length !== state.targets.length) throw new Error('ZeroBreach: incomplete target list.');
  const kernels = new MathKernels();
  const literals = new Map();
  const programs = [];
  const entries = [];
  for (let i = 0; i < targets.length; i++) {
    checkAbort();
    const {entry, code} = compileTarget(targets[i], i, {report, slotFor, kernels, literals});
    entries.push(entry);
    programs.push(code);
    progress(i + 1, targets.length + 2);
    if (i % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  }

  // Link once. Minification and constant/dead-code folding run at build time.
  // Free VM helper names must stay visible to jsexecute.insertRuntime().
  const result = await minify('(w,l)=>[' + programs.join(',') + ']', {
    ecma: 2017,
    compress: {passes: 2, side_effects: false, unsafe: false},
    mangle: true,
    format: {comments: false}
  });
  if (!result.code) throw new Error('ZeroBreach: empty program.');
  checkAbort();
  progress(targets.length + 1, targets.length + 2);
  const release = new JSZip();
  report.kernels = kernels.functions.length;
  if (report.kernels) {
    const wasm = kernels.encode();
    if (typeof WebAssembly === 'undefined' || !WebAssembly.validate(wasm)) {
      throw new Error('ZeroBreach: failed to validate WebAssembly.');
    }
    release.file('math.wasm', wasm);
  }
  release.file('program.js', linkProgram(result.code, entries, literals));
  release.file('state.json', JSON.stringify({version: 2, state, kernels: report.kernels}));
  report.assets = await copyAssets(archive, release, state, checkAbort);
  const bytes = await release.generateAsync({type: 'uint8array', compression: 'DEFLATE'});
  checkAbort();
  progress(targets.length + 2, targets.length + 2);
  return {bytes, report};
};
