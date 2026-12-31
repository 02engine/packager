import {getCrypto, MAGIC} from '../../common/zero-container';

// Every DS super encryption build gets a fresh randomized descriptor. The
// player reconstructs it from an obfuscated bootstrap embedded in the HTML or
// CLI, so no two builds share magic, pepper, seed, KDF rounds, IV/AAD mixing or
// internal file names. A single unpacker script cannot match all releases.
const randomInt = (api, max) => api.getRandomValues(new Uint32Array(1))[0] % max;

const randomName = (api, prefix) => {
  const bytes = api.getRandomValues(new Uint8Array(6));
  return prefix + '_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('') + '.d';
};

const randomIdentifier = (api, prefix) => {
  const bytes = api.getRandomValues(new Uint8Array(5));
  return prefix + Array.from(bytes, b => (b % 26) + 10).join('');
};

export const createDsConfig = () => {
  const api = getCrypto();
  let magic;
  do {
    magic = (api.getRandomValues(new Uint32Array(1))[0] | 0x4f320000) >>> 0;
  } while (magic === MAGIC || magic === 0);
  return {
    magic,
    pepper: Array.from(api.getRandomValues(new Uint8Array(32))),
    seed: Array.from(api.getRandomValues(new Uint8Array(32))),
    rounds: 2 + randomInt(api, 4),
    ivMode: randomInt(api, 16),
    aadMode: randomInt(api, 32),
    names: {
      state: randomName(api, 's'),
      program: randomName(api, 'p'),
      wasm: randomName(api, 'm')
    },
    linkerName: randomIdentifier(api, '__o2_l'),
    dataName: randomIdentifier(api, '__o2_r'),
    bindMode: randomInt(api, 3),
    wasmNegs: [2, 4, 6][randomInt(api, 3)],
    obfSeed: 1 + randomInt(api, 0x7fffffff)
  };
};

// The subset of the descriptor that travels to the player. Writer-only fields
// (linker/data names, bind mode, obfuscator seed) never ship in the bootstrap.
export const dsPlayerConfig = cfg => ({
  magic: cfg.magic,
  pepper: cfg.pepper,
  seed: cfg.seed,
  rounds: cfg.rounds,
  ivMode: cfg.ivMode,
  aadMode: cfg.aadMode,
  names: cfg.names,
  wasmNegs: cfg.wasmNegs
});
