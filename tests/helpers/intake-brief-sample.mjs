// 骨子の 1 枚の試験の題材（人が了承した見本と同じ題材: 地域別売上、全国 8 支社、前の年の同じ月との比較）。本文は架空。
// 台帳の行（根拠）は、人が会話で言った言葉として記録する（--answer を省いた形。答えは引用の文）。整理した骨子（outline）は AI の整理の役。
// 頁の中の script を node:vm で動かす小さな部品（sheetDom・runSheetScript）も置く（HTML を正規表現で読み、頁の script が読む物だけを持つ）。
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';
import { setIntakeBrief, setIntakeBriefOutline } from '../../tools/lib/intake.mjs';
import { appendHumanTurn } from './intake-human.mjs';

export const SAMPLE_REQUEST = Object.freeze({ title: '地域別売上の異常を見つける分析アプリ', summary: '営業責任者が地域別売上の異常を見つける分析アプリを作って', workload: ['rich-app'], tier: '2' });

// 人が会話で言った言葉（根拠）。answer の無い行は、答えが引用の文そのまま。
export const SAMPLE_WORDS = Object.freeze([
  { item: 'B-01', quote: '毎月の営業会議の前に、前の年より落ちている支社を見つけて、支社長に理由を聞いて対策を決めたいです。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。' },
  { item: 'B-02', quote: '営業責任者の私と、営業企画の3人です。毎月の営業会議の前と、週に1回の確認で見ます。' },
  { item: 'B-03', quote: '見るだけでよいです。支社長への連絡や対策の記録、原因の分析は今回は要りません。' },
  { item: 'B-04', quote: 'Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。' },
  { item: 'B-05', quote: '会議の前に、落ちた支社が先に分かっている状態です。' },
  { item: 'B-06', key: '地域', quote: '支社です。全国に8支社あります。' },
  { item: 'B-06', key: '異常', answer: '分からない', ask: '営業企画の佐藤さん', quote: '分からない。営業企画の佐藤さんに聞きます。' },
]);

// 整理した骨子（AI が「こう受け取った」をまとめた文。見本と同じ中身）。
export const SAMPLE_OUTLINE = Object.freeze({
  headline: '毎月の営業会議の前に、営業責任者と営業企画が、全国 8 支社の売上を前の年の同じ月と比べた一覧を見て、落ち込んだ支社を先に見つけるための画面です。見るだけで、支社長への連絡・対策の記録・原因の分析はしません。',
  flow: { who: '営業責任者 1 人\n営業企画 3 人', when: '毎月の営業会議の前\n週 1 回の確認', sees: '8 支社の、前の年の同じ月との比較\n落ち込みの目印', decides: 'どの支社長に理由を聞くか\n訪問の強化・販促などの対策' },
  sketch: {
    caption: '2026 年 11 月　支社ごとの売上（前の年の同じ月との比較）',
    columns: ['支社', '今月', '前の年の同じ月', '前の年との比', '目印'],
    rows: [['北海道', '1,020', '1,000', '102%', ''], ['関東', '4,150', '4,200', '99%', ''], ['九州', '1,360', '1,600', '85%', '▼ 落ち込み']],
    note: '…ほか 5 支社',
  },
  scope: { in: ['支社ごとの、前の年の同じ月との比較の一覧', '落ち込んだ支社の目印'], out: ['支社長への連絡', '対策の記録', '原因の分析'] },
  items: {
    'B-01': '落ち込んだ支社に、会議の場でなく会議の前に気づき、支社長に理由を聞いて対策を決められるようにする。先月の九州のような「1 か月の遅れ」を無くす',
    'B-05': '会議の資料を作る時点で、落ちた支社の一覧が手元にある',
    'B-06': '「地域」= 支社（全国 8 支社）。「異常」= 前の年の同じ月より売上が落ちていること（どれだけ落ちたら目印を付けるかは未定）',
    'B-04': '売上の元は sales.monthly_sales というテーブル（Databricks）。管理は情報システムの田中さん',
  },
  assumptions: [
    { text: '比べる相手は「前の年の同じ月」だけ（予算や目標とは比べない）', why: '目的の言葉が「前の年より落ちている」だったため' },
    { text: '見るのは落ち込みだけ（急に伸びた支社には目印を付けない）', why: '「落ちている支社を見つける」とだけ言われたため' },
    { text: '4 人とも全支社を同じように見られる（人ごとに見える支社を分けない）', why: '使う人が本部の 4 人で、支社長は使わないため' },
  ],
  concerns: [
    { question: '「週に 1 回の確認」では、何を見たいですか。', note: 'データは月ごとのテーブルです。月の途中では数字が変わらないので、週に 1 回開いても先週と同じ一覧になります。',
      options: [{ label: '月の数字が入った後に見られれば足りる' }, { label: '月の途中の売上も見たい', effect: '日ごとか週ごとのデータが別に要ります。田中さんへの確認に足します' }] },
    { question: '落ち込みの幅（何 % から目印か）が佐藤さんから返るまで、どう進めますか。',
      options: [{ label: '仮に 10% で作り始め、後で変えられるようにする', effect: '試作を早く見られます。幅は設定で変えられる作りにします' }, { label: '佐藤さんの答えを待ってから進める' }] },
  ],
  // 1 件目は、道具が出す未決の行（台帳の「分からない」の行: 言葉の意味「異常」）の言い直し（item・key つき。道具の行は必ず言い直す）。
  // 聞く相手は書かない（台帳の行の「営業企画の佐藤さん」が出る）。2 件目は、AI が足した未決（item なし）。
  open: [{ text: 'どれだけ落ちたら「異常」として目印を付けるか', item: 'B-06', key: '異常' }, { text: 'テーブルの列・何年分あるか・いつ最新の月が入るか', ask: '情報システムの田中さん' }],
});
// 見本の題材で作った骨子の 1 枚の、答える項目の ID（頁の並びの順）。
export const SAMPLE_ITEM_IDS = Object.freeze(['S-01', 'B-02', 'S-02', 'B-03', 'B-01', 'B-05', 'B-06', 'B-04', 'A-01', 'A-02', 'A-03', 'C-01', 'C-02']);

