// 案件の board の要件の回答の頁（形 3 の要件の正本の組がある時だけ）。
// 頁のデータ・絵・見立て（最初の答えを受けた後だけ）を返し、回答の書き出しを受けて取り込みの CLI（requirements import）を子のプロセスで呼ぶ。
// この部品が書くのは work/evidence/board/requirements/ の下だけ（最初の答え・受けた書き出し・受領）。
// 回答の記録・取り込みの記録・表示（docs/product/requirements/ の下）は書かない。それを書くのは CLI だけ。
// 試作の画面へのリンクの記録（.harness/runtime/prototype-links.json）も読むだけ（書くのは requirements prototype の CLI）。
// 守り（合言葉・Host・Origin・JSON・64 KiB）は project-board-server.mjs の handle が先に当てる。ここは中身の検査だけをする。
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, exists, pathInside, redact } from './shared.mjs';
import { FORMAT3_DIRECTORY } from './document-shape.mjs';
import { isFormat3Document } from './document-format.mjs';
import { readRequirementSources } from './requirements-model.mjs';
import { listAnswerPages, listApprovalSheets, readAnswerImportRecordText, readBriefAmendStops, renderAnswerPageData } from './requirements-views.mjs';
import { runCli } from './project-board-gates.mjs';
import { latestRequirementTier } from './requirements-stop.mjs';
import { prototypeScreens, readPrototypeLinks } from './requirements-prototype.mjs';

// board が回答の頁から受けた物の置き場（案件の根からの相対）。ここより外には書かない。
export const ANSWER_EVIDENCE_DIRECTORY = 'work/evidence/board/requirements';
export const FIRST_ANSWERS_NAME = '最初の答え.json';
export const FIRST_ANSWERS_SCHEMA_VERSION = 1;
export const BOARD_RECEIPT_SCHEMA_VERSION = 1;
// 重い問いの答えのうち、候補の記号のほかに受ける値（共有の画面の JS の値と同じ）。軽い問いは rec も受ける。
export const OTHER_CHOICES = Object.freeze(['free', 'unknown', 'ask']);
const VIEW_DIRECTORY = `${FORMAT3_DIRECTORY}/表示`;
const VERSION = /^[0-9a-f]{12}$/;

/** 応答の番号と日本語の理由を持つ断り。 */
export class BoardAnswerError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const refuse = (status, text) => { throw new BoardAnswerError(status, text); };
const sha256 = value => createHash('sha256').update(value).digest('hex');
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

async function isDirectory(path) {
  try { const info = await lstat(path); return info.isDirectory() && !info.isSymbolicLink(); } catch { return false; }
}

/**
 * 形 3 の要件の段（tier）を決める。規則: docs/product/intake/<依頼>/intake.json のうち tier が 2 か 3 の依頼の記録
 * （intake create --tier で作った物。intake.mjs が manifest.tier に残す）の、作った時刻（createdAt）が最も新しい物の tier。
 * 同じ時刻なら id の大きい物。読めない依頼の記録は数えない。1 件も無ければ 409（日本語の理由）。
 * @returns {Promise<2|3>}
 */
export async function requirementTier(root) {
  // 読み方は hook の終了時の点検と同じ物を使う（requirements-stop.mjs。hook から重い依存を読まずに使えるよう、そこに置く）。
  const tier = await latestRequirementTier(root);
  if (!tier) refuse(409, '要件の段（tier）を決められません。docs/product/intake/ に段 2 か 3 の依頼の記録（intake create --tier で作った物）がありません。');
  return tier;
}

