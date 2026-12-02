// 今の判定（commandViolation・productShellDenial）が deny する入力を、固定の一覧 deny-inputs.json にする。
// 関門（tools/lib/command-gate.mjs）の試験は、この一覧のすべての入力で関門が語の組を返すことを確かめる。
//
// 回し方（リポジトリの根で）: node tests/fixtures/command-gate/regenerate.mjs
//   record.mjs（record-hooks.mjs を登録する）を NODE_OPTIONS の --import で読み込んで、下の TESTS を node --test で回し、
//   2 つの関数の呼び出しと結果を一時フォルダーへ記録してから、後処理して deny-inputs.json を書き直す。ハーネスのファイルは変えない。
//   --keep: 記録の一時フォルダーを消さずに場所を出す。--from <フォルダー>: 試験を回さず、残した記録から作り直す。
// 作り直す時: 今の判定の試験（command-policy・edit-records などの deny の例）を足した・変えた時。試験が 1 つでも落ちたら一覧は書かない。
//
// 後処理の決まり:
// - SQL のツールの入力（opts.sql）は関門の対象外なので入れない。20,000 字を超える入力は大きさの検査で受けるので入れない（件数を出す）。
// - fn＋shell＋text で重複を除き、1 回でも deny なら deny とする。分類（kind）は理由の文の前方一致で REASON・PLATFORM_REASON のキー、
//   edit-records の文は種類名に戻す。分類できない文があれば失敗する（新しい理由の文を足した時は下の EDIT_KINDS などを直す）。
// - 「package.json のスクリプト「…」の中身で判定しました。」の前置きは外して script: true。unattended: true は、deny した呼び出しがすべて
//   無人の一覧（unattendedDeny）つきだった時。frozen は productShellDenial の deny の時の承認済みの審判の凍結のパス。
// - 私的な内容を入れない: OS の一時フォルダーは固定の名前（C:/tmp・C:\tmp・/c/tmp など）に、mkdtemp の乱数の末尾は XXXXXX に置き換える。
//   置き換えた後に、OS のユーザー名・ホーム・リポジトリの絶対パスが残っていれば失敗する。
// - 並びは fn・shell・text の順（文字コードの順）。大きさを優先して 1 件 1 行の JSON 配列にする。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TESTS = [
  'tests/command-policy.test.mjs', 'tests/shell-parse.test.mjs', 'tests/hooks.test.mjs', 'tests/edit-records.test.mjs',
  'tests/deploy-guidance.test.mjs', 'tests/start-process-launch.test.mjs', 'tests/scaffold-local-db.test.mjs',
];
const MAX_TEXT = 20000;
const here = new URL('./', import.meta.url);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = fileURLToPath(new URL('./deny-inputs.json', here));

// edit-records.mjs の理由の文（定数として export されていないので頭の文で見分ける）。
const EDIT_KINDS = [
  ['protected', /^「[^」]+」はハーネスの安全装置、エージェントへの指示、または専用コマンドで管理する記録のため/],
  ['settings', /^hook・エージェント・Databricksの資格情報・エディターの自動承認の設定は、安全装置のため/],
  ['scriptWrite', /^スクリプトからハーネスの安全装置・エージェントへの指示・管理記録を書き換える操作は止めています。/],
  ['frozen', /^承認済みの審判です。/],
  ['tooManyPlaces', /^場所の候補（パイプ・バックグラウンドの段の cd や、行き先の分からない cd で移りうる場所）が多すぎるため、編集対象を確認できず止めました。/],
  ['topCopy', /^プロジェクトの最上位へ、中身をまとめて写す・移す操作は/],
];
const SCRIPT_PREFIX = /^package\.json のスクリプト「[^」]*」の中身で判定しました。/;

function parseArguments(argv) {
  const options = { keep: false, from: null };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--keep') options.keep = true;
    else if (argv[index] === '--from') options.from = argv[++index];
    else throw new Error(`知らない引数: ${argv[index]}`);
  }
  return options;
}

