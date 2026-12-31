import Thread from 'scratch-vm/src/engine/thread';
import {_RuntimeScriptCache as RuntimeScriptCache} from 'scratch-vm/src/engine/blocks-runtime-cache';
import {IRGenerator} from 'scratch-vm/src/compiler/irgen';
import sb3 from 'scratch-vm/src/serialization/sb3';
import {IROptimizer} from 'scratch-vm/src/compiler/iroptimizer';
import JSGenerator from 'scratch-vm/src/compiler/jsgen';
import {InputOpcode as I, StackOpcode as S, InputType} from 'scratch-vm/src/compiler/enums';
import {IntermediateInput} from 'scratch-vm/src/compiler/intermediate';
import {fold, foldAssignments, literalSource} from './fold';
import {minify} from 'terser';
import MathKernels from './kernels';
import {prepareState} from './state';
import {metadataOnly, pruneDisconnected} from './references';
import {indexAssets, writeAssets} from './assets';
import {bakeScene} from './scene';
import {createContainer, shuffle} from './container';
import {createDsConfig} from './ds-config';
const Obfuscator = require('javascript-obfuscator');

// String table construction is intentionally separate from the executable
// factories. The decoder runs once at link time, never inside a game loop.
// Standard releases keep the original linker shape; DS super encryption binds
// the linker to the real VM's scopedEval runtime (which injects globalState) and
// obfuscates it as a whole, so neither a bare VM sandbox nor a source-shape
// heuristic can reconstruct the literal table or factory list.
const linkProgram = (code, entries, literals, dsConfig = null) => {
  if (!dsConfig) {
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
  }
  const values = JSON.stringify([entries, ...literals.keys()]);
  const link = dsConfig.linkerName;
  const data = dsConfig.dataName;
  // Randomize the runtime binding condition so a fixed stub cannot satisfy it.
  const checks = [
    'typeof globalState!=="object"||!globalState||!globalState.Cast||!globalState.Timer||!globalState.log',
    'typeof globalState!=="object"||!globalState||!globalState.Cast||typeof globalState.Timer!=="function"||!globalState.log',
    'typeof globalState!=="object"||!globalState||!globalState.Timer||!globalState.blockUtility||!globalState.log'
  ];
  const guard = checks[dsConfig.bindMode % checks.length];
  const wrapped =
    'function ' + link + '(w){' +
    'if(' + guard + ')throw new Error("ZeroBreach: invalid runtime");' +
    'const ' + data + '=' + values + ';' +
    'const l=' + data + ';' +
    'return [' + data + '[0],(' + code.replace(/;\s*$/, '') + ')(w)];' +
    '}';
  const linked = Obfuscator.obfuscate(wrapped, {
    seed: dsConfig.obfSeed,
    target: 'browser',
    compact: true,
    renameGlobals: false,
    reservedNames: ['^' + link + '$'],
    identifierNamesGenerator: 'hexadecimal',
    stringArray: true,
    stringArrayEncoding: ['rc4'],
    stringArrayShuffle: true,
    stringArrayRotate: true,
    stringArrayThreshold: 1,
    splitStrings: true,
    splitStringsChunkLength: 6,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.6,
    deadCodeInjection: true,
    deadCodeInjectionThreshold: 0.5,
    debugProtection: false,
    selfDefending: true,
    transformObjectKeys: true,
    unicodeEscapeSequence: true,
    numbersToExpressions: true
  }).getObfuscatedCode();
  if (!linked) throw new Error('ZeroBreach: missing link data.');
  // scopedEval evaluates `return <source>`: source must be one expression that
  // resolves to the linker function, while obfuscation emits multiple statements.
  return '(function(){' + linked + 'return ' + link + ';})()';
};

// Only inline straight-line leaf procedures. No new yields, reordering of
// arguments, recursion, or changes to the caller's warp/loop/return handling.
const canInline = (proc, reporter) => {
  if (!proc || !proc.stack || proc.yields || proc.isRecursive || proc.customCode ||
      proc.dependedProcedures.length) return false;
  const blocks = proc.stack.blocks;
  if (reporter) return blocks.length === 1 && blocks[0].opcode === S.PROCEDURE_RETURN;
  return blocks.length > 0 && blocks.length <= 8 && blocks.every(b => b.opcode === S.VAR_SET);
};

