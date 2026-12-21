import {InputOpcode as I, InputType, StackOpcode as S} from 'scratch-vm/src/compiler/enums';
import Cast from 'scratch-vm/src/util/cast';

// undefined means unknown. Never evaluate arbitrary source or speculate on
// random, timers, list indexing, extension calls, or an operation that yields.
const scalar = value => {
  if (Number.isFinite(value) || typeof value === 'boolean') return value;
  if (typeof value === 'string' && value.length <= 8192) return value;
};
const unary = new Map([
  [I.OP_ABS, Math.abs], [I.OP_FLOOR, Math.floor], [I.OP_CEILING, Math.ceil],
  [I.OP_ROUND, Math.round], [I.OP_SQRT, Math.sqrt]
]);
const pairs = new Map([
  [I.OP_ADD, (a, b) => a + b], [I.OP_SUBTRACT, (a, b) => a - b],
  [I.OP_MULTIPLY, (a, b) => a * b], [I.OP_DIVIDE, (a, b) => a / b],
  [I.OP_MOD, (a, b) => {
    const r = a % b;
    return r / b < 0 ? r + b : r;
  }],
  [I.OP_JOIN, (a, b) => String(a) + String(b)],
  [I.OP_AND, (a, b) => a && b], [I.OP_OR, (a, b) => a || b],
  [I.OP_EQUALS, (a, b) => Cast.compare(a, b) === 0],
  [I.OP_GREATER, (a, b) => Cast.compare(a, b) > 0],
  [I.OP_LESS, (a, b) => Cast.compare(a, b) < 0]
]);

export const fold = (input, resolve, args = null) => {
  let remaining = 192;
  const visit = node => {
    if (!node || node.yields || --remaining < 0) return;
    const op = node.opcode;
    const src = node.inputs;
    if (op === I.CONSTANT) return scalar(src.value);
    if (op === I.VAR_GET) return scalar(resolve(src.variable));
    if (op === I.PROCEDURE_ARGUMENT) return args ? scalar(args[src.index]) : undefined;
    if (pairs.has(op)) {
      const a = visit(src.left);
      if (a === undefined) return;
      const b = visit(src.right);
      if (b === undefined) return;
      return scalar(pairs.get(op)(a, b));
    }
    if (unary.has(op)) {
      const value = visit(src.value);
      if (typeof value === 'number') return scalar(unary.get(op)(value));
      return;
    }
    if (op === I.OP_LENGTH || op === I.OP_CONTAINS || op === I.OP_LETTER_OF) {
      const str = visit(src.string);
      if (typeof str !== 'string') return;
      if (op === I.OP_LENGTH) return str.length;
      if (op === I.OP_CONTAINS) {
        const sub = visit(src.contains);
        // Restrict case folding to code points with stable browser semantics.
        if (typeof sub === 'string' && !/[^\x00-\x7f]/.test(str + sub)) {
          return str.toLowerCase().includes(sub.toLowerCase());
        }
        return;
      }
      const index = visit(src.letter);
      if (Number.isInteger(index)) {
        const letter = str[index - 1] || '';
        // Avoid passing an unpaired surrogate into the string encoder.
        if (!/[\uD800-\uDFFF]/.test(letter)) return letter;
      }
      return;
    }
    if (op === I.OP_NOT) {
      const val = visit(src.operand);
      if (val !== undefined) return !val;
      return;
    }
    if (op === I.CAST_STRING || op === I.CAST_BOOLEAN || op === I.CAST_NUMBER ||
        op === I.CAST_NUMBER_OR_NAN || op === I.CAST_NUMBER_INDEX) {
      const value = visit(src.target);
      if (value === undefined) return;
      if (op === I.CAST_STRING) return String(value);
      if (op === I.CAST_BOOLEAN) return Cast.toBoolean(value);
      if (op === I.CAST_NUMBER_INDEX) return Number(value) | 0;
      if (op === I.CAST_NUMBER_OR_NAN) return scalar(Number(value));
      if (src.target.isAlwaysType(InputType.BOOLEAN_INTERPRETABLE)) return +Cast.toBoolean(value);
      if (src.target.isAlwaysType(InputType.NUMBER_OR_NAN)) return scalar(value);
      return scalar(+value || 0);
    }
  };
  return visit(input);
};

export const literalSource = (value, literal) => {
  if (typeof value === 'string') return literal(value);
  if (typeof value === 'boolean') return String(value);
  return Object.is(value, -0) ? '(-0)' : '(' + value + ')';
};

// A sequence of pure private assignments has no interaction with other
// threads. Every intermediate read must fold before we can discard its store.
// Never mutate the shared VM IR, which can be reused by multiple entries.
export const foldAssignments = (stack, link) => {
  const blocks = [];
  const known = new Map();
  const resolve = variable => known.has(variable.id) ?
    known.get(variable.id).value : link.constantFor(link.index, variable);
  for (const block of stack.blocks) {
    if (block.opcode !== S.VAR_SET || block.yields || !link.isPrivate(link.index, block.inputs.variable)) {
      // The test is evaluated once, before either branch or the first iteration.
      // No facts about a previous store flow into the body or past the block.
      let emitted = block;
      if (known.size && (block.opcode === S.CONTROL_IF_ELSE || block.opcode === S.CONTROL_REPEAT)) {
        const test = block.opcode === S.CONTROL_IF_ELSE ? block.inputs.condition : block.inputs.times;
        const value = fold(test, resolve);
        if (value !== undefined) emitted = {...block, releaseTest: value};
      }
      known.clear();
      blocks.push(emitted);
      continue;
    }
    const {variable, value} = block.inputs;
    const result = fold(value, resolve);
    if (result === undefined) {
      known.clear();
      blocks.push(block);
      continue;
    }
    const previous = known.get(variable.id);
    if (previous) {
      blocks[previous.index] = null;
      link.report.eliminatedStores++;
    }
    known.set(variable.id, {value: result, index: blocks.length});
    const input = value.opcode === I.CONSTANT ? value : {...value, releaseValue: result};
    blocks.push({...block, inputs: {...block.inputs, value: input}});
  }
  return {...stack, blocks: blocks.filter(Boolean)};
};
