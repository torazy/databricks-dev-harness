// 回答の画面に出す相手と、答えた人の言葉をそのまま使った行の数え方の試験の補助（合成の正本の組を文字列で作る。ファイルには書かない）。
import { ANSWER_IMPORT_RECORD_SCHEMA_VERSION, answerImportSections, approvalBlockers, checkAnswerImports } from '../../tools/lib/requirements-checks.mjs';
import { parseRequirementSet } from '../../tools/lib/requirements-model.mjs';
import { answerPageData } from '../../tools/lib/requirements-views.mjs';

export const front = part => `---\ndoc_format: 3\npart: ${part}\nstatus: draft\n---\n\n`;
const ISSUE_HEADER = '| 決めること | 未決ID | 承認 | 戻せるか | 答える人 | 決める時 | 困ること | 候補 | 決める人 | 仮の答え（おすすめ）と理由 | いつまでに | 影響 | 状態 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n';
export const IMPORT_COLUMNS = '| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 | 正本の記号 |\n|---|---|---|---|---|---|---|---|---|---|\n';
export const ASPECTS = ['量', '利用者の数', '応答', '鮮度', '可用性', '運用と障害の知らせ', '権限', '機密と出力', '監査・法規', '保持と削除', '費用', '配備先と実行の権限'];
export const nfId = aspect => `NF-${String(1 + ASPECTS.indexOf(aspect)).padStart(2, '0')}`;

// 非機能の表。rows は 観点 → { value, answerer, source, status, issue }。書かない観点は、人の言葉の合意の行。
export function aspectTable(rows = {}) {
  const lines = ASPECTS.map(aspect => {
    const row = rows[aspect] ?? {};
    return `| ${aspect}の扱い | ${nfId(aspect)} | ${aspect} | ${row.value ?? '該当なし（合成の試験の材料）'} | ${row.answerer ?? '依頼した人'} | ${row.source ?? '依頼'} | ${row.status ?? '合意'} | ${row.issue ?? '—'} |`;
  });
  return `| 決めること | ID | 観点 | 値 | 答える人 | 出どころ | 状態 | 未決 |\n|---|---|---|---|---|---|---|---|\n${lines.join('\n')}\n`;
}
// 業務の決まりの表（02-全体に関わること）。rules は [文, ID, 出どころ, 状態]。
const ruleTable = rules => (rules.length
  ? `## 業務の決まり\n\n| 決まり | ID | 要求 | 出どころ | 状態 | 未決 |\n|---|---|---|---|---|---|\n${rules.map(([text, id, source = 'AI の提案', status = '提案']) => `| ${text} | ${id} | REQ-01 | ${source} | ${status} | — |`).join('\n')}\n\n`
  : '');
export const issueRow = ({ id, title, approval = '止める（訂正）', when = '作る前', answerer = '依頼した人', candidates = 'A: はい B: いいえ', status = '未決', link = '—' }) =>
  `| ${title} | ${id} | ${approval} | 戻せる | ${answerer} | ${when} | 決まらないと作れない | ${candidates} | ${answerer} | おすすめは置かない | 試作の前 | ${link} | ${status} |`;

/**
 * 合成の正本の組。answerers は [呼び名, 誰か, 主に読むまとまり]。
 * @returns {Record<string, string>}
 */
