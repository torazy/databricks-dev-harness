// requirements reflect: 取り込み済みで、まだ正本に写していない答えの案内を、もう一度出す（読むだけ。何も書かない）。
// 取り込み（requirements import）の出力の reflect は 1 回しか出ない。会話が切れた後・要約された後・道具を更新した後でも、
// 正本の組と取り込みの記録から、同じ案内を作り直す。写さずに回答の画面を作り直すと、同じ事を人にもう一度聞く事になる。
// - 見るのは、照合の通った取り込みの節の全部（前の版で取り込んだ節も）。
// - 出すのは、まだ写していない物だけ（照らす側と同じ関数から作るので、案内のとおりに写した物は、次からは出ない）。
import { REQUIREMENTS_DIRECTORY } from './product-documents.mjs';
import { checkAnswerImports, checkRequirements, reflectGuide, splitRestGuide } from './requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { readAnswerImportRecordText } from './requirements-views.mjs';
import { exists, pathInside } from './shared.mjs';
import { isBriefAmendTitle } from './requirements-weight.mjs';

export const REFLECT_COMMAND = 'requirements reflect';

// 表のセルにそのまま入れられる形（取り込みが回答の記録のセルを書く時と同じ逃がし方: 縦棒は \|、改行は <br>）。
const cellReadyText = text => String(text ?? '').replace(/\r\n?/g, '\n').replaceAll('|', '\\|').replace(/\n/g, '<br>');
// 表の行をそのまま足す案内（text が行そのもの）と、文書の文を言う案内（骨子の直し）は、セルに入れる文ではない。
const isWholeRow = item => item.row === null && /^\|.*\|$/.test(String(item.text ?? '').trim());
// 骨子の直しの未決に「書き直す（…下に書く）」と答えた時: 未決を閉じる案内の状態の文に、人が書いた文も入れる（「決定（書き直す: 書いた文）」）。
// 要件の文書に入らない欄（画面のあら絵）の直しでも、書いた文が未決の一覧に残る。答えの形と、照らす側（未決が閉じたか）は変えない。
const REWRITE_ANSWER = /^(?:[^:：\s]{1,3}[:：]\s*)?(書き直す)[^。]*。補足: ([\s\S]+)$/;
function rewriteWordsGuide(items, model) {
  if (!model) return items;
  return items.map(item => {
    if (item.kind !== 'answer' || item.column !== '状態' || !isBriefAmendTitle(model.issues.find(issue => issue.id === item.row)?.title)) return item;
    const written = REWRITE_ANSWER.exec(String(model.answers.filter(answer => answer.id === item.question && String(answer.answer ?? '').trim()).at(-1)?.answer ?? '').trim());
    return written && /^決定（書き直す/.test(item.text) ? { ...item, text: `決定（${written[1]}: ${written[2].trim()}）` } : item;
  });
}
/**
 * 案内の text を、表のセルにそのまま入れられる形にする（純粋な関数）。照らす側は、逃がした縦棒を縦棒と読む。
 * @param {object[]} items
 */
export function cellReadyGuide(items, model = null, verified = null) {
  const ready = rewriteWordsGuide(items, model).map(item => (item.kind === 'brief-amend' || isWholeRow(item) || typeof item.text !== 'string' ? item : { ...item, text: cellReadyText(item.text) }));
  // 「片方は、使い始める前までに決める」と答えた観点の、残りの 1 行（道具の文。ID は、先に示した行の後ろにずらす）。
  return model && verified ? [...ready, ...splitRestGuide(model, verified, ready.filter(isWholeRow).length)] : ready;
}
export const NOTHING_TO_REFLECT_TEXT = '写していない答えはありません。';

/**
 * 取り込み済みで、まだ正本に写していない答えの案内（取り込みの出力の reflect と同じ形の列）。正本の組が無い時は空。
 * @returns {Promise<{ kind: string, question: string|null, file: string|null, row: string|null, table: string|null, column: string|null, text: string, source: string|null, todo: string }[]>}
 */
export async function pendingReflect(root, { tier } = {}) {
  const dir = pathInside(root, REQUIREMENTS_DIRECTORY);
  if (!await exists(dir)) return [];
  const files = await readRequirementSources(dir);
  const model = parseRequirementSet(files);
  // 記録は、依頼の記録の印と名前を足した物（取り込みが案内を作る時と同じ）。
  const recordText = await readAnswerImportRecordText(dir);
  // 先に点検を回す（答えの反映の漏れを、点検と同じ所から集める）。
  checkRequirements({ files, model, tier, answerImportRecord: recordText });
  const { verified } = checkAnswerImports({ files, model, recordText });
  // 骨子の直しに「前のまま」「書き直す」と答えた後の、文書に残っている文・戻っていない文（取り込みの出力と同じ関数から作る）。
  const importLib = await import('./requirements-import.mjs');
  return [...cellReadyGuide(reflectGuide(model, verified), model, verified), ...importLib.briefAmendReflect(await importLib.briefAmendLeftoversOf(root))];
}

/** 骨子の直しの残り 1 件を、まとまりの承認を止める理由の 1 行にする（依頼の承認の断りと同じ中身。直すのは AI）。 */
export const briefAmendStopLine = problem => `AI が直す事（人には聞き直しません）: 骨子の直し ${problem.issue}「${problem.label}」に、人は「${problem.answer}」と答えましたが、要件の文書がそのとおりに直っていません（${
  problem.kind === 'missing' ? `直しで消した文「${problem.text}」が、要件の文書に戻っていません` : `残っている文「${problem.text}」: ${(problem.paths ?? []).join('、')}`}）。「前のまま」なら合意した骨子の前の文に戻し、「書き直す」なら人が書いた文にしてから、表示を作り直します`;
/**
 * まとまりの承認を止める、骨子の直しの残り（承認がまだの依頼だけ。骨子の直しの無い依頼・前の版の依頼では空）。
 * @returns {Promise<string[]>}
 */
export async function briefAmendStops(root) {
  const importLib = await import('./requirements-import.mjs');
  return (await importLib.briefAmendLeftoversOf(root, { openOnly: true })).map(briefAmendStopLine);
}

/** 写していない答えがある時の知らせ（CLI の requirements views・requirements check が足す 1 行）。0 件なら null。 */
export function pendingReflectNotice(count, tier) {
  if (!(count > 0)) return null;
  return `取り込み済みで、まだ正本に写していない答えが ${count} 件あります。画面を渡す前に ${REFLECT_COMMAND} --tier ${tier ?? '2|3'} のとおりに写してください（写さずに画面を渡すと、同じ事をもう一度聞きます）。`;
}
