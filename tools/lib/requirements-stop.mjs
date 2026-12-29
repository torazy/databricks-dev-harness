// 会話の終わり（hook の stop）に、形 3 の要件の正本の組を 1 回だけ点検し、失敗を知らせる。
// hook（tools/agent-hook.mjs）は、この応答で組が変わった時（edit-records.mjs の requirementsChanged）だけ、このモジュールを読む。
// 書くたびには走らせない。続きの停止（stop_hook_active）では hook が呼ばない。
// 点検は requirements check のコマンドと同じ（checkRequirementSet と approvalScopeFindings）。表示を全部作り直して比べる同期の計算なので、
// worker_threads で走らせ、締め切りを過ぎたら worker を止めて null（止めない）にし、stderr に確かめ方を 1 行出す。例外・段が決まらない時は黙って null。
// 締め切りは、形 3 の組があるかを読む時間（hasFormat3Set）と worker の合計に効く。
// 上の 2 つの重いモジュールは worker の中だけで読む（hook の stop の普段の時間を延ばさない）。
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { cleanInline, exists, pathInside } from './shared.mjs';
import { FORMAT_READ_BATCH, FORMAT_READ_LIMIT, STOP_HOOK_BUDGET_MS, isFormat3File } from './document-format.mjs';
// 次の手の文（依存の無い小さなモジュール。hook の stop の普段の時間を延ばさない）。
import { AI_FILL_CODES, BEFORE_BRIEF_CODE, VIEWS_AFTER_UPDATE_NOTE, requirementsNextSteps, setWithoutIntakeLine, unownedPending } from './requirements-next-steps.mjs';
// 骨子の合意の前に書かれた文書（依頼の記録と置き場の先頭だけを読む軽いモジュール。worker の外で読む）。
import { writtenBeforeBrief } from './intake-brief.mjs';

const REQUIREMENTS_SET = 'docs/product/requirements';
// 点検の締め切り（worker の起動を含む）。stop の hook の timeout は Claude Code・Copilot とも 10 秒で、
// 作業の記録の確認（lock の待ち 2 秒・Git 3 秒）と並ぶので、点検は 3 秒で打ち切る。
export const REQUIREMENTS_STOP_DEADLINE_MS = 3000;
// hook の起動からの持ち時間。点検の締め切りは、これの残りと REQUIREMENTS_STOP_DEADLINE_MS の短い方。
// 終了時の組の指紋（edit-records.mjs の requirementsChanged）と同じ値を共有する（document-format.mjs）。
export const REQUIREMENTS_STOP_HOOK_BUDGET_MS = STOP_HOOK_BUDGET_MS;
const SHOWN_ERRORS = 3;
// 形 3 の組があるかを読む時に同時に開くファイルの数（hasFormat3Set）は FORMAT_READ_BATCH（document-format.mjs。指紋と共有）。
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * 形 3 の要件の段（tier）。docs/product/intake/<依頼>/intake.json のうち tier が 2 か 3 の依頼の記録の、
 * 作った時刻（createdAt）が最も新しい物の tier（同じ時刻なら id の大きい物）。読めない記録は数えない。1 件も無ければ null。
 * board（project-board-answers.mjs の requirementTier）もこれを使う。
 * @returns {Promise<2|3|null>}
 */
export async function latestRequirementTier(root) {
  // pathInside は呼ぶたびにファイルシステムを見る（existsSync・realpathSync）ので、ループの外で 1 回だけ呼ぶ。
  let intake;
  let entries;
  try { intake = pathInside(root, 'docs/product/intake'); entries = await readdir(intake, { withFileTypes: true }); }
  catch { entries = []; }
  let best = null;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    let manifest;
    try { manifest = JSON.parse((await readFile(join(intake, entry.name, 'intake.json'), 'utf8')).replace(/^﻿/, '')); }
    catch { continue; }
    if (!isObject(manifest) || ![2, 3].includes(manifest.tier)) continue;
    const key = [String(manifest.createdAt ?? ''), String(manifest.id ?? entry.name)];
    if (!best || key[0] > best.key[0] || (key[0] === best.key[0] && key[1] > best.key[1])) best = { key, tier: manifest.tier };
  }
  return best ? best.tier : null;
}

