import BlockType from 'scratch-vm/src/extension-support/block-type';

// The compiler needs block shapes, not a WebGL context or a localStorage
// namespace. Only use literal getInfo() declarations for embedded scripts.
// In particular, do not evaluate constructors to discover their metadata.
const property = (object, key) => {
  if (!object || object.type !== 'ObjectExpression') return;
  const field = object.properties.find(p => p.type === 'ObjectProperty' && !p.computed &&
    (p.key.name || p.key.value) === key);
  return field && field.value;
};

const stringValue = node => node && node.type === 'StringLiteral' ? node.value : undefined;

const blockTypeOf = node => {
  if (!node) return;
  if (node.type === 'StringLiteral') {
    return node.value === 'boolean' ? BlockType.BOOLEAN : node.value;
  }
  // Scratch.BlockType.REPORTER, Scratch.BlockType.COMMAND, etc.
  const object = node.object;
  if (node.type === 'MemberExpression' && !node.computed && object.type === 'MemberExpression' &&
      !object.computed && object.object.name === 'Scratch' && object.property.name === 'BlockType') {
    return BlockType[node.property.name];
  }
};

const readBlocks = (source, id, required) => {
  const {parse} = require('@babel/parser');
  const {traverseFast} = require('@babel/types');
  const ast = parse(source, {attachComment: false});
  const catalogs = [];
  traverseFast(ast, node => {
    if (node.type !== 'ClassMethod' || node.key.name !== 'getInfo' || node.computed) return;
    for (const statement of node.body.body) {
      if (statement.type !== 'ReturnStatement' || stringValue(property(statement.argument, 'id')) !== id) continue;
      const blocks = property(statement.argument, 'blocks');
      if (blocks && blocks.type === 'ArrayExpression') catalogs.push(blocks.elements);
    }
  });
  if (catalogs.length !== 1) return;

  const blocks = new Map();
  for (const item of catalogs[0]) {
    const opcode = stringValue(property(item, 'opcode'));
    if (!required.has(opcode)) continue;
    const blockType = blockTypeOf(property(item, 'blockType'));
    if (blocks.has(opcode) || !Object.values(BlockType).includes(blockType) || property(item, 'isDynamic')) return;
    const block = {opcode, blockType};
    const edge = property(item, 'isEdgeActivated');
    if (edge && edge.type !== 'BooleanLiteral') return;
    if (edge) block.isEdgeActivated = edge.value;
    if (blockType !== BlockType.EVENT) block.func = 'compileOnly';
    blocks.set(opcode, block);
  }
  if (blocks.size === required.size) return Array.from(blocks.values());
};

export default async (vm, project) => {
  const manager = vm.extensionManager;
  const embedded = Object.entries(project.extensionURLs || {}).filter(([id, url]) =>
    /^[a-z0-9]+$/i.test(id) && !manager.isBuiltinExtension(id) && typeof url === 'string' && /^data:/i.test(url));
  if (!embedded.length) return;
  const used = new Map(embedded.map(([id]) => [id, new Set()]));
  const record = ({opcode}) => {
    if (!opcode) return;
    const split = opcode.indexOf('_');
    const required = used.get(opcode.slice(0, split));
    if (required) required.add(opcode.slice(split + 1));
  };
  for (const target of project.targets) Object.values(target.blocks || {}).forEach(record);
  (project.monitors || []).forEach(record);

  for (const [id, url] of embedded) {
    const required = used.get(id);
    if (!required.size) continue;
    const source = await (await fetch(url)).text();
    if (!/\b(window|document|localStorage|renderer)\b/.test(source)) continue;
    const blocks = readBlocks(source, id, required);
    if (!blocks) continue; // Leave dynamic or incomplete declarations to the VM.
    // Built-in registrations belong to this compiler VM only. The original
    // extensionURLs stay in the output and the player loads the real code.
    manager.addBuiltinExtension(id, class {
      getInfo () { return {id, blocks}; }
      compileOnly () { throw new Error('Cannot execute a browser extension during compilation: ' + id); }
    });
  }
};
