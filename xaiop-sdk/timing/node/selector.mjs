import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const fixtures = {
  "sparse-escaped": { rows: 6_000, phases: 12, body: "word\\nword\\\\".repeat(150) },
  "sparse-short": { rows: 30_000, phases: 12, body: "short" },
  "dense-short": { rows: 8_000, phases: 1, body: "short", dense: true },
  "dense-phases": { rows: 12_000, phases: 12, body: "short", dense: true },
  "structure-only": { rows: 60_000, phases: 12, emptyRows: true },
};
const modes = ["all", "data"];
const MiB = 1024 ** 2;

function measure(XaiopSelector, fixture, operators) {
  const { rows, phases, body, dense, emptyRows } = fixture;
  const perPhase = rows / phases;
  const chunks = [];
  for (let phase = 0; phase < phases; phase++) {
    let text = phase === 0 ? ">\n>meta\nname:demo\n.\n>rows-\n" : "@rows\n";
    for (let i = phase * perPhase; i < (phase + 1) * perPhase; i++) {
      if (emptyRows && i !== rows - 1) text += ">\n<\n";
      else text += `>\nid:${i}\nname:row${i}\npayload:${body ?? ""}\n<\n`;
    }
    chunks.push(Buffer.from(text + ".\n"));
  }
  const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const path = dense ? ["rows"] : ["rows", rows - 1, "name"];

  function run(sampleMemory = false) {
    let firstMs;
    let last;
    let count = 0;
    let sampledPeak = 0;
    const selector = new XaiopSelector({ operators })
      .subscribe(["meta", "name"], { onValue() { firstMs ??= performance.now() - start; count++; } })
      .subscribe(path, { onValue(value) { last = dense ? value.at(-1).name : value; count++; } });
    const before = sampleMemory ? process.memoryUsage().heapUsed : 0;
    const start = performance.now();
    for (const chunk of chunks) {
      selector.push(chunk);
      if (sampleMemory) sampledPeak = Math.max(sampledPeak, process.memoryUsage().heapUsed - before);
    }
    const elapsed = performance.now() - start;
    let retained = 0;
    if (sampleMemory) {
      global.gc();
      retained = Math.max(0, process.memoryUsage().heapUsed - before);
    }
    selector.finish();
    assert.equal(last, `row${rows - 1}`);
    assert.equal(count, phases + 1 + (dense ? phases : 1));
    return { elapsed, firstMs, sampledPeak, retained };
  }

  for (let i = 0; i < 4; i++) run();
  global.gc();
  const memory = run(true);
  const samples = [];
  for (let i = 0; i < 9; i++) {
    global.gc();
    samples.push(run());
  }
  const median = (key) => samples.map((run) => run[key]).sort((a, b) => a - b)[4];
  console.log(JSON.stringify({
    MiB: size / MiB,
    ms: median("elapsed"),
    MiBps: (size / MiB) / (median("elapsed") / 1000),
    firstMs: median("firstMs"),
    sampledHeapMiB: memory.sampledPeak / MiB,
    retainedHeapMiB: memory.retained / MiB,
  }));
}

const [name, operators, entry] = process.argv.slice(2);
if (name && name !== "--baseline") {
  const { XaiopSelector } = await import(entry ?? "../../nodejs/dist/core/index.js");
  measure(XaiopSelector, fixtures[name], operators);
} else {
  const baseline = name === "--baseline" ? pathToFileURL(operators).href : undefined;
  console.log(`Node ${process.version} (${process.platform}/${process.arch}), median of 9 runs, memory sampled at phase feeds`);
  const results = [];
  for (const name of Object.keys(fixtures)) {
    const comparisons = baseline ? [["data", baseline], ["data"], ["all"]] : modes.map((mode) => [mode]);
    for (const [operators, entry] of comparisons) {
      const args = ["--expose-gc", fileURLToPath(import.meta.url), name, operators];
      if (entry) args.push(entry);
      const child = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      const mode = entry ? "data-before" : operators;
      results.push({ fixture: name, operators: mode, ...Object.fromEntries(Object.entries(result).map(([k, v]) => [k, +v.toFixed(3)])) });
    }
  }
  console.table(results);
}
