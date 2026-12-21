// Run after build-node-prod. Measures VM work, excluding rendering and file I/O.
const path = require('path');
const fs = require('fs');
const {performance} = require('perf_hooks');
const assert = require('assert');
const {Packager, loadProject} = require('../../dist/packager');
const VM = require('scratch-vm');
const Storage = require('@turbowarp/scratch-storage');
const JSZip = require('@turbowarp/jszip');
const loadRelease = require('../../src/common/zero-runtime');

async function measure (zeroBreach) {
  const pack = new Packager();
  pack.project = await loadProject(fs.readFileSync(path.join(__dirname, 'projects/zero-release.sb3')));
  pack.options.target = 'zip';
  pack.options.compiler.compiledProject = true;
  pack.options.compiler.zeroBreach = zeroBreach;
  const result = await pack.package();
  const zip = await JSZip.loadAsync(result.data);
  const vm = new VM();
  vm.attachStorage(new Storage());
  try {
    if (zeroBreach) {
      await loadRelease(vm, await zip.file('release.o2').async('uint8array'), pack._releaseKey);
    } else {
      const project = JSON.parse(await zip.file('compiled-project.json').async('string'));
      const archive = await JSZip.loadAsync(await zip.file('project.zip').async('uint8array'));
      await vm.loadCompiledProject(project, archive);
    }
    vm.setTurboMode(true);
    const times = [];
    const run = () => {
      vm.greenFlag();
      for (let tick = 0; tick < 500 && vm.runtime.threads.length; tick++) vm.runtime._step();
      assert.strictEqual(vm.runtime.threads.length, 0);
    };
    for (let round = -10; round < 31; round++) {
      const start = performance.now();
      run();
      if (round >= 0) times.push(performance.now() - start);
      const values = Object.values(vm.runtime.getTargetForStage().variables).map(v => v.value);
      assert(values.includes(80083) && values.includes(10001));
    }
    times.sort((a, b) => a - b);
    return {mode: zeroBreach ? 'ZeroBreach' : 'v1', zipBytes: result.data.length,
      medianMs: +times[15].toFixed(3), p95Ms: +times[29].toFixed(3)};
  } finally {
    vm.quit();
  }
}

(async () => {
  console.table([await measure(false), await measure(true)]);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
