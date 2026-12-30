// intake の答えと承認を「人が会話で言った言葉」（経路 chat）で記録する試験の前提。
// 一時の案件に合成の会話の記録を書き足し、hook が残す場所の記録を今の時刻で書いてから、
// answerIntake・approveIntake を --via chat --quote で呼ぶ。期待値（何が通り何が失敗するか）は呼ぶ側の試験のまま。
// 答えは、直前の AI の文に「Q-NN の案: 答え」の行で見せ、人が 1 回了承した形にする（答えの字面は AI の文の、問いの ID の行にある）。
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { answerIntake, approveIntake, createIntake, expandIntake, setIntakeBrief, setIntakeBriefOutline } from '../../tools/lib/intake.mjs';
import { createApproval } from '../../tools/lib/approval.mjs';
import { writeDecisionPage } from '../../tools/lib/decision-page.mjs';
import { BRIEF_GATE, briefSheet, briefStatus } from '../../tools/lib/intake-brief.mjs';
import { OUTLINE_ITEM_IDS } from '../../tools/lib/intake-brief-outline.mjs';
import { claudeAssistant, claudeHuman, writeConversationPointer } from './human-route-fixture.mjs';

let counter = 0;
const queues = new Map();
// 同じ案件への書き足しを順に行う（並行の answer の試験でも、案と了承の組が混ざらない）。
function serial(root, action) {
  const previous = queues.get(root) ?? Promise.resolve();
  const next = previous.then(action, action);
  queues.set(root, next.catch(() => {}));
  return next;
}

export const chatTranscriptPath = (root) => join(root, '.harness/test-transcripts/intake-chat.jsonl');