function record() {
  const dir = mkdtempSync(join(tmpdir(), 'command-gate-record-'));
  const hook = pathToFileURL(fileURLToPath(new URL('./record.mjs', here))).href;
  const nodeOptions = [process.env.NODE_OPTIONS, `--import=${hook}`].filter(Boolean).join(' ');
  const result = spawnSync(process.execPath, ['--test', ...TESTS], {
    cwd: root, env: { ...process.env, NODE_OPTIONS: nodeOptions, COMMAND_GATE_RECORD_DIR: dir },
    encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, windowsHide: true,
  });
  const summary = String(result.stdout ?? '').split(/\r?\n/).filter(line => /^ℹ (tests|pass|fail|cancelled|duration_ms) /.test(line));
  console.log(summary.join('\n'));
  if (result.status !== 0) {
    console.error(String(result.stdout ?? '').split(/\r?\n/).filter(line => /^\s*not ok|^✖|Error/.test(line)).slice(0, 40).join('\n'));
    console.error(String(result.stderr ?? '').slice(-4000));
    throw new Error(`試験が通らなかったため一覧を書きません（終了コード ${result.status}）。記録: ${dir}`);
  }
  return dir;
}

function readRecords(dir) {
  const records = [];
  for (const name of readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort()) {
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) if (line) records.push(JSON.parse(line));
  }
  return records;
}

// ---- 分類 ----
async function classifier() {
  register(new URL('./record-hooks.mjs', here));
  const { __commandGateReasons: REASON } = await import(pathToFileURL(join(root, 'tools/lib/command-policy.mjs')).href);
  const { PLATFORM_REASON } = await import(pathToFileURL(join(root, 'tools/lib/platform.mjs')).href);
  if (!REASON) throw new Error('REASON を読めません（record-hooks.mjs の登録を確かめてください）');
  const MARK = '\u0000';
  const heads = Object.entries(REASON).map(([key, text]) => [key, text]);
  for (const [key, value] of Object.entries(PLATFORM_REASON)) {
    if (typeof value === 'string') { heads.push([`platform.${key}`, value]); continue; }
    const sample = key === 'role' ? value({ id: MARK, role: MARK, rules: { deployBy: 'human' } }, MARK, MARK) : value(MARK, MARK, MARK);
    const cut = [sample.indexOf(MARK), sample.indexOf('。') >= 0 ? sample.indexOf('。') + 1 : -1].filter(index => index > 0);
    heads.push([`platform.${key}`, sample.slice(0, Math.min(...cut))]);
  }
  return (fn, reason) => {
    let text = reason, script = false;
    while (SCRIPT_PREFIX.test(text)) { text = text.replace(SCRIPT_PREFIX, ''); script = true; }
    let kind = null;
    if (fn === 'productShellDenial') kind = EDIT_KINDS.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
    else {
      let best = '';
      for (const [key, head] of heads) if (head && text.startsWith(head) && head.length > best.length) { best = head; kind = key; }
    }
    return { kind, script };
  };
}

