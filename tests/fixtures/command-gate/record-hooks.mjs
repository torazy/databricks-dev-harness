// 今の deny の試験の入力（deny-inputs.json）を集めるための、module の load の hook。
// tools/lib/command-policy.mjs の commandViolation と tools/lib/edit-records.mjs の productShellDenial を、読み込む時に包み、
// 呼び出しと結果を、環境変数 COMMAND_GATE_RECORD_DIR のフォルダーへ JSON の行で書く（プロセス・スレッドごとに別のファイル。行が混ざらないため）。
// ハーネスのファイルは変えない（読み込んだ source の写しを書き換えるだけ）。環境変数が無い時は何も書かない。
// 読み込み方: node --import=<record.mjs の file URL>（record.mjs がこの hook を登録する）。regenerate.mjs が NODE_OPTIONS で渡す。
// 1 行の形: { fn, shell, text, result（理由の文。deny でなければ null）, sql（opts.sql の有無）, unattended（unattendedDeny の有無）, frozen?（productShellDenial の deny の時、承認済みの審判の凍結のパス） }
const COMMAND_POLICY = 'tools/lib/command-policy.mjs';
const EDIT_RECORDS = 'tools/lib/edit-records.mjs';

const LOGGER = `
import { appendFileSync as __gateAppend, mkdirSync as __gateMkdir } from 'node:fs';
import { join as __gateJoin } from 'node:path';
import { threadId as __gateThread } from 'node:worker_threads';
const __gateLog = (entry) => {
  const dir = process.env.COMMAND_GATE_RECORD_DIR;
  if (!dir) return;
  try {
    __gateMkdir(dir, { recursive: true });
    __gateAppend(__gateJoin(dir, \`\${process.pid}-\${__gateThread}.jsonl\`), JSON.stringify(entry) + '\\n');
  } catch {}
};
`;

const COMMAND_VIOLATION = `
export function commandViolation(text, opts) {
  const value = __gateOrig_commandViolation(text, opts);
  __gateLog({
    fn: 'commandViolation', shell: opts?.shell ?? 'bash', text: String(text ?? ''), result: value ?? null,
    sql: Boolean(opts?.sql), unattended: Array.isArray(opts?.unattendedDeny) && opts.unattendedDeny.length > 0,
  });
  return value;
}
// 分類のため（regenerate.mjs が読む）。読み込んだ source の写しの末尾にだけ足す（command-policy.mjs のファイルは変えない）。
export { REASON as __commandGateReasons };
`;

const PRODUCT_SHELL_DENIAL = `
export async function productShellDenial(root, command, input, shell, opts) {
  const value = await __gateOrig_productShellDenial(root, command, input, shell, opts);
  const entry = { fn: 'productShellDenial', shell: shell ?? 'bash', text: String(command ?? ''), result: value ?? null, sql: false, unattended: false };
  if (value) {
    const { paths } = await frozenVerdictArtifacts(root).catch(() => ({ paths: [] }));
    if (paths.length) entry.frozen = [...paths].sort();
  }
  __gateLog(entry);
  return value;
}
`;

function wrap(source, name, isAsync, tail) {
  const pattern = new RegExp(`export ${isAsync ? 'async ' : ''}function ${name}\\(`);
  if (!pattern.test(source)) throw new Error(`command-gate の記録: ${name} の定義が見つかりません`);
  return source.replace(pattern, `${isAsync ? 'async ' : ''}function __gateOrig_${name}(`) + LOGGER + tail;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.startsWith('file:')) return result;
  const path = decodeURIComponent(new URL(url).pathname).replace(/\\/g, '/');
  if (path.includes('/node_modules/')) return result;
  if (path.endsWith(`/${COMMAND_POLICY}`)) return { ...result, source: wrap(String(result.source), 'commandViolation', false, COMMAND_VIOLATION), shortCircuit: true };
  if (path.endsWith(`/${EDIT_RECORDS}`)) return { ...result, source: wrap(String(result.source), 'productShellDenial', true, PRODUCT_SHELL_DENIAL), shortCircuit: true };
  return result;
}