// 会話の記録に、AI の文（shown。無ければ書かない）と人の発言（quote）を 1 回の書き込みで足し、場所の記録を今の時刻で書く。
export function appendHumanTurn(root, { shown, quote }) {
  return serial(root, async () => {
    const path = chatTranscriptPath(root);
    await mkdir(dirname(path), { recursive: true });
    const lines = [...(shown === undefined ? [] : [claudeAssistant(String(shown))]), claudeHuman(quote)];
    await appendFile(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    await writeConversationPointer(root, path, { provider: 'claude' });
    return { path, entryId: lines.at(-1).uuid };
  });
}

// 答えを AI の案として見せ、人が了承した会話を書き足し、answerIntake に渡す引数（--via chat --quote つき）を返す。
export async function humanAnswerOptions(root, options) {
  counter += 1;
  const quote = `はい、その案で記録してください（確認 ${counter}）。`;
  await appendHumanTurn(root, { shown: `${options.question} の案: ${options.answer}`, quote });
  return { ...options, via: 'chat', quote };
}

// 人が承認を言った会話を書き足し、approveIntake に渡す引数（--via chat --quote つき）を返す。
export async function humanApprovalOptions(root, options) {
  counter += 1;
  const quote = `この内容で承認します（確認 ${counter}）。`;
  await appendHumanTurn(root, { quote });
  return { ...options, via: 'chat', quote };
}

// 答えを AI の案として見せ、人が了承した言葉で記録する（options は answerIntake と同じ。actor は表示の名として残す）。
export async function answerAsHuman(root, options) {
  return answerIntake(root, await humanAnswerOptions(root, options));
}

// 人が会話で言った承認の言葉で承認する（options は approveIntake と同じ）。
export async function approveAsHuman(root, options) {
  return approveIntake(root, await humanApprovalOptions(root, options));
}

// ---- 骨子の段（CLI の入口の intake create の段 2・3 と同じ道） ----
// 骨子の 1 枚を作った時刻。合成の会話の発言（human-route-fixture の時刻は 2026-12-05 から）より前に置き、頁を見た後の言葉にする。
export const BRIEF_SHOWN_AT = '2026-12-04T00:00:00.000Z';
// 骨子の答えの既定（目的・使う人と場面・範囲・データ・成功の姿を人の言葉で記録する。「分からない」の項目は無い）。
export const BRIEF_ANSWERS = Object.freeze({
  'B-01': '営業責任者が地域別の売上の落ち込みに早く気づいて手を打てるようにする',
  'B-02': '営業責任者 3 人が毎週月曜の会議の前に使う',
  'B-03': '今回は売上を見るだけにして、登録と通知はやらない',
  'B-04': '売上は販売管理の表にあり、持ち主は営業企画',
  'B-05': '落ち込んだ地域を会議の前に 5 分で挙げられる',
});

// CLI の入口と同じく、骨子の段で依頼を作る（依頼の記録と作業記録だけ。要件の正本の組は作らない）。
export function createBriefIntake(root, options) {
  return createIntake(root, { ...options, briefStage: true });
}

// 骨子の項目の答えを、人が会話で言った言葉として記録する（答えは人の発言の字面にある）。options は intake brief set と同じ（id・item・answer・key・ask）。
export async function setBriefAsHuman(root, options) {
  counter += 1;
  const quote = `${options.answer}（骨子の答え ${counter}）`;
  await appendHumanTurn(root, { quote });
  return setIntakeBrief(root, { ...options, via: 'chat', quote });
}

// 依頼の記録（今の中身）を読む。
export const readIntakeManifest = async (root, id) => JSON.parse(await readFile(join(root, 'docs/product/intake', id, 'intake.json'), 'utf8'));

// 整理した骨子（outline）の既定。今の台帳から作る（AI の整理の役。根拠の行がある項目にだけ、整理した文を置く）。仮定・気になった点は無い。
export function defaultBriefOutline(manifest) {
  const status = briefStatus(manifest);
  const items = {};
  for (const id of OUTLINE_ITEM_IDS) {
    const item = status.items.find((entry) => entry.id === id);
    if (item?.rows.some((row) => row.provenance !== 'agent' && !row.unknown)) items[id] = `${item.label}の整理: ${item.rows.find((row) => row.provenance !== 'agent' && !row.unknown).text}`.slice(0, 380);
  }
  // 道具が出す未決の行（台帳の「分からない」の行と、記録の無いデータ・成功の姿）は、open で item（と key）を付けて言い直す（言い直していないと頁を作れない）。
  const open = status.unknowns.map((entry) => ({ text: `${entry.name}がまだ決まっていない`.slice(0, 190), item: entry.item, ...(entry.key ? { key: entry.key } : {}), ...(entry.ask ? { ask: String(entry.ask).slice(0, 80) } : {}) }));
  return {
    headline: `${String(manifest.title).slice(0, 80)}を作る。使う人が、決まった場面で見て、次の手を決められるようにする。`,
    flow: { who: '依頼した人が挙げた使う人', when: '依頼した人が挙げた場面', sees: '依頼の中身', decides: '次の手' },
    scope: { in: ['依頼の中身を見られるようにする'], out: [] },
    ...(Object.keys(items).length ? { items } : {}),
    ...(open.length ? { open } : {}),
  };
}

// 整理した骨子を、依頼の記録のフォルダーの outline.json に書いて記録する（intake brief outline --file と同じ道）。
export async function recordBriefOutline(root, manifest, outline = null) {
  const current = await readIntakeManifest(root, manifest.id);
  const file = `docs/product/intake/${manifest.id}/outline.json`;
  await writeFile(join(root, file), `${JSON.stringify(outline ?? defaultBriefOutline(current), null, 2)}\n`);
  return setIntakeBriefOutline(root, { id: manifest.id, file });
}

// 頁の項目の全部に答える --check（確かめる項目は ok、選ぶ項目は choice の値。既定は 1 つ目の選択肢）。
export const briefChecks = (page, choice = '1') => page.items.map((item) => `${item.id}=${item.kind === 'choice' ? choice : 'ok'}`);

// 骨子の 1 枚（控えの頁）を作り、その後の人の言葉で骨子の合意を記録する（全部の項目が ○。会話に文で答えた形: --quote と --check）。
// 整理した骨子（outline）が無い・今の台帳と合わない時は、既定の整理（defaultBriefOutline）を記録してから頁を作る。
export async function agreeBriefAsHuman(root, manifest, { outline = null, choice = '1' } = {}) {
  const options = { session: manifest.sessionId, gate: BRIEF_GATE };
  const current = await readIntakeManifest(root, manifest.id);
  if (outline || briefSheet(current).problems.length) await recordBriefOutline(root, manifest, outline);
  const written = await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  counter += 1;
  const quote = `この骨子で合意します（確認 ${counter}）。`;
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。開いて確かめてください。', quote });
  return createApproval(root, { ...options, via: 'chat', quote, check: briefChecks(written.page, choice) });
}

// create → 骨子を記録 → 合意 → expand まで進め、展開の後の依頼の記録を返す。展開の後の文書の組は、内部の createIntake（段 2・3）が
// 作る物と同じ（00-製品 の 3 節と最初の要求の文書の説明に骨子の文が入り、目的と範囲の問いが閉じている所だけが違う）。
// answers: 項目 ID → 人の言葉の答え。extra: 追加の行（intake brief set の引数。via: 'agent' の行はそのまま、ほかは人の言葉で記録する）。
export async function createThroughBrief(root, options, brief = {}) {
  const created = await createBriefIntake(root, options);
  return expandBriefIntake(root, created, brief);
}

// 骨子の段で作った依頼（CLI の intake create --tier 2|3 が作った物。manifest は { id, sessionId } を持つ依頼の記録）を、
// 骨子を記録 → 合意 → expand まで進め、展開の後の依頼の記録を返す。「intake create が正本の組を作る」前提だった試験が、
// CLI で作った後にこれを呼んでから、今までと同じ事を確かめる。
export async function expandBriefIntake(root, manifest, { answers = BRIEF_ANSWERS, extra = [] } = {}) {
  for (const [item, answer] of Object.entries(answers)) await setBriefAsHuman(root, { id: manifest.id, item, answer });
  for (const entry of extra) await (entry.via === 'agent' ? setIntakeBrief(root, { id: manifest.id, ...entry }) : setBriefAsHuman(root, { id: manifest.id, ...entry }));
  await agreeBriefAsHuman(root, manifest);
  return expandIntake(root, { id: manifest.id });
}

// ---- 形 3 の雛形を AI が埋めた形にする（雛形の「未確定」の行が残る組は承認しない） ----
// intake create（段 2・3）が作った正本の組の「未確定」の行を、試験の材料として埋める。承認の止めを外すのは雛形の残り・
// 非機能の観点・答える人の無い未決だけで、ほかの止め（未決・重い行・画面の答え）は呼ぶ側の試験のまま。
// - 00-製品: 背景と目的・利用者と関係者・範囲を書き、答える人の表に「依頼した人」を置く（雛形が「依頼した人」の行を持つ時はそのまま）。
//   目標と測り方の雛形の行は、目標 1 件にする（目標が 0 件の製品は承認しない。番号の記録の G を進める）
// - 02-全体に関わること: 非機能の観点の行を「該当なし（合成の試験の材料）」・人の答え（依頼・合意）で埋め、番号の記録の NF を進める
// - まとまりの文書: 要求の行（REQ）の名前を入れる
// - そのほか、先頭の列が「未確定」の行（全部の列が未確定の雛形の行と、雛形の未決の行）は消す
// 最後に表示を作り直す（承認の 1 枚が今の正本と同じでないと intake approve が断るため）。
const REQUIREMENT_SET = 'docs/product/requirements';
const PRODUCT_FILLS = [
  ['| 呼び名 | 役割 | 人数 | 使う場面 |\n|---|---|---|---|\n| 未確定 | 未確定 | 未確定 | 未確定 |', '| 呼び名 | 役割 | 人数 | 使う場面 |\n|---|---|---|---|\n| 受注担当 | 注文を受ける | 3 人 | 毎日 |'],
  ['| 範囲 | 作る・作らない | 理由 |\n|---|---|---|\n| 未確定 | 未確定 | 未確定 |', '| 範囲 | 作る・作らない | 理由 |\n|---|---|---|\n| 依頼の中身 | 作る | 依頼のとおり |'],
  ['| 呼び名 | 答える範囲 | 答え方 |\n|---|---|---|\n| 未確定 | 未確定 | 未確定 |', '| 呼び名 | 答える範囲 | 答え方 |\n|---|---|---|\n| 依頼した人 | 目的・範囲・非機能 | 回答の画面 |'],
  ['## 背景と目的\n\n未確定\n', '## 背景と目的\n\n合成の試験の製品。依頼の業務を画面で行う。\n'],
];
// intake create（段 2・3）が依頼の人の問いと重い非機能の観点から立てた未決の行（決めることの文の末尾に「（依頼の問い）」か
// 「（非機能の観点）」を持つ。tools/lib/intake-issues.mjs）を消す。依頼の問いを会話の intake answer で答える試験の材料で、
// 画面の取り込みで閉じる経路は tests/intake-screen-issues.test.mjs が確かめる。
const INTAKE_ISSUE_ROW = /^\| [^|\n]*（(?:依頼の問い|非機能の観点)）[^\n]*\n?/gm;
export const withoutIntakeIssueRows = text => String(text).replace(INTAKE_ISSUE_ROW, '');

// keepIntakeIssues: true の時は、intake create が立てた依頼の人の問い・重い観点の未決の行を消さない（AI が雛形を埋めた後も、
// 人に聞く重い問いが回答の画面に残る形。tests/intake-screen-issues.test.mjs の回答の画面の止めの試験）。
export async function fillRequirementTemplate(root, { tier = 2, keepIntakeIssues = false } = {}) {
  const { readdir, readFile, writeFile } = await import('node:fs/promises');
  const { NON_FUNCTIONAL_ASPECTS } = await import('../../tools/lib/requirements-weight.mjs');
  const { refreshRequirementViews } = await import('../../tools/lib/requirements-approval.mjs');
  const dir = join(root, REQUIREMENT_SET);
  const recordPath = join(dir, '番号の記録.json');
  // 番号の記録が無い組（移した組）は、観点の行に、組の中の NF の最大より後の番号を使う（記録は作らない）。
  const record = await readFile(recordPath, 'utf8').then(JSON.parse, error => { if (error.code === 'ENOENT') return null; throw error; });
  const used = async () => Math.max(0, ...(await Promise.all((await readdir(dir)).filter(entry => entry.endsWith('.md')).map(entry => readFile(join(dir, entry), 'utf8'))))
    .flatMap(text => [...text.matchAll(/(?<![A-Za-z])NF-(\d+)/g)].map(match => Number(match[1]))));
  let nf = record ? record.highest?.NF ?? 0 : await used();
  const firstNf = nf;
  // 目標の番号（番号の記録の続き。記録の無い組は、組の中の G の最大の次）。
  const usedGoal = async () => Math.max(0, ...(await Promise.all((await readdir(dir)).filter(entry => entry.endsWith('.md')).map(entry => readFile(join(dir, entry), 'utf8'))))
    .flatMap(text => [...text.matchAll(/(?<![A-Za-z])G-(\d+)/g)].map(match => Number(match[1]))));
  let goal = record ? record.highest?.G ?? 0 : await usedGoal();
  const firstGoal = goal;
  for (const name of (await readdir(dir)).filter(entry => entry.endsWith('.md')).sort()) {
    const path = join(dir, name);
    const before = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
    let text = /^part: 未決$/m.test(before) && !keepIntakeIssues ? withoutIntakeIssueRows(before) : before;
    for (const [from, to] of PRODUCT_FILLS) text = text.replace(from, to);
    // 目標と測り方の雛形の行（先頭の列が「未確定」）を、目標 1 件にする（列は見出しの行に合わせる）。
    text = text.replace(/^(## 目標と測り方\n(?:(?!\||## )[^\n]*\n)*)(\|[^\n]*\|)\n(\|[-| ]+\|)\n\| 未確定 \|[^\n]*$/m, (_, head, header, rule) => {
      goal += 1;
      const cells = header.slice(1, -1).split('|').map(cell => cell.trim()).map(name => (name === '目標' ? '依頼の業務を画面で行えるようにする'
        : /ID$/.test(name) ? `G-${String(goal).padStart(2, '0')}` : name === '測り方' ? '依頼した人が画面で確かめる' : name === '出どころ' ? '依頼' : name === '状態' ? '合意' : '—'));
      return `${head}${header}\n${rule}\n| ${cells.join(' | ')} |`;
    });
    // 観点の行は 2 通り: 雛形のまま（ID の列が「未確定」。前の版で展開した組）と、展開が番号・答える人・出どころ・状態を置いた行
    // （決めることの欄が観点の名前のまま、ID が NF-NN、値が「未確定」か空）。置かれた番号はそのまま使い、採り直さない。
    const aspects = NON_FUNCTIONAL_ASPECTS.join('|');
    text = text.replace(new RegExp(`^\\| (?:未確定 \\| 未確定 \\| (${aspects})|(${aspects}) \\| (NF-\\d+) \\| \\2 \\| (?:未確定)? *\\| 依頼した人 \\| AI の提案 \\| (?:提案|未決)) \\|.*$`, 'gm'), (line, templateAspect, placedAspect, placedId) => {
      const aspect = templateAspect ?? placedAspect;
      if (!placedId) nf += 1;
      const id = placedId ?? `NF-${String(nf).padStart(2, '0')}`;
      // 人に聞く重い観点の未決（intake create が未決の列に書いた ID）を残す時は、値を空にして未決の ID で覆う。
      // 残さない時は、未決の列の ISS も消す（未決の行を消すので、残すと無い ID の参照になる）。
      const issue = keepIntakeIssues ? /\| (ISS-\d+) \|\s*$/.exec(line)?.[1] : null;
      if (issue) return `| ${aspect}の扱い | ${id} | ${aspect} | — | 依頼した人 | 依頼 | 合意待ち | ${issue} |`;
      return `| ${aspect}の扱い | ${id} | ${aspect} | 該当なし（合成の試験の材料） | 依頼した人 | 依頼 | 合意 | — |`;
    });
    // 観点の列の無い前の組（移した組など）は、非機能の節の終わりに観点の表を足す。
    const section = text.indexOf('\n## 非機能\n');
    if (/^part: 全体$/m.test(text) && section >= 0 && !/^\| 決めること \| [^|\n]*ID \| 観点 \|/m.test(text)) {
      const end = text.indexOf('\n## ', section + 1);
      // 答える人の列は置かない（前の組の答える人の表に「依頼した人」が無いため）。
      const rows = NON_FUNCTIONAL_ASPECTS.map(aspect => { nf += 1; return `| ${aspect}の扱い | NF-${String(nf).padStart(2, '0')} | ${aspect} | 該当なし（合成の試験の材料） | 依頼 | 合意 | — |`; });
      const table = `\n| 決めること | 非機能ID | 観点 | 値 | 出どころ | 状態 | 未決 |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`;
      text = end < 0 ? `${text.replace(/\n*$/, '\n')}${table}` : `${text.slice(0, end).replace(/\n*$/, '\n')}${table}${text.slice(end)}`;
    }
    const title = /^# (.+)$/m.exec(text)?.[1]?.trim() ?? '依頼';
    text = text.replace(/^\| 未確定 \| (REQ-\d+) \|(.*)$/gm, (_, id, rest) => `| ${title}を行う | ${id} |${rest.replaceAll('| 未確定 ', '| — ').replace(/\| 未確定 \|$/, '| — |')}`);
    text = text.split('\n').filter(line => !/^\| 未確定 \|/.test(line)).join('\n');
    // データを持たない形: 「機能とデータの対応」の表は、見出しの行（2 列目が「未確定」）と区切りの行ごと消す（展開の出力の fill と雛形の文と同じ形）。
    text = text.replace(/^\| 機能 \| 未確定 \|\n\|---\|---\|\n(?!\|)/m, '');
    if (text !== before) await writeFile(path, text);
  }
  // 要求の文書（要求/REQ-NN-<題>.md。intake create の段 2・3 が最初の 1 件を作る）: front matter の「未確定」と、業務での使われ方の
  // 雛形の行と、受入条件の本文の「未確定」を埋める。
  const requirementDir = join(dir, '要求');
  const requirementNames = await readdir(requirementDir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const name of requirementNames.filter(entry => /^REQ-\d+.*\.md$/.test(entry)).sort()) {
    const path = join(requirementDir, name);
    const before = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
    const title = /^# (.+)$/m.exec(before)?.[1]?.trim() ?? '依頼';
    const text = before.replace(/^目標: 未確定$/m, '目標: —').replace(/^優先度: 未確定$/m, '優先度: —').replace(/^機能: 未確定$/m, '機能: —')
      .replace(/^\| 未確定 \| 未確定 \| 未確定 \|$/gm, `| 依頼の業務 | 依頼した人 | ${title}を行う |`)
      .replace(/^(- AC-\d+: )未確定（要求:/gm, `$1${title}ができる（要求:`);
    if (text !== before) await writeFile(path, text);
  }
  if (record && (nf !== firstNf || goal !== firstGoal)) await writeFile(recordPath,`${JSON.stringify({ ...record, highest: { ...record.highest, ...(goal !== firstGoal ? { G: goal } : {}), NF: nf } }, null, 2)}\n`);
  await refreshRequirementViews(root, { tier });
  await confirmHeavyOnScreen(root, { tier });
}

// 道具が最初に展開した組（依頼の記録に印がある組）では、重い観点の行は、出どころの列の字では通らず、担当の人が回答の画面で付けた ○ が要る。
// 試験の材料でも同じ道を通す: 答える人ごとの回答の画面（正本から作った物）で、AI が書いた行の全部に ○ を付けた書き出しを作り、取り込む。
// 印の無い組（骨子の段を通らない依頼・前の版で作った組）では何もしない。問いには答えない（問いの答えは、それぞれの試験が決める）。
export async function confirmHeavyOnScreen(root, { tier = 2 } = {}) {
  const { mkdir, readFile, writeFile } = await import('node:fs/promises');
  const { readHeavyProvenance, VIEW_RECORD_NAME } = await import('../../tools/lib/requirements-views.mjs');
  const { ANSWER_EXPORT_FORMAT, importAnswerExport } = await import('../../tools/lib/requirements-import.mjs');
  const { refreshRequirementViews } = await import('../../tools/lib/requirements-approval.mjs');
  const dir = join(root, REQUIREMENT_SET);
  if (!await readHeavyProvenance(dir)) return [];
  // 人が開く物と同じ、道具が書いた回答の画面（表示/回答-<人>.html）を読む。
  const record = JSON.parse(await readFile(join(dir, '表示', VIEW_RECORD_NAME), 'utf8'));
  const imported = [];
  for (const sheet of record.answerSheets ?? []) {
    const html = await readFile(join(dir, '表示', sheet.page), 'utf8').catch(() => '');
    const found = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    if (!found) continue; // 準備中の画面（AI が埋める物が残る）には、答える口が無い。
    const data = JSON.parse(found[1]);
    const marks = data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: '○', note: '' }));
    if (!marks.length) continue;
    const payload = {
      format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: '2026-12-08T00:00:00.000Z',
      questions: data.qs.map(question => ({ id: question.id, n: question.n, heavy: question.heavy, choice: null, text: '', who: '', firstChoice: null, sawAi: false, changedAfterAi: false })),
      marks, figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })),
      figureNote: '', walks: [], walkNote: '', other: '', counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [],
    };
    const file = join(root, '.harness/test-exports', `${imported.length + 1}.json`);
    await mkdir(join(root, '.harness/test-exports'), { recursive: true });
    await writeFile(file, JSON.stringify(payload), 'utf8');
    imported.push({ person: data.person, result: await importAnswerExport(root, { file, tier }) });
  }
  if (imported.length) await refreshRequirementViews(root, { tier });
  return imported;
}