// 名前を安全なファイル名にする（使えない文字は _ に。変えた時は元の名前の sha256 の頭 8 桁を足し、別の人が同じ名前にならないようにする）。
export function safeName(text) {
  const cleaned = String(text).replace(/[\\/:*?"<>|\x00-\x1f\x7f\s]/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 60);
  return cleaned && cleaned === text ? cleaned : `${cleaned || 'person'}-${sha256(String(text)).slice(0, 8)}`;
}

/** 答える人・版ごとの置き場（案件の根からの相対）。 */
export const answerFolder = (version, person) => `${ANSWER_EVIDENCE_DIRECTORY}/${version}-${safeName(person)}`;

// 書く口はこの 1 つ。置き場の外（docs/product/requirements など）へは書かない。
async function writeEvidenceFile(root, relative, content) {
  if (!relative.startsWith(`${ANSWER_EVIDENCE_DIRECTORY}/`) || relative.includes('..')) throw new Error(`board の回答の頁が書ける場所の外です: ${relative}`);
  await atomicWrite(pathInside(root, relative, 'board の回答の記録'), content);
}

async function readFirstAnswers(root, folder) {
  try {
    const value = JSON.parse(await readFile(pathInside(root, `${folder}/${FIRST_ANSWERS_NAME}`), 'utf8'));
    return isObject(value) && isObject(value.first) ? value.first : {};
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`最初の答えの記録を読めません（${folder}/${FIRST_ANSWERS_NAME}）: ${redact(error.message)}`);
  }
}

function stampOf(at) { return at.toISOString().replace(/[-:]/g, '').replace('.', ''); }

async function freeName(root, folder, base) {
  for (let n = 1; n <= 20; n += 1) {
    const relative = `${folder}/${base}${n === 1 ? '' : `-${n}`}.json`;
    if (!(await exists(pathInside(root, relative)))) return relative;
  }
  refuse(409, '同じ時刻の書き出しが多すぎます。少し待ってからやり直してください。');
}

/**
 * 回答の頁の処理。startProjectBoard が 1 つ作る。正本の読み込みと表示の計算は重いので、正本のファイルの中身・取り込みの記録・段の sha で結果を覚える。
 * @param {string} root
 */
export function createRequirementAnswers(root) {
  let cache = null;
  let chain = Promise.resolve();
  // 書く処理（最初の答えの記録・書き出しの受け取り）は 1 本ずつ順に通す。
  const serial = action => { const run = chain.then(action, action); chain = run.catch(() => {}); return run; };

  async function context() {
    const dir = pathInside(root, FORMAT3_DIRECTORY);
    if (!(await isDirectory(dir))) return null;
    const files = await readRequirementSources(dir);
    if (!files.some(file => isFormat3Document(file.text))) return null;
    const tier = await requirementTier(root);
    const answerImportRecord = await readAnswerImportRecordText(dir);
    // 骨子の直しの残り（承認の 1 枚・まとまりの承認の判定と同じ理由。あれば「承認できる」と言わない）。
    const briefAmendStops = await readBriefAmendStops(dir);
    const key = sha256(JSON.stringify([tier, answerImportRecord, briefAmendStops, files.map(file => [file.path, sha256(file.text)])]));
    if (!cache || cache.key !== key) cache = { key, tier, files, options: { tier, answerImportRecord, briefAmendStops }, pages: new Map(), list: null, approvals: null };
    return cache;
  }
  async function requireContext() {
    const found = await context();
    if (!found) refuse(404, '形 3 の要件の正本の組（docs/product/requirements の doc_format: 3 の文書）がありません。');
    return found;
  }
  function page(found, person) {
    if (typeof person !== 'string' || person === '') refuse(400, '答える人（person）を指定してください。');
    if (!found.pages.has(person)) found.pages.set(person, renderAnswerPageData(found.files, { ...found.options, person }));
    const value = found.pages.get(person);
    if (!value) refuse(404, `答える人「${person}」は正本の答える人の表にありません。`);
    return value;
  }

  /** 形 3 の要件があるか、答える人の一覧、承認の 1 枚の一覧（md は案件の根からの相対パス）。無ければ { available: false }。 */
  async function summary() {
    let found;
    try { found = await context(); }
    catch (error) { return { available: false, reason: error instanceof BoardAnswerError ? error.message : `要件の正本を読めません: ${redact(error.message)}` }; }
    if (!found) return { available: false, reason: null };
    found.list ??= listAnswerPages(found.files, found.options);
    found.approvals ??= listApprovalSheets(found.files, found.options);
    // 伏せた行の数（どれかの回答用紙に答え待ちで伏せた行がある間は、board が AI の案の読める表示を書類の一覧に出さない）。
    const hiddenRows = found.list.reduce((sum, entry) => sum + entry.hidden, 0);
    return {
      available: true, tier: found.tier, hiddenRows,
      people: found.list.map(({ person, version, questions, heavyQuestions, figures, hidden, preparing }) => ({ person, version, questions, heavyQuestions, figures, hidden, preparing })),
      approvals: found.approvals.map(({ unit, md, canApprove, screenAnswers, screenPeople }) => ({ unit, md: `${VIEW_DIRECTORY}/${md}`, canApprove, screenAnswers, screenPeople })),
    };
  }

  /** 答える人 1 人の頁のデータ（見立ては含めない）。 */
  async function sheet(person) {
    const value = page(await requireContext(), person);
    return { person: value.person, version: value.version, sheet: value.sheet, figures: value.figures, data: value.data };
  }

  /**
   * 答える人 1 人の頁の絵 1 枚の SVG の文字（名前はその人の頁の絵の一覧にある物だけ）。
   * 絵は人ごとに違う事がある（「図で全体を見る」の図は、その人に伏せている文を写したセルの文だけを替える）ので、必ずその人の絵を返す。
   */
  async function figure(name, person) {
    const found = await requireContext();
    if (typeof name !== 'string' || name === '') refuse(400, '絵の名前（name）を指定してください。');
    const value = page(found, person);
    if (value.figures.includes(name) && typeof value.svgs[name] === 'string') return value.svgs[name];
    refuse(404, `絵「${name}」は、${person} の回答の頁の絵にありません。`);
  }

  /**
   * 問い 1 つの見立てを返す。重い問いは最初の答え（choice）を受けてからだけ返し、その問いの最初の答えがまだ無ければ記録する（足すだけ。2 回目は上書きしない）。
   * 重い問いの返りの rows は、答えの後に出す伏せた行のうち、結ぶ問いの最初の答えをすべて受けた物の { id, text }。
   * 軽い問いは choice が null でもよく、最初の答えは記録しない。
   */
  async function reveal(input) {
    if (!isObject(input)) refuse(400, '本文は { person, version, question, choice } の形で送ってください。');
    for (const key of ['person', 'version', 'question']) if (typeof input[key] !== 'string' || input[key] === '') refuse(400, `${key} を文字で送ってください。`);
    if (!(input.choice === null || input.choice === undefined || typeof input.choice === 'string')) refuse(400, 'choice は文字か null で送ってください。');
    const value = page(await requireContext(), input.person);
    if (input.version !== value.version) refuse(409, `回答用紙の版が今（${value.version}）と違います。頁を開き直してください（答えの下書きは残ります）。`);
    const question = value.data.qs.find(entry => entry.id === input.question);
    if (!question) refuse(404, `問い ${input.question} はこの回答用紙にありません。`);
    const labels = question.cands.map(candidate => candidate.label);
    const choice = input.choice ?? null;
    const view = value.reveals[question.id] ?? { ai: null, rec: null };
    if (!question.heavy) {
      const allowed = [...labels, ...(question.hasRec ? ['rec'] : []), ...OTHER_CHOICES];
      if (choice !== null && !allowed.includes(choice)) refuse(422, `問い ${question.id} の答え「${choice}」は候補にありません。`);
      return { ai: null, rec: view.rec ?? null, first: null };
    }
    if (choice === null || ![...labels, ...OTHER_CHOICES].includes(choice)) refuse(422, `重い問い ${question.id} の見立ては、答え（候補の記号か「どれでもない」「分からない」「ほかの人に聞く」）を選んでから開けます。`);
    const folder = answerFolder(value.version, value.person);
    const recorded = await serial(async () => {
      const recorded = await readFirstAnswers(root, folder);
      if (!Object.hasOwn(recorded, question.id)) {
        recorded[question.id] = { choice, receivedAt: new Date().toISOString() };
        await writeEvidenceFile(root, `${folder}/${FIRST_ANSWERS_NAME}`, `${JSON.stringify({ schemaVersion: FIRST_ANSWERS_SCHEMA_VERSION, person: value.person, version: value.version, sheet: value.sheet, first: recorded }, null, 2)}\n`);
      }
      return recorded;
    });
    // 伏せた行の文: この問いを after に含み、after の問いのすべての最初の答えを受けた行だけを返す（頁には埋めない）。
    const rows = (value.hiddenRows ?? [])
      .filter(row => row.after.includes(question.id) && row.after.every(id => Object.hasOwn(recorded, id)))
      .map(row => ({ id: row.id, text: row.text }));
    return { ai: view.ai ?? null, rec: null, first: recorded[question.id], rows };
  }

  /**
   * 回答の書き出しを受ける。答える人・版を確かめ、受けた本文のバイトと受領を置き場に書き、取り込みの CLI を子のプロセスで呼ぶ。
   * 返り値 { ok: true, status: 'imported'|'already', message, exportPath, receiptPath } か { ok: false, error, exportPath?, receiptPath? }。
   */
  async function answer(bytes) {
    let exported;
    try { exported = JSON.parse(bytes.toString('utf8')); } catch { refuse(400, '本文を JSON として読めません。'); }
    if (!isObject(exported)) refuse(400, '本文は回答の頁の書き出しの JSON で送ってください。');
    for (const key of ['person', 'version', 'sheet']) if (typeof exported[key] !== 'string' || exported[key] === '') refuse(400, `書き出しの ${key} がありません。`);
    if (!Array.isArray(exported.questions)) refuse(400, '書き出しの questions がありません。');
    const found = await requireContext();
    const value = page(found, exported.person);
    if (!VERSION.test(exported.version) || exported.version !== value.version) refuse(409, `書き出しの版 ${exported.version} が今の回答用紙の版 ${value.version} と違います。取り込みません（頁を開き直して答え直してください）。`);
    if (exported.sheet !== value.sheet) refuse(409, `書き出しの用紙「${exported.sheet}」が今の用紙「${value.sheet}」と違います。`);
    return serial(async () => {
      const folder = answerFolder(value.version, value.person);
      const at = new Date();
      const stamp = stampOf(at);
      const exportPath = await freeName(root, folder, `書き出し-${stamp}`);
      await writeEvidenceFile(root, exportPath, bytes);
      const recorded = await readFirstAnswers(root, folder);
      const ids = new Set(exported.questions.map(question => (isObject(question) ? question.id : null)));
      const first = Object.fromEntries(Object.entries(recorded).filter(([id]) => ids.has(id)));
      const receipt = { schemaVersion: BOARD_RECEIPT_SCHEMA_VERSION, person: value.person, version: value.version, sheet: value.sheet, receivedAt: at.toISOString(), exportSha256: sha256(bytes), first };
      const receiptPath = await freeName(root, folder, `受領-${stamp}`);
      await writeEvidenceFile(root, receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
      const result = await runCli(root, ['requirements', 'import', `--tier=${found.tier}`, `--file=${exportPath}`, `--board-receipt=${receiptPath}`]);
      if (result.code !== 0) {
        const raw = redact((result.stderr || result.spawnError || '').trim()).replace(/^Harness error:\s*/m, '').slice(0, 2000);
        return { ok: false, error: `取り込みの CLI が断りました（終了コード ${result.code}）。${raw ? `理由: ${raw}` : ''}`.trim(), exportPath, receiptPath };
      }
      let parsed = null;
      try { parsed = JSON.parse(result.stdout); } catch { /* 下で扱う */ }
      if (!parsed || !['imported', 'already'].includes(parsed.status)) return { ok: false, error: 'CLI は成功を返しましたが、取り込みの結果を読めません。', exportPath, receiptPath };
      cache = null;
      const message = parsed.status === 'imported'
        ? `回答の記録に取り込みました（${parsed.heading ?? ''}）。`
        : `この書き出しは取り込み済みです（書き出しの印 ${parsed.exportSha}）。回答の記録には足していません。`;
      return { ok: true, status: parsed.status, message, exportPath, receiptPath };
    });
  }

  /**
   * 試作の画面へのリンク（requirements prototype set が .harness/runtime/prototype-links.json に書いた物）。読むだけ。
   * CLI と同じ規則で確かめ直し、規則に外れる行（手で書き換えた外の host・javascript:・利用者名を含む物など）は返さず、数と理由だけを返す。
   * 画面の名前は正本の「機能と画面」から引く。記録が無ければ links は空。
   */
  async function prototypes() {
    const found = await requireContext();
    found.screens ??= prototypeScreens(found.files);
    const result = await readPrototypeLinks(root, { screens: found.screens });
    return { links: result.links, excluded: result.excluded.length, excludedReasons: result.excluded, problem: result.problem };
  }

  return { summary, sheet, figure, reveal, answer, prototypes };
}