// 組の直下に形 3 の文書（doc_format: 3）が 1 つでもあるか。形 2 の文書だけの案件は点検しない。
// 読むのは直下の .md の先頭 FORMAT_READ_LIMIT 件の、それぞれ先頭の FORMAT_HEAD_BYTES だけ（指紋と同じ上限。document-format.mjs）。
// until（performance.now() の絶対時刻）を過ぎたら読むのをやめて null を返す（形 3 の組があるか決まらない）。
// pathInside は呼ぶたびにファイルシステムを見る（existsSync・realpathSync）ので、ループの外で 1 回だけ呼ぶ。
// 1 件ずつ開くと開く待ちが積み重なる（Windows で 1 件 1 ミリ秒前後）ので、FORMAT_READ_BATCH 件ずつまとめて読み、まとまりの間で時刻を見る。
/** @returns {Promise<boolean|null>} */
export async function hasFormat3Set(root, { until = Infinity } = {}) {
  let set;
  let names;
  try { set = pathInside(root, REQUIREMENTS_SET); names = await readdir(set); } catch { return false; }
  const files = names.filter(name => /\.md$/i.test(name)).slice(0, FORMAT_READ_LIMIT);
  for (let start = 0; start < files.length; start += FORMAT_READ_BATCH) {
    if (performance.now() >= until) return null;
    const found = await Promise.all(files.slice(start, start + FORMAT_READ_BATCH).map(name => isFormat3File(join(set, name))));
    if (found.includes(true)) return true;
  }
  return false;
}

/**
 * 点検を worker で走らせる。返す値: { errors }、締め切りを過ぎた時は { timedOut: true }、worker が落ちた時は { error }。
 * @param {string} root
 * @param {2|3} tier
 * @param {number} deadline ミリ秒（worker の起動を含む）
 */
export function requirementsCheckWithin(root, tier, deadline = REQUIREMENTS_STOP_DEADLINE_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(new URL(import.meta.url), { workerData: { requirementsStop: true, root, tier } });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve(value);
    };
    const timer = setTimeout(() => finish({ timedOut: true }), Math.max(0, deadline));
    worker.on('message', (message) => finish(message?.error ? { error: message.error } : message));
    worker.on('error', (error) => finish({ error: error?.message ?? String(error) }));
    worker.on('exit', (code) => finish({ error: `要件の点検の worker が結果を返さずに終わりました（終了コード ${code}）` }));
  });
}