// ---- 私的な内容の置き換え ----
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SEP = '(?:\\\\\\\\|\\\\|/)+';
// 場所（とその実体）の書き方の揺れ（C:\…・C:/…・/c/…・/cygdrive/c/…・\\ の重ね）をまとめて拾う正規表現。
function placePatterns(place) {
  const places = new Set([place]);
  try { places.add(realpathSync.native(place)); } catch {}
  return [...places].map(value => {
    const slash = value.replace(/\\/g, '/').replace(/\/+$/, '');
    const drive = slash.match(/^([A-Za-z]):(\/.*)$/);
    const parts = (drive ? drive[2] : slash).split('/').filter(Boolean).map(escape);
    const head = drive ? `(?:${drive[1]}:|/(?:cygdrive/|mnt/)?${drive[1].toLowerCase()})` : '';
    return new RegExp(`(${head})(${SEP})${parts.join(SEP)}(?![\\w-])`, 'gi');
  });
}
function scrubber() {
  // OS の一時フォルダーは「ドライブ＋区切り＋tmp」に、ホーム（~/.claude を指す試験の入力）は ~ にする。一時フォルダーはホームの下にあることがあるので先に置き換える。
  const temps = placePatterns(tmpdir());
  const homes = placePatterns(homedir());
  // mkdtemp の乱数の末尾（前置きは - で終わる。harness-scripts-AbC123 → harness-scripts-XXXXXX）。
  const random = /((?:\\|\/)tmp(?:\\\\|\\|\/)+[\w.]+(?:-[\w.]+)*-)[A-Za-z0-9]{6}(?![A-Za-z0-9])/g;
  return text => {
    let value = text;
    for (const pattern of temps) value = value.replace(pattern, (match, head, sep) => `${head || ''}${sep}tmp`);
    for (const pattern of homes) value = value.replace(pattern, '~');
    return value.replace(random, '$1XXXXXX');
  };
}
function privateMarks() {
  const marks = new Set();
  const add = value => { if (value && value.length >= 3) { marks.add(value.toLowerCase()); marks.add(value.replace(/\\/g, '/').toLowerCase()); } };
  add(homedir()); add(root.replace(/[\\/]+$/, '')); add(tmpdir());
  try { add(userInfo().username); } catch {}
  return [...marks];
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const dir = options.from ?? record();
  const records = readRecords(dir);
  const classify = await classifier();
  const scrub = scrubber();
  const groups = new Map();
  let sqlCalls = 0;
  for (const entry of records) {
    if (entry.sql) { sqlCalls += 1; continue; }
    const text = scrub(entry.text);
    const key = `${entry.fn}\u0000${entry.shell}\u0000${text}`;
    const group = groups.get(key) ?? { fn: entry.fn, shell: entry.shell, text, denies: [] };
    if (entry.result) group.denies.push(entry);
    groups.set(key, group);
  }
  const entries = [], unknown = new Set();
  let tooLong = 0, multiKind = 0;
  for (const group of groups.values()) {
    if (!group.denies.length) continue;
    if (group.text.length > MAX_TEXT) { tooLong += 1; continue; }
    const kinds = group.denies.map(entry => ({ ...classify(group.fn, entry.result), unattended: entry.unattended, frozen: entry.frozen ?? [] }));
    for (const [index, item] of kinds.entries()) if (!item.kind) unknown.add(`${group.fn}: ${group.denies[index].result.slice(0, 120)}`);
    const chosen = [...kinds].sort((a, b) => Number(a.script) - Number(b.script) || String(a.kind).localeCompare(String(b.kind), 'en'))[0];
    if (new Set(kinds.map(item => `${item.kind}/${item.script}`)).size > 1) multiKind += 1;
    const result = { fn: group.fn, shell: group.shell, text: group.text, kind: chosen.kind };
    if (chosen.script) result.script = true;
    if (kinds.every(item => item.unattended)) result.unattended = true;
    const frozen = [...new Set(kinds.flatMap(item => item.frozen))].sort();
    if (frozen.length) result.frozen = frozen;
    entries.push(result);
  }
  if (unknown.size) throw new Error(`分類できない理由の文があります（${unknown.size} 種）:\n${[...unknown].slice(0, 20).join('\n')}`);
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  entries.sort((a, b) => compare(a.fn, b.fn) || compare(a.shell, b.shell) || compare(a.text, b.text));
  const json = `[\n${entries.map(entry => JSON.stringify(entry)).join(',\n')}\n]\n`;
  const lower = json.toLowerCase();
  const leaks = privateMarks().filter(mark => lower.includes(mark) || lower.includes(JSON.stringify(mark).slice(1, -1)));
  if (leaks.length) throw new Error(`一覧に私的な内容（一時フォルダー・ホーム・リポジトリの場所・ユーザー名）が残っています（${leaks.length} 種）。置き換えを直してください。`);
  writeFileSync(output, json);
  const count = key => Object.entries(entries.reduce((all, entry) => ({ ...all, [entry[key]]: (all[entry[key]] ?? 0) + 1 }), {})).sort(([a], [b]) => compare(a, b));
  console.log(`呼び出し ${records.length} 件（SQL のツールの入力 ${sqlCalls} 件を除外）、重複を除いた入力 ${groups.size} 件`);
  console.log(`deny ${entries.length} 件を書きました（20,000 字超で除外 ${tooLong} 件、複数の分類にまたがる入力 ${multiKind} 件）: ${Buffer.byteLength(json)} バイト`);
  console.log(`fn ごと: ${count('fn').map(([key, value]) => `${key} ${value}`).join('、')}`);
  console.log(`shell ごと: ${count('shell').map(([key, value]) => `${key} ${value}`).join('、')}`);
  console.log(`kind ごと: ${count('kind').map(([key, value]) => `${key} ${value}`).join('、')}`);
  console.log(`script ${entries.filter(entry => entry.script).length} 件、unattended ${entries.filter(entry => entry.unattended).length} 件、frozen ${entries.filter(entry => entry.frozen).length} 件`);
  if (options.keep || options.from) console.log(`記録: ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}

main().catch(error => { console.error(error.message); process.exit(1); });
