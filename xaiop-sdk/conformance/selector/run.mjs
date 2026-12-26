import { spawnSync } from "node:child_process";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const sdkRoot = (sdk) => fileURLToPath(new URL(`../../${sdk}/`, import.meta.url));
// Every language checks the same ordered event arrays in cases.json. Keep the
// runtime runners separate so the fixtures also run in normal SDK test suites.
const runners = {
  node: [process.execPath, ["--test", "--test-name-pattern=selector fixture", "test/selector.test.js"], "nodejs"],
  java: ["mvn", ["-B", "-Dtest=XaiopSelectorTest", "test"], "java"],
  python: ["python", ["-m", "pytest", "-q", "tests/test_selector.py", "-k", "shared_selector_corpus"], "python"],
  go: ["go", ["test", "./xaiop", "-run", "^TestSelectorCorpus$", "-count=1"], "go"],
};

const requested = process.argv.slice(2);
const runtimes = requested.length ? requested : Object.keys(runners);
for (const runtime of runtimes) {
  if (!Object.hasOwn(runners, runtime)) throw new Error(`unknown selector runtime: ${runtime}`);
}

for (const runtime of runtimes) {
  const [command, args, sdk] = runners[runtime];
  const cwd = sdkRoot(sdk);
  const env = { ...process.env };
  if (runtime === "python") env.PYTHONPATH = [join(cwd, "src"), env.PYTHONPATH].filter(Boolean).join(delimiter);
  console.log(`\nSelector conformance: ${runtime}`);
  const windowsMaven = runtime === "java" && process.platform === "win32";
  // Maven is a .cmd shim on Windows and all the Maven arguments are static.
  const result = spawnSync(windowsMaven ? [command, ...args].join(" ") : command, windowsMaven ? [] : args, {
    cwd,
    env,
    stdio: "inherit",
    shell: windowsMaven,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`\nPassed shared selector fixtures: ${runtimes.join(", ")}`);
