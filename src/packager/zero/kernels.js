import {InputOpcode as I, InputType} from 'scratch-vm/src/compiler/enums';

// Only lift pure f64 trees. Scratch coercions on leaves stay in the VM's JS
// generator. Nested casts must turn NaN back into zero but preserve signed zero.
const operators = new Map([
  [I.OP_ADD, 0xa0], [I.OP_SUBTRACT, 0xa1], [I.OP_MULTIPLY, 0xa2], [I.OP_DIVIDE, 0xa3]
]);
const unary = new Map([
  [I.OP_ABS, 0x99], [I.OP_CEILING, 0x9b], [I.OP_FLOOR, 0x9c], [I.OP_SQRT, 0x9f]
]);
const arithmetic = opcode => operators.has(opcode) || unary.has(opcode);
const u32 = n => {
  const bytes = [];
  do {
    const b = n & 127;
    n >>>= 7;
    bytes.push(n ? b | 128 : b);
  } while (n);
  return bytes;
};
const vector = bytes => [...u32(bytes.length), ...bytes];
const f64 = n => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, n, true);
  return [0x44, ...bytes];
};
const section = (id, records) => [id, ...vector([...u32(records.length), ...records.flat()])];

const plan = root => {
  const args = [];
  const code = [];
  let ops = 0;
  let budget = 128;
  const visit = input => {
    if (--budget < 0 || input.yields) return false;
    const {opcode, inputs} = input;
    if (operators.has(opcode)) {
      if (!visit(inputs.left) || !visit(inputs.right)) return false;
      ops++;
      code.push(operators.get(opcode));
    } else if (unary.has(opcode)) {
      if (!visit(inputs.value)) return false;
      ops++;
      code.push(unary.get(opcode));
    } else if (opcode === I.CAST_NUMBER && arithmetic(inputs.target.opcode)) {
      if (!visit(inputs.target)) return false;
      // local.tee 0 (temporary), f64.const 0, x == x, select.
      code.push(0x22, 0, ...f64(0), 0x20, 0, 0x20, 0, 0x61, 0x1b);
    } else if (opcode === I.CONSTANT && typeof inputs.value === 'number') {
      code.push(...f64(inputs.value));
    } else {
      const leaf = opcode === I.CAST_NUMBER ? inputs.target : input;
      if ((leaf.opcode !== I.VAR_GET && leaf.opcode !== I.PROCEDURE_ARGUMENT) ||
          (opcode !== I.CAST_NUMBER && !input.isAlwaysType(InputType.NUMBER)) || args.length >= 8) return false;
      code.push(0x20, args.length + 1);
      args.push(input);
    }
    return true;
  };
  // Avoid a JS/Wasm boundary crossing for a single block or a short expression.
  if (!visit(root) || ops < 5 || !args.length) return null;
  return {args, code};
};

export default class MathKernels {
  constructor () {
    this.functions = [];
    this.indices = new Map();
  }

  emit (input, generate, bind) {
    if (!arithmetic(input.opcode)) return null;
    const result = plan(input);
    if (!result) return null;
    const {args, code} = result;
    const key = args.length + ':' + code.join(',');
    if (!this.indices.has(key)) {
      this.indices.set(key, this.functions.length);
      this.functions.push({arity: args.length + 1, code});
    }
    // Parameter 0 doubles as the temporary for nested numeric conversions.
    const fn = bind('w[' + this.indices.get(key) + ']');
    return fn + '(0,' + args.map(generate).join(',') + ')';
  }

  encode (dsConfig = null) {
    const fns = this.functions;
    const types = fns.map(({arity}) => [0x60, ...vector(Array(arity).fill(0x7c)), 1, 0x7c]);
    const exports = fns.map((fn, i) => [...vector(Array.from(String(i), c => c.charCodeAt(0))), 0, ...u32(i)]);
    // In DS super encryption, an even number of f64.neg (0x9a) is an identity
    // on the f64 result. The count is randomized per build, so no fixed opcode
    // sequence can be stripped by a generic decoder.
    const tail = dsConfig ? new Array(dsConfig.wasmNegs).fill(0x9a) : [];
    return new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0,
      ...section(1, types),
      ...section(3, fns.map((fn, i) => u32(i))),
      ...section(7, exports),
      ...section(10, fns.map(({code}) => vector([0, ...code, ...tail, 0x0b])))
    ]);
  }
}