export const outlineFileOf = (id) => `docs/product/intake/${id}/outline.json`;

// 整理した骨子を依頼の記録のフォルダーの outline.json に書いて記録する（intake brief outline --file と同じ道）。
export async function recordOutline(root, id, outline) {
  await writeFile(join(root, outlineFileOf(id)), `${JSON.stringify(outline, null, 2)}\n`);
  return setIntakeBriefOutline(root, { id, file: outlineFileOf(id) });
}

// 見本の題材の根拠（人の言葉）と整理した骨子を記録する。words・outline で差し替えられる。
export async function recordSampleBrief(root, created, { words = SAMPLE_WORDS, outline = SAMPLE_OUTLINE } = {}) {
  for (const { quote, ...row } of words) {
    await appendHumanTurn(root, { quote });
    await setIntakeBrief(root, { id: created.id, ...row, via: 'chat', quote });
  }
  if (outline) await recordOutline(root, created.id, outline);
}

// ---- 頁の script を動かす小さな部品 ----
const unescapeHtml = (text) => String(text).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(?:39|x27);/gi, "'").replace(/&amp;/g, '&');

/**
 * 頁の HTML から、頁の script が読む物（見出しの文と、答える欄 [data-b] ごとの名前・radio の値・直しの欄）を読む。
 * @returns {{ head: string, script: string, blocks: { name: string, choice: boolean, values: string[], hasFix: boolean, picked: string|null, note: string }[] }}
 */
export function sheetDom(html) {
  const head = unescapeHtml(/<div class="sheet" id="brief" data-head="([^"]*)">/.exec(html)[1]);
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const blocks = html.split(' data-b="').slice(1).map((part) => ({
    name: unescapeHtml(part.slice(0, part.indexOf('"'))),
    choice: /^[^"]*"[^>]*\sdata-choice="1"/.test(part),
    values: [...part.matchAll(/<input type="radio" name="b\d+" value="([^"]*)">/g)].map((match) => unescapeHtml(match[1])),
    hasFix: /<input class="fix" type="text"/.test(part), picked: null, note: '',
  }));
  return { head, script: scripts.length === 1 ? scripts[0][1] : null, scriptCount: scripts.length, blocks };
}

/** 頁の script を動かし、「答えをまとめる」を押した後の文と状態の文を返す（blocks の picked・note が人の選んだ答え）。 */
export function runSheetScript(dom) {
  const out = { value: '', select() {} };
  const state = { className: '', textContent: '' };
  const listeners = {};
  const element = (block) => ({
    getAttribute: (name) => (name === 'data-b' ? block.name : null),
    hasAttribute: (name) => name === 'data-choice' && block.choice,
    querySelector: (selector) => (selector === 'input[type=radio]:checked' ? (block.picked === null ? null : { value: block.picked })
      : selector === 'input.fix' ? (block.hasFix ? { value: block.note } : null) : null),
  });
  const sheet = { getAttribute: (name) => (name === 'data-head' ? dom.head : null), querySelectorAll: (selector) => (selector === '[data-b]' ? dom.blocks.map(element) : []) };
  const button = (name) => ({ addEventListener: (type, listener) => { if (type === 'click') listeners[name] = listener; } });
  const elements = { brief: sheet, briefOut: out, briefState: state, briefBuild: button('build'), briefCopy: button('copy') };
  vm.runInNewContext(dom.script, { document: { getElementById: (id) => elements[id] ?? null, execCommand() {} }, navigator: {} });
  listeners.build();
  return { text: out.value, state: state.textContent };
}

// 全部の欄に答える: 確かめる欄は ○（marks で項目の ID ごとに × ？ を指定）、選ぶ欄は choices[ID] 番目（0 から。既定は 0）の選択肢。notes[ID] は直し・補足の文。
export function answerSheet(dom, { marks = {}, choices = {}, notes = {}, skip = [] } = {}) {
  for (const block of dom.blocks) {
    const id = block.name.split(' ')[0];
    block.picked = skip.includes(id) ? null : block.choice ? block.values[choices[id] ?? 0] : (marks[id] ?? '○');
    block.note = notes[id] ?? '';
  }
  return runSheetScript(dom);
}