// 失敗の知らせ（block の理由）。件数・code の一覧・先頭の数件・確かめ方だけを短く書く。notices は出さない。
// 失敗が表示の違い（views-differ）だけの時（intake create の直後で表示がまだ無い時など）は、表示を作る手を先に書く。
// 骨子の合意の前に書かれた文書（written-before-brief）がある時は、「骨子の問いを人に出して止まる」と依頼ごとの次の手を先に書く
// （brief は骨子の合意の前の依頼。writtenBeforeBrief の intakes）。失敗がそれだけの時は、点検を 0 件にする手ではなく、
// 書いた文書を消して問いを出して終える手を書く（雛形を埋める向きへ進ませない）。
// 出どころの分からない文書が残る間（writtenBeforeBrief の unowned の本数が 1 本以上）は、その次の手を理由の先頭に書き、雛形を埋める手と
// 「失敗が 0 件になったことを確かめて」の締めの文を書かない（人に聞く前に書いた文書を埋めて点検を通す向きへ進ませない）。
// 前からある正本への編集かもしれないので、組の点検の直し方（表示の作り直し・正本の行の直し）は但し書きつきで出し、締めの文も条件つきにする。
// 本数が 0 本の時（前からある組と分かった）は、先頭に弱い知らせを 1 行足すだけで、ほかは印の無い時と同じ。
// together（requirements-approval.mjs の scopeTogetherNotice）がある時は、まとめて確かめられる依頼の要確認（同じ差が依頼の数だけ並ぶ）を
// 1 行にまとめ、まとめて確かめる次の手を足す（件数と code の一覧は今までどおり）。
export function requirementsStopMessage(errors, tier, { brief = [], unowned = null, together = null } = {}) {
  const pending = unownedPending(unowned);
  const codes = [...new Set(errors.map(entry => entry.code))];
  const bundled = new Set(Array.isArray(together?.sessions) ? together.sessions : []);
  const inBundle = entry => entry.code === 'approval-scope-changed' && typeof entry.session === 'string' && bundled.has(entry.session);
  const firstBundled = errors.findIndex(inBundle);
  // 並べる失敗: まとめた物は、最初に出た所に 1 件だけ置く。
  const listed = firstBundled < 0 ? errors : errors.flatMap((entry, index) => (!inBundle(entry) ? [entry] : index === firstBundled ? [{ code: entry.code, detail: together.summary, together: true }] : []));
  const viewsOnly = codes.length === 1 && codes[0] === 'views-differ';
  const beforeBrief = codes.includes(BEFORE_BRIEF_CODE);
  const beforeBriefOnly = beforeBrief && codes.length === 1;
  const shown = listed.slice(0, SHOWN_ERRORS).map(entry => {
    const place = [entry.document ?? entry.path, entry.line ? `${entry.line} 行` : null].filter(Boolean).join(' ');
    return `- ${entry.code}${place ? `（${place}）` : ''}: ${cleanInline(String(entry.detail ?? '')).slice(0, entry.together ? 400 : 160)}`;
  });
  return [
    ...(unowned ? [setWithoutIntakeLine(unowned)] : []),
    `要件の正本の組（${REQUIREMENTS_SET}）がこの応答で変わり、点検に失敗が ${errors.length} 件あります（${codes.join('、')}）。`,
    ...shown,
    ...(listed.length > SHOWN_ERRORS ? [`- ほか ${listed.length - SHOWN_ERRORS} 件`] : []),
    ...(firstBundled >= 0 && typeof together.line === 'string' ? [together.line] : []),
    // 骨子の合意の前に書かれた文書がある時は、requirements check の stderr と同じ次の手（骨子の問いを人に出して止まる）。
    ...(beforeBrief ? requirementsNextSteps([BEFORE_BRIEF_CODE], tier, { brief }) : []),
    // AI が埋める物が残る時は、requirements check の stderr と同じ次の手（雛形を埋める・回答の画面はまだ渡さない）。
    ...(!pending && codes.some(code => AI_FILL_CODES.includes(code)) ? requirementsNextSteps(codes.filter(code => AI_FILL_CODES.includes(code)), tier) : []),
    // 出どころの分からない文書が残る間の、組の点検の直し方（雛形を埋める手は除く。但し書きつき）。
    ...(pending ? requirementsNextSteps(codes.filter(code => !AI_FILL_CODES.includes(code) && code !== BEFORE_BRIEF_CODE), tier, { unowned }) : []),
    pending
      ? `終了する前に、先頭の次の手のとおりにしてこの応答を終えてください（人に聞く前に書いた文書なら消すか置き場の外へ移し、依頼の言い直しと最初の問いを会話に出す。前からある正本なら、そのままにして人に確かめる）。前からある正本への編集は、今までどおり点検の失敗を直してかまいません（表示だけが古い時は node tools/harness.mjs requirements views --tier ${tier} --write で作り直す。雛形の行を AI の案で埋めることは、骨子の合意の前にはしない）。この会話で人に聞く前に書いた文書には、書き足したり、雛形を埋めて点検を通そうとしたりしないでください。利用者にコマンドの実行を頼まないでください。`
      : beforeBriefOnly
      ? '終了する前に、骨子の合意の前に書いた文書を消すか置き場の外へ移し、骨子の問い（依頼の言い直しと、出どころの無い項目の問い）を会話に出してこの応答を終えてください。要件の文書を書き足したり、雛形を埋めて点検を通そうとしたりしないでください。利用者にコマンドの実行を頼まないでください。'
      : viewsOnly
      ? `失敗は表示が無いか正本と違うことだけです。表示は正本から道具が作る物なので、終了する前に node tools/harness.mjs requirements views --tier ${tier} --write で表示を作り、node tools/harness.mjs requirements check --tier ${tier} で失敗が 0 件になったことを確かめてください（表示を手で直さない。この失敗は${VIEWS_AFTER_UPDATE_NOTE}）。利用者にコマンドの実行を頼まないでください。`
      : `終了する前に正本か表示を直し、node tools/harness.mjs requirements check --tier ${tier} で失敗が 0 件になったことを確かめてください（表示だけが古い時は requirements views --tier ${tier} --write で作り直す）。利用者にコマンドの実行を頼まないでください。`,
  ].join('\n');
}

// 点検が時間内に終わらなかった時の 1 行（stderr。止めないが、黙って通さない）。
export function requirementsTimeoutNotice(tier) {
  return `要件の点検が時間内に終わらなかった。node tools/harness.mjs requirements check --tier ${tier} で確かめてください。`;
}

// 持ち時間が残っていない時の 1 行（stderr）。段を決めるためにファイルを読まないので、段は書かない。
export const REQUIREMENTS_NO_TIME_NOTICE = '要件の点検の時間が残っていなかった。node tools/harness.mjs requirements check --tier 2|3 で確かめてください。';