export function baseFiles({ answerers = [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '—']], rules = [], aspects = {}, issues = [] } = {}) {
  return {
    '00-製品.md': `${front('製品')}# 試験の製品 — 製品\n\n## 答える人\n\n| 呼び名 | 誰か | 主に読むまとまり |\n|---|---|---|\n${answerers.map(row => `| ${row.join(' | ')} |`).join('\n')}\n\n## まとまりと順番\n\n| 順番 | まとまり | 先に要るもの | 担当 | 未決 |\n|---|---|---|---|---|\n| 1 | 訂正 | — | 依頼した人 | — |\n\n## 目標と測り方\n\n| 目標 | 目標ID | 測り方 | 出どころ | 状態 |\n|---|---|---|---|---|\n| 売上の訂正の誤りを無くす | G-01 | 誤りの月の件数 | 依頼 | 合意 |\n`,
    '01-回答の記録.md': `${front('回答の記録')}# 回答の記録\n\n## 答えの原文\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 |\n|---|---|---|---|---|\n| 何を作るか | Q-01 | 売上の訂正 | 依頼した人 | — |\n`,
    '02-全体に関わること.md': `${front('全体')}# 全体に関わること\n\n${ruleTable(rules)}## 非機能\n\n${aspectTable(aspects)}`,
    '10-訂正.md': `${front('まとまり')}# 訂正\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| 売上を訂正する | REQ-01 | 機能 | 必須 | 合意 | 依頼 | — |\n\n## 受入条件\n\n- AC-01: 売上を訂正できる（要求: REQ-01）\n`,
    '24-確かめる例.md': `${front('確かめる例')}# 確かめる例\n\n## 例の一覧\n\n| 場面 | 例ID | 答える人 | 種類 | 起きることの候補 | 人の答え | 出どころ | 決まり | 未決 |\n|---|---|---|---|---|---|---|---|---|\n`,
    '30-未決.md': `${front('未決')}# 未決\n\n## 未決の一覧\n\n${ISSUE_HEADER}${issues.join('\n')}\n`,
  };
}
export const sourcesOf = files => Object.entries(files).map(([path, text]) => ({ path, text }));
// 画面からの取り込みの節。rows は [質問, ID（無ければ —）, 答え, 正本の記号（無ければ —）]。
export const importSection = (person, exportSha, rows) => `\n## 画面からの取り込み（${person}、版 0123456789ab、書き出し ${exportSha}）\n\n${IMPORT_COLUMNS}${rows
  .map(([question, id, answer, label = '—']) => `| ${question} | ${id} | ${answer} | ${person} | — | 0123456789ab | ${exportSha} | screen（file の控え） | — | ${label} |`).join('\n')}\n`;
export const withSections = (files, sections) => ({ ...files, '01-回答の記録.md': `${files['01-回答の記録.md']}${sections.join('')}` });
// link: 取り込みの記録の節に、人が書いた文の行き先を求める印（今の取り込みが書く linkRequired）を付ける。
// provenance: 道具が最初に展開した組の印（重い観点の行の出どころを照らす）を記録に付ける。
// known: 展開が依頼の記録に書いた、知っている答える人の名前（取り込みの記録を読む口が写して渡す knownAnswerers）。
export function importRecord(text, { link = false, provenance = false, known = null } = {}) {
  return JSON.stringify({
    schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION,
    ...(provenance ? { heavyProvenance: true } : {}),
    ...(known ? { knownAnswerers: known } : {}),
    sections: answerImportSections(text).map(section => {
      const [, person, exportSha] = /（(.+)、版 [0-9a-f]{12}、書き出し ([0-9a-f]{12})）/.exec(section.heading);
      return { document: '01-回答の記録.md', heading: section.heading, exportSha, version: '0123456789ab', answerer: person, route: 'screen（file の控え）', sectionSha256: section.sha256, ...(link ? { linkRequired: true } : {}) };
    }),
  });
}
// 取り込みの記録は recordFrom の正本から作る（既定は同じ正本。節を後から手で直した形は、直す前の正本を渡す）。
export function judge(files, { recordFrom = files, link = false, provenance = false, known = null } = {}) {
  const sources = sourcesOf(files);
  const model = parseRequirementSet(sources);
  const recordText = answerImportSections(recordFrom['01-回答の記録.md']).length || provenance ? importRecord(recordFrom['01-回答の記録.md'], { link, provenance, known }) : null;
  const imports = checkAnswerImports({ files: sources, model, recordText });
  const blockers = approvalBlockers({ model, verified: imports.verified, unit: '訂正' });
  return { sources, model, recordText, imports, blockers, options: { tier: 2, answerImportRecord: recordText } };
}
export const ids = list => list.map(row => row.id);
export const pageOf = (judged, person) => answerPageData(judged.sources, { ...judged.options, person });
export const aiIds = page => page.data.ai.map(row => row.id);
