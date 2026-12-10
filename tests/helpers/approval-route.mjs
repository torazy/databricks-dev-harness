// 関門の承認（approval create）を、人が答えた経路（board か会話）で呼ぶ試験の前提。
// board の道: board のサーバーが人の押下で書く使い捨ての受領（.harness/runtime/board-decisions/）を、今の固定する組の頁の版で書き、
// approval create に渡す引数（--via board --board-receipt）を返す。期待値（何が通り何が失敗するか）は呼ぶ側の試験のまま。
// 受領の答え（checks）は board と同じく、頁の項目 1 つにつき 1 つ（確かめる項目は ok、選ぶ項目は有効な選択。本番の出す版は head）。
import { approvalTargets, createApproval, pageVersion } from '../../tools/lib/approval.mjs';
import { buildDecisionPage } from '../../tools/lib/decision-page.mjs';
import { writeBoardDecision } from '../../tools/lib/intake.mjs';

// 固定する組がまだ計算できない時（呼ぶ側の試験が承認の失敗を確かめる時）の版。承認はその前の検査で断られる。
const UNKNOWN_VERSION = '0'.repeat(64);
// 頁を作れない時（呼ぶ側の試験が承認の失敗を確かめる時）の答え。承認はその前の検査で断られる。
const UNKNOWN_CHECKS = Object.freeze([{ id: 'C-01', answer: 'ok' }]);

// 今の固定する組（証拠のファイルを除く）の頁の版。計算できなければ UNKNOWN_VERSION。
export async function currentPageVersion(root, options) {
  try { return pageVersion((await approvalTargets(root, options)).artifactHashes); } catch { return UNKNOWN_VERSION; }
}

// 人が頁の全部の項目を確かめた時の答え（board が書く形）。choice の項目は、本番の出す版は head、ほかは最初の選択肢。
export function answersFor(items, choose = {}) {
  return items.map((item) => ({ id: item.id,
    answer: item.kind === 'choice' ? (choose[item.id] ?? (item.id === 'deploy-version' ? 'head' : item.choices[0].value)) : 'ok' }));
}

// 今の頁の答えと、頁を作った時の HEAD（本番への反映だけ。ほかは null）。頁を作れなければ UNKNOWN_CHECKS と null。
export async function currentAnswers(root, options) {
  try {
    const page = await buildDecisionPage(root, { session: options.session, gate: options.gate, artifact: options.artifact ?? [], ...(options.ui_contract ? { ui_contract: options.ui_contract } : {}) });
    return { checks: answersFor(page.items), gitHead: page.gitHead };
  } catch { return { checks: [...UNKNOWN_CHECKS], gitHead: null }; }
}

// board の受領を書き、approval create の引数に経路を足して返す。checks・gitHead を渡さなければ今の頁から作る。
export async function boardApprovalOptions(root, options, { checks, now, version, gitHead } = {}) {
  const current = checks === undefined || gitHead === undefined ? await currentAnswers(root, options) : null;
  const receipt = await writeBoardDecision(root, {
    gate: options.gate, session: options.session, pageVersion: version ?? await currentPageVersion(root, options),
    checks: checks ?? current.checks, gitHead: gitHead === undefined ? current.gitHead : gitHead, ...(now ? { now } : {}),
  });
  return { ...options, via: 'board', board_receipt: receipt };
}

// board の道で承認する（options は approval create と同じ）。
export async function approveViaBoard(root, options, extra) {
  return createApproval(root, await boardApprovalOptions(root, options, extra));
}

// CLI（approval create）に足す経路の引数。board の受領を書いてから返す。
export async function boardRouteArgs(root, options, extra) {
  const routed = await boardApprovalOptions(root, options, extra);
  return ['--via', 'board', '--board-receipt', routed.board_receipt];
}