/**
 * 終了時の点検の理由。失敗があれば日本語の理由、無い・案件でない・形 3 の組が無い・段が決まらない・時間切れ・例外の時は null。
 * 時間切れの時は、止めずに notify へ 1 行を渡す（既定は stderr。stdout の JSON は変えない）。
 * 持ち時間が 0 以下の時は何も読まず（hook の timeout の手前で読む量を増やさない）、段を書かない 1 行だけを渡す。
 * deadline は、形 3 の組があるかを読む時間（hasFormat3Set）と worker の点検の合計に効く。読むのに使った分を worker の持ち時間から引き、
 * 読み切る前に使い切った時は点検せず（止めない）、時間切れの 1 行を渡す。
 * 骨子の合意の前の依頼がある案件では、合意の前に書かれた文書（written-before-brief。intake-brief.mjs の writtenBeforeBrief）を同じ持ち時間の内で
 * 先に探し、見つかれば理由に入れる（形 3 の文書が無くても・worker が時間切れでも、見つけた分で止める）。製品の 1 件目（組を作ってよい依頼が
 * まだ無い）の時は、組の点検（worker）は走らせない（合意の前の文書を埋めさせない）。骨子の合意の前の依頼が無い案件では、今までと同じ。
 * @param {string} root
 * @param {{ deadline?: number, notify?: (line: string) => void }} options deadline はミリ秒（組を読む時間と worker の起動を含む）
 */
export async function requirementsStopReason(root, { deadline = REQUIREMENTS_STOP_DEADLINE_MS, notify = line => process.stderr.write(`${line}\n`) } = {}) {
  const tell = line => { try { notify(line); } catch { /* 知らせの失敗では止めない */ } };
  if (!(deadline > 0)) { tell(REQUIREMENTS_NO_TIME_NOTICE); return null; }
  const until = performance.now() + deadline;
  try {
    if (!await exists(pathInside(root, 'product.config.json'))) return null;
    // 段を先に決める（時間切れの 1 行に段を書くため。依頼の記録は数件で、読むのは直下の .md より少ない）。
    const tier = await latestRequirementTier(root);
    if (!tier) return null;
    // 骨子の合意の前に書かれた文書（骨子の合意の前の依頼が無ければ、依頼の記録を読むだけで空）。探す途中の例外では止めない。
    let brief = { errors: [], intakes: [], first: false, timedOut: false };
    try { brief = await writtenBeforeBrief(root, { until }); } catch { /* 骨子の段の点検の失敗では止めない */ }
    const unowned = brief.unowned ?? null;
    const written = brief.errors.length ? requirementsStopMessage(brief.errors, tier, { brief: brief.intakes, unowned }) : null;
    // 時間切れの時: 合意の前の文書を見つけていればその分で止め、無ければ今までどおり止めずに 1 行を渡す。
    const timedOut = () => { if (!written) tell(requirementsTimeoutNotice(tier)); return written; };
    if (written && brief.first) return written;
    if (brief.timedOut) return timedOut();
    const format3 = await hasFormat3Set(root, { until });
    if (format3 === null) return timedOut();
    if (!format3) return written;
    const left = until - performance.now();
    if (!(left > 0)) return timedOut();
    const result = await requirementsCheckWithin(root, tier, left);
    if (result?.timedOut) return timedOut();
    if (!Array.isArray(result?.errors) || !result.errors.length) return written;
    return requirementsStopMessage([...brief.errors, ...result.errors], tier, { brief: brief.intakes, unowned, together: result.together ?? null });
  } catch { return null; }
}

// worker の入口（requirementsCheckWithin が起こした時だけ走る）。
if (!isMainThread && workerData?.requirementsStop) {
  try {
    const [{ checkRequirementSet }, { approvalScopeFindings }] = await Promise.all([import('./requirements-views.mjs'), import('./requirements-approval.mjs')]);
    const { root, tier } = workerData;
    const result = await checkRequirementSet(pathInside(root, REQUIREMENTS_SET), { tier });
    const scope = await approvalScopeFindings(root);
    const errors = [...result.errors, ...scope.errors];
    parentPort.postMessage({ errors: errors.map(entry => ({ code: String(entry?.code ?? 'unknown'), document: entry?.document ?? null, line: entry?.line ?? null, detail: String(entry?.detail ?? ''), ...(typeof entry?.session === 'string' ? { session: entry.session } : {}) })),
      together: scope.together ? { sessions: scope.together.sessions, summary: scope.together.summary, line: scope.together.line } : null });
  } catch (error) { parentPort.postMessage({ error: error?.message ?? String(error) }); }
}
