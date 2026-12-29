// 承認した範囲の確かめを「まとめて」行う試験の材料。一時の案件に、依頼（まとまり）を n 件作って全部を本当に承認し、
// 作業記録を完了にする。どの承認も、製品全体の決まりの行（非機能の値など）を固定している。
// 期待値（何が通り何が断られるか）は呼ぶ側の試験が持つ。
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createIntake } from '../../tools/lib/intake.mjs';
import { approvalScopeStatus } from '../../tools/lib/requirements-approval.mjs';
import { writeRequirementViews } from '../../tools/lib/requirements-views.mjs';
import { answerAsHuman, approveAsHuman, fillRequirementTemplate } from './intake-human.mjs';
import { repository, installWorkloadCatalog } from './workloads.mjs';

export const REQUIREMENT_SET = 'docs/product/requirements';
export const OVERALL = `${REQUIREMENT_SET}/02-全体に関わること.md`;
export const PRODUCT = `${REQUIREMENT_SET}/00-目的と範囲.md`;
// 雛形を埋める補助が置く、権限の観点の非機能の行（製品全体の決まりの 1 行）。
export const PERMISSION_ROW = /^\| 権限の扱い \| (NF-\d+) \| 権限 \| 該当なし（合成の試験の材料） \|.*$/m;
export const PERMISSION_VALUE = '該当なし（合成の試験の材料）';

/** 一時の案件の根に、道具が読む最小の物（workload の一覧・schema・設定）を置く。 */
export async function prepareProject(root) {
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: '試験の製品' }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}

export const unitTitle = index => `依頼${String(index + 1).padStart(2, '0')}`;

async function setSessionStatus(root, session, status) {
  const path = join(root, 'work/sessions', `${session}.md`);
  const text = await readFile(path, 'utf8');
  assert.match(text, /^status: \S+$/m, '材料の前提: 作業記録に status がある');
  await writeFile(path, text.replace(/^status: \S+$/m, `status: ${status}`));
}

/**
 * 依頼を n 件作り、全部を人の言葉で承認し、作業記録を完了にする。
 * later に番号（0 始まり）を渡した依頼は、ここでは承認しない。呼ぶ側が、正本を直した後に approveLater(番号) で承認する
 * （依頼によって承認した時の中身が違う材料を作る）。
 * @returns {Promise<{ root: string, sessions: string[], intakes: object[], permissionId: string, approveLater: (index: number) => Promise<void> }>}  sessions は作った順。
 */
export async function approvedUnits(root, count, { actors = [], later = [] } = {}) {
  const intakes = [];
  for (let index = 0; index < count; index += 1) {
    intakes.push(await createIntake(root, { title: unitTitle(index), summary: '合成の依頼。実資源へのアクセスはしない。', workload: ['api'], tier: '2' }));
  }
  await fillRequirementTemplate(root);
  for (const manifest of intakes) {
    for (const question of manifest.questions) await answerAsHuman(root, { id: manifest.id, question: question.id, answer: `合成の回答（${question.id}）`, actor: 'fixture' });
  }
  await writeRequirementViews(join(root, REQUIREMENT_SET), { tier: 2 });
  const sessions = intakes.map(manifest => manifest.sessionId);
  const approve = async index => {
    await approveAsHuman(root, { id: intakes[index].id, actor: actors[index] ?? 'owner', evidence: '合成の判断' });
    await setSessionStatus(root, sessions[index], 'completed');
  };
  const approveLater = async index => {
    await approve(index);
    assert.equal((await approvalScopeStatus(root, sessions[index])).state, 'current', `材料の前提: ${sessions[index]} は承認済みで要確認でない`);
  };
  for (const index of intakes.keys()) if (!later.includes(index)) await approve(index);
  for (const [index, session] of sessions.entries()) if (!later.includes(index)) assert.equal((await approvalScopeStatus(root, session)).state, 'current', `材料の前提: ${session} は承認済みで要確認でない`);
  const permissionId = PERMISSION_ROW.exec(await readFile(join(root, OVERALL), 'utf8'))?.[1];
  assert.ok(permissionId, '材料の前提: 権限の観点の非機能の行がある');
  return { root, sessions, intakes, permissionId, approveLater };
}

/** 製品全体の決まりを 1 行直す（権限の観点の非機能の値）。変更の記録も書き、表示を作り直す。 */
export async function editPermissionRule(root, permissionId, { value = '全社員が全部の売上を見られる', record = '0001-権限の扱い' } = {}) {
  const path = join(root, OVERALL);
  const text = await readFile(path, 'utf8');
  const line = new RegExp(`^(\\| 権限の扱い \\| ${permissionId} \\| 権限 \\| )[^|]*( \\|.*)$`, 'm');
  assert.match(text, line, '材料の前提: 権限の行がある');
  await writeFile(path, text.replace(line, (_, head, tail) => `${head}${value}${tail}`));
  if (record) await writeChangeRecord(root, record, permissionId);
  else await writeRequirementViews(join(root, REQUIREMENT_SET), { tier: 2 });
}

/** 変更の記録（形 3 の節を全部持つ物）を書き、表示を作り直す。 */
export async function writeChangeRecord(root, name, id) {
  await mkdir(join(root, REQUIREMENT_SET, '変更'), { recursive: true });
  await writeFile(join(root, REQUIREMENT_SET, '変更', `${name}.md`),
    `---\ndoc_format: 3\npart: 変更\nstatus: draft\n---\n\n# 変更 ${name}\n\n## 依頼の原文\n\n決まりを直したい。\n\n## 何を変えるか\n\n${id} を直す。\n\n## 触れる ID\n\n| 中身 | ID | 扱い |\n|---|---|---|\n| 値を直す | ${id} | 直す |\n\n`
    + '## 承認\n\n| 日付 | 決めたこと | 承認した人 |\n|---|---|---|\n| 2026-12-05 | 採る | 依頼した人 |\n');
  await writeRequirementViews(join(root, REQUIREMENT_SET), { tier: 2 });
}
