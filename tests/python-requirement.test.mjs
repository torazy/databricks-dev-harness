// 試験用 Python の判定（tests/helpers/python.mjs）を spawn せずに検査する。
// 規則: HARNESS_TEST_PYTHON が設定されていればそれだけを試し、動かなければ fail。
// 未設定なら python → python3 → py -3 の順。見つからなければ HARNESS_REQUIRE_PYTHON が有効なら fail、無効なら skip。
import assert from "node:assert/strict";
import test from "node:test";
import { pythonCandidates } from "../tools/lib/databricks.mjs";
import { PYTHON_SKIP_REASON, requirePython, requirePythonEnabled, resolvePython } from "./helpers/python.mjs";

function probeOf(available) {
  const tried = [];
  const probe = (command, prefix) => { tried.push([command, ...prefix].join(" ")); return available.includes(command); };
  return { probe, tried };
}

function fakeTest() {
  const skipped = [];
  return { skipped, skip(message) { skipped.push(message); } };
}

test("探索順は doctor と試験で同じ: python → python3 → py -3、HARNESS_TEST_PYTHON があればそれだけ", () => {
  assert.deepEqual(pythonCandidates({}), [["python", []], ["python3", []], ["py", ["-3"]]]);
  assert.deepEqual(pythonCandidates({ HARNESS_TEST_PYTHON: " C:/Python312/python.exe " }), [["C:/Python312/python.exe", []]]);
  assert.deepEqual(pythonCandidates({ HARNESS_TEST_PYTHON: "" }), pythonCandidates({}));
});

test("HARNESS_TEST_PYTHON が動けばそれを使い、他の候補は試さない", () => {
  const { probe, tried } = probeOf(["/opt/contract/bin/python3.12"]);
  const resolution = resolvePython({ HARNESS_TEST_PYTHON: "/opt/contract/bin/python3.12" }, probe);
  assert.deepEqual(resolution, { outcome: "use", command: "/opt/contract/bin/python3.12", prefix: [] });
  assert.deepEqual(tried, ["/opt/contract/bin/python3.12"]);
});

test("HARNESS_TEST_PYTHON が動かなければ fail にし、python / python3 / py へ黙って切り替えない", () => {
  const { probe, tried } = probeOf(["python", "python3", "py"]);
  const resolution = resolvePython({ HARNESS_TEST_PYTHON: "__no_python__" }, probe);
  assert.equal(resolution.outcome, "fail");
  assert.match(resolution.message, /HARNESS_TEST_PYTHON=__no_python__/);
  assert.deepEqual(tried, ["__no_python__"]);
  const t = fakeTest();
  assert.throws(() => requirePython(t, { env: { HARNESS_TEST_PYTHON: "__no_python__" }, probe }), { name: "AssertionError", message: /HARNESS_TEST_PYTHON=__no_python__/ });
  assert.deepEqual(t.skipped, []);
});

test("未設定なら python → python3 → py -3 の順に試し、最初に動いたものを使う", () => {
  const { probe, tried } = probeOf(["python3"]);
  assert.deepEqual(resolvePython({}, probe), { outcome: "use", command: "python3", prefix: [] });
  assert.deepEqual(tried, ["python", "python3"]);
  const launcher = probeOf(["py"]);
  assert.deepEqual(resolvePython({}, launcher.probe), { outcome: "use", command: "py", prefix: ["-3"] });
  assert.deepEqual(launcher.tried, ["python", "python3", "py -3"]);
  const t = fakeTest();
  assert.deepEqual(requirePython(t, { env: {}, probe: launcher.probe }), { command: "py", prefix: ["-3"] });
  assert.deepEqual(t.skipped, []);
});

test("見つからず HARNESS_REQUIRE_PYTHON が無効なら理由付きで skip する", () => {
  for (const env of [{}, { HARNESS_REQUIRE_PYTHON: "" }, { HARNESS_REQUIRE_PYTHON: "0" }, { HARNESS_REQUIRE_PYTHON: "false" }]) {
    const { probe, tried } = probeOf([]);
    assert.deepEqual(resolvePython(env, probe), { outcome: "skip", message: PYTHON_SKIP_REASON }, JSON.stringify(env));
    assert.deepEqual(tried, ["python", "python3", "py -3"]);
    const t = fakeTest();
    assert.equal(requirePython(t, { env, probe }), null);
    assert.deepEqual(t.skipped, [PYTHON_SKIP_REASON]);
  }
  assert.match(PYTHON_SKIP_REASON, /HARNESS_TEST_PYTHON/);
  assert.match(PYTHON_SKIP_REASON, /HARNESS_REQUIRE_PYTHON=1/);
});

test("見つからず HARNESS_REQUIRE_PYTHON が有効なら fail にする（CI の設定）", () => {
  for (const value of ["1", "true", "yes"]) {
    assert.equal(requirePythonEnabled(value), true, value);
    const { probe } = probeOf([]);
    const resolution = resolvePython({ HARNESS_REQUIRE_PYTHON: value }, probe);
    assert.equal(resolution.outcome, "fail", value);
    assert.match(resolution.message, /HARNESS_REQUIRE_PYTHON/);
    const t = fakeTest();
    assert.throws(() => requirePython(t, { env: { HARNESS_REQUIRE_PYTHON: value }, probe }), { name: "AssertionError", message: /Python 3\.10\+ not found/ });
    assert.deepEqual(t.skipped, []);
  }
  for (const value of [undefined, "", "0", "false", "no", "off"]) assert.equal(requirePythonEnabled(value), false, String(value));
});