class ReleaseGenerator extends JSGenerator {
  constructor (script, ir, link) {
    // Keep the VM's procedure cache intact. Generated call sites use numeric
    // slots, while recursion and type analysis still see the original IR.
    super(script, {...ir, procedures: Object.create(ir.procedures)}, link.target);
    this.link = link;
    this.inlineArgs = null;
    this.constantArgs = null;
    this.resolve = variable => link.constantFor(link.index, variable);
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
    if (this.link.precompute) this.constantArgs = node.arguments.map(arg => fold(arg, this.resolve));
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
      this.constantArgs = null;
    }
  }

  literal (value) {
    const {literals} = this.link;
    if (!literals.has(value)) literals.set(value, literals.size + 1);
    return 'l[' + literals.get(value) + ']';
  }

  descendInput (input) {
    if (input.opcode === I.CONSTANT && typeof input.inputs.value === 'string') return this.literal(input.inputs.value);
    if (this.link.precompute && input.opcode !== I.CONSTANT) {
      const result = input.releaseValue === undefined ?
        fold(input, this.resolve, this.constantArgs) : input.releaseValue;
      if (result !== undefined) {
        this.link.report.precomputed++;
        return literalSource(result, value => this.literal(value));
      }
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

  descendStack (stack, frame) {
    const optimized = this.link.precompute && stack.blocks.length > 1 ?
      foldAssignments(stack, this.link) : stack;
    return super.descendStack(optimized, frame);
  }

  descendStackedBlock (block) {
    if (this.link.precompute && block.opcode === S.CONTROL_IF_ELSE) {
      const value = block.releaseTest === undefined ? fold(block.inputs.condition, this.resolve) : block.releaseTest;
      if (typeof value === 'boolean') {
        const condition = new IntermediateInput(I.CONSTANT, InputType.BOOLEAN, {value});
        this.link.report.removedBranches++;
        return super.descendStackedBlock({...block, inputs: {...block.inputs, condition}});
      }
    }
    if (this.link.precompute && block.opcode === S.CONTROL_REPEAT) {
      const times = block.releaseTest === undefined ? fold(block.inputs.times, this.resolve) : block.releaseTest;
      if (typeof times === 'number' && times < 0.5) {
        this.link.report.removedBranches++;
        return;
      }
    }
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
  return {events, count: link.queue.length, sources};
};

// A VM factory receives the thread at invocation. It creates a fresh closure
// with that thread's target, stage and procedure slots. Only pool factories
// generated by the standard VM, never a live closure or custom user code.
const linkFactories = (groups, share, report) => {
  const unique = [];
  const common = new Map();
  const linked = groups.map(({events, count, sources}) => {
    const slots = sources.map(source => {
      if (share && common.has(source)) {
        report.sharedFactories++;
        return common.get(source);
      }
      const entry = {source};
      unique.push(entry);
      if (share) common.set(source, entry);
      return entry;
    });
    return {events, count, slots};
  });
  const programs = shuffle(unique).map((item, index) => {
    item.index = index;
    return item.source;
  });
  const entries = linked.map(t => [t.events, t.count, t.slots.map(item => item.index)]);
  return {programs, entries};
};

export const compileRelease = async (vm, project, archive, options, checkAbort, progress, segmented = false) => {
  const report = {
    version: 3, scripts: 0, procedures: 0, inlinedCalls: 0, privateVariables: 0, publicVariables: 0,
    sharedFactories: 0, precomputed: 0, removedBranches: 0, eliminatedStores: 0
  };
  const ds = !!options.compiler.dsSuperEncryption;
  const dsConfig = ds ? createDsConfig() : null;
  report.dsSuperEncryption = ds;
  const writer = await createContainer(checkAbort, report, dsConfig);
  const optimize = options.compiler.zeroOptimize !== false;
  const precompute = options.compiler.zeroPrecompute !== false;
  report.metadataOnly = !vm.runtime.renderer && metadataOnly(project, options);
  report.disconnectedBlocks = 0;
  if (report.metadataOnly && optimize) {
    for (const target of project.targets) report.disconnectedBlocks += pruneDisconnected(target, vm.runtime);
  }
  const {state, slotFor, unreferenced, constantFor, isPrivate, analysis} = prepareState(project, options, report);
  project.projectVersion = 3;
  vm.clear();
  const input = report.metadataOnly ? {
    ...project, customFonts: [],
    targets: project.targets.map(t => ({...t, costumes: [], sounds: [], currentCostume: 0}))
  } : project;
  const decoded = await sb3.deserialize(input, vm.runtime, archive);
  if (report.metadataOnly) {
    decoded.targets.forEach((target, i) => {
      const source = project.targets[i];
      target.sprite.costumes = (source.costumes || []).map(c => ({name: c.name}));
      target.sprite.sounds = (source.sounds || []).map(s => ({name: s.name}));
      target.currentCostume = source.currentCostume || 0;
    });
  }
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
  const groups = [];
  for (let i = 0; i < targets.length; i++) {
    checkAbort();
    groups.push(compileTarget(targets[i], i, {report, slotFor, kernels, literals, precompute, constantFor, isPrivate}));
    progress(i + 1, targets.length + 3);
    if (i % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  }

  const files = indexAssets(archive);
  await bakeScene(state, groups, analysis, files, options, report, checkAbort);
  // Link once. Minification and constant/dead-code folding run at build time.
  // Free VM helper names must stay visible to jsexecute.insertRuntime().
  const {entries, programs} = linkFactories(groups, options.compiler.zeroShare !== false && !report.customAccess, report);
  report.removedVariables = unreferenced();
  const result = await minify((ds ? '(w)=>[' : '(w,l)=>[') + programs.join(',') + ']', {
    ecma: 2017,
    compress: {passes: 2, side_effects: false, unsafe: false},
    mangle: true,
    format: {comments: false}
  });
  if (!result.code) throw new Error('ZeroBreach: empty program.');
  checkAbort();
  progress(targets.length + 1, targets.length + 3);
  const encode = value => new TextEncoder().encode(value);
  report.kernels = kernels.functions.length;
  if (report.kernels) {
    const wasm = kernels.encode(dsConfig);
    if (typeof WebAssembly === 'undefined' || !WebAssembly.validate(wasm)) {
      throw new Error('ZeroBreach: failed to validate WebAssembly.');
    }
    await writer.add(ds ? dsConfig.names.wasm : 'math.wasm', wasm);
  }
  await writer.add(ds ? dsConfig.names.program : 'program.js', encode(linkProgram(result.code, entries, literals, dsConfig)));
  await writeAssets(files, writer, state, report, checkAbort, optimize);
  await writer.add(ds ? dsConfig.names.state : 'state.json', encode(JSON.stringify({version: 3, state, kernels: report.kernels})));
  progress(targets.length + 2, targets.length + 3);
  const resultBytes = await writer.finish(segmented);
  progress(targets.length + 3, targets.length + 3);
  return {...resultBytes, report};
};
