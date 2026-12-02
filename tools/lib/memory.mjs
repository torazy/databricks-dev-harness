import { mkdir, readFile, readdir } from "node:fs/promises";
import { randomUUID } from 'node:crypto';
import { basename, join, sep } from "node:path";
import { atomicWrite, cleanInline, compactTimestamp, exists, pathInside, replaceFrontmatterField, repoRelative, slugify, timestamp, withFileLock, assertNoSecrets } from "./shared.mjs";
import { validateReceipt, fileHash } from "./evidence.mjs";
import { sha256 } from "./shared.mjs";
import { sectionBody, replaceSection, currentCheckpoint, sessionRecords, localizeNewSession, japaneseSession, checkpointLabels } from "./session-state.mjs";
import { taskRecords } from "./tasks.mjs";
import { assertSessionLoopsComplete } from "./session-loop.mjs";

export async function sessions(root) {
  return sessionRecords(root, { filterProduct: false });
}

async function findSession(root, id) {
  if (!id) throw new Error("Specify --id.");
  const records = await sessions(root);
  const exact = records.filter(session => session.id === id);
  const matches = exact.length ? exact : records.filter(session => session.id.startsWith(id));
  if (matches.length !== 1) throw new Error(`Session not found or ambiguous: ${id}`);
  return matches[0];
}

export async function startSession(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const title = cleanInline(options.title || options._?.join(" "));
  if (!title) throw new Error("session start requires --title.");
  const now = timestamp();
  const id = `${compactTimestamp()}-${slugify(title)}`;
  const intent = cleanInline(options.intent, "build");
  const routeFile = JSON.parse(await readFile(join(root, "harness/router.json"), "utf8"));
  if (!routeFile.routes.some((r) => r.id === intent)) throw new Error(`Unknown session intent: ${intent}`);
  const requiredGate = ["build", "define", "mock-ui"].includes(intent) ? "product-intent" : "none";
  // 新しい作業記録は「目的・現在・次・停止理由」と、時系列の記録（## 記録）だけを持つ。
  // checkpoint_format: 2 により、最初の記録で初期文面を無駄に退避しない。
  const blocker = requiredGate === "none" ? "none" : `${requiredGate}（作るものの決定）の承認待ち`;
  const content = localizeNewSession(`---\nid: ${id}\ntitle: ${title}\nstatus: active\nintent: ${intent}\nprovider: ${cleanInline(options.provider, "unspecified")}\nphase: define\ngate: ${requiredGate}\ngate_status: ${requiredGate === "none" ? "not-applicable" : "pending"}\nstarted: ${now}\nupdated: ${now}\nlast_checkpoint: ${now}\nrequirement: ${cleanInline(options.requirement, "unassigned")}\narchitecture: ${cleanInline(options.architecture, "unassigned")}\nplan: ${cleanInline(options.plan, "unassigned")}\nbranch: ${cleanInline(options.branch, "unassigned")}\nworktree: ${cleanInline(options.worktree, ".")}\nresources: none\ncheckpoint_format: 2\n---\n\n# 作業セッション: ${title}\n\n## Objective\n\n${cleanInline(options.objective, title)}\n\n## Verified current state\n\n- リポジトリの現状確認は未実施。\n\n## Next actions\n\n- 関係する要件・設計を読み、修正の大きさ（小・中・大）を決めてから進める。\n\n## Blockers and human gates\n\n- ${blocker}\n`);
  const path = join(root, "work/sessions", `${id}.md`);
  await atomicWrite(path, content);
  console.log(repoRelative(root, path));
  return { id, path };
}

// 1 回の checkpoint の欄ごとの上限。数え方は cleanInline の後の Array.from(...).length。
// 検査は CLI の入口（harness.mjs の session checkpoint）だけで行う。駆動役（drive.mjs）が checkpointSession を
// 直接呼ぶ道は停止の記録を失わないために検査しない。上限は 1 回分の大きさを抑えるだけで、作業記録の合計は抑えない。
// 数えるのは Unicode のコードポイント単位（ふつうの日本語 1 字は 1。濁点が分かれた仮名や結合する絵文字は見た目より多く数える）。
export const CHECKPOINT_TEXT_LIMITS = Object.freeze({ summary: 500, next: 500, decision: 500, blocker: 500, evidence: 1000 });

// 上限を超えた欄の一覧を返す（[{ field, length, limit }]）。値の無い欄は数えない。
export function checkpointTextOverruns(options = {}) {
  const overruns = [];
  for (const [field, limit] of Object.entries(CHECKPOINT_TEXT_LIMITS)) {
    const value = options[field];
    if (value === undefined || value === null || value === false || value === "") continue;
    const length = Array.from(cleanInline(value)).length;
    if (length > limit) overruns.push({ field, length, limit });
  }
  return overruns;
}

// 上限を超えた欄があれば日本語の Error で拒む。黙って切らない。
export function assertCheckpointTextLimits(options = {}) {
  const overruns = checkpointTextOverruns(options);
  if (!overruns.length) return;
  const detail = overruns.map(({ field, length, limit }) => `--${field} が ${length} 字です（上限 ${limit} 字）`).join("。");
  throw new Error(`${detail}。作業記録は書いていません。詳しい内容は task（task note）・work/evidence/ のファイル・実行計画（work/plans/）に置き、作業記録には参照（task の ID・ファイルのパス）だけを短く書いて、もう一度 session checkpoint を実行してください。`);
}

export async function checkpointSession(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const initial = await findSession(root, options.id);
  return withFileLock(initial.path, async () => {
    const record = await findSession(root, options.id);
    if (record.status !== "active") throw new Error("Checkpoint requires an active session.");
    if (!options.summary || !options.next) throw new Error("A resumable checkpoint requires --summary and --next (use --next 'none; waiting for ...' at a gate).");
    if (options.expected_revision !== undefined && options.expected_revision !== sha256(record.text)) throw new Error("Session revision changed; re-read before checkpointing.");
    if (options.task && options.task !== "none") {
      const task = (await taskRecords(root)).find(item => item.id === options.task);
      if (!task || task.session !== record.id) throw new Error("Focus task must belong to this session.");
    }
    const now = timestamp();
    let text = record.text;
    for (const [key, value] of Object.entries({ updated: now, last_checkpoint: now })) text = replaceFrontmatterField(text, key, value);
    if (options.phase) {
      const phases = ["define", "mock", "design", "plan", "implement", "verify", "review", "release"];
      if (!phases.includes(options.phase)) throw new Error("Unknown phase.");
      if (record.gate_status === "pending" && ["implement", "verify", "release"].includes(options.phase)) throw new Error("Resolve the pending human gate before advancing.");
      text = replaceFrontmatterField(text, "phase", options.phase);
    }
    const prior = currentCheckpoint(record.text);
    const currentBody = sectionBody(record.text, "Verified current state");
    const nextBody = sectionBody(record.text, "Next actions");
    const blockerBody = sectionBody(record.text, "Blockers and human gates");
    const nextBlockerBody = options.blocker ? `- ${cleanInline(options.blocker)}` : blockerBody;
    const japanese = japaneseSession(record.text);
    if (record.checkpoint_format !== "2" || currentBody !== `- ${prior.current}` || nextBody !== `- ${prior.next}` || blockerBody !== nextBlockerBody) {
      text += japanese
        ? `\n## 以前の状態（${now}に保存）\n\n### 以前の確認済みの状態\n\n${currentBody}\n\n### 以前の次の作業\n\n${nextBody}\n\n### 以前の停止理由と人の判断\n\n${blockerBody}\n`
        : `\n## Previous state archived ${now}\n\n### Previous verified current state\n\n${currentBody}\n\n### Previous next actions\n\n${nextBody}\n\n### Previous blockers and human gates\n\n${blockerBody}\n`;
      text = replaceFrontmatterField(text, "checkpoint_format", "2");
    }
    text = replaceSection(text, "Verified current state", `- ${cleanInline(options.summary)}`);
    text = replaceSection(text, "Next actions", `- ${cleanInline(options.next)}`);
    if (options.blocker) text = replaceSection(text, "Blockers and human gates", nextBlockerBody);
    if (options.task) text = replaceFrontmatterField(text, "focus_task", options.task === "none" ? "unassigned" : options.task);
    const fields = ["summary", "decision", "evidence", "next", "blocker", "task"];
    const label = key => japanese ? checkpointLabels[key] : key;
    text += `\n## ${japanese ? "記録" : "Checkpoint"} ${now}\n\n${fields.filter((key) => options[key]).map((key) => `- ${label(key)}: ${cleanInline(options[key])}`).join("\n")}\n`;
    if (sha256(await readFile(record.path, "utf8")) !== sha256(record.text)) throw new Error("Session revision changed during checkpoint.");
    await atomicWrite(record.path, text);
    console.log(repoRelative(root, record.path));
  });
}

export async function closeSession(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const initial = await findSession(root, options.id);
  return withFileLock(pathInside(root,'work/tasks/.collection'),()=>withFileLock(initial.path, async () => {
    const record = await findSession(root, options.id);
    if (record.status !== "active") throw new Error("Only an active session can be closed.");
    const outcome = cleanInline(options.outcome, "completed");
    if (!["completed", "blocked", "superseded"].includes(outcome)) throw new Error("Unknown session outcome.");
    if (!options.summary) throw new Error("Closing requires --summary.");
    if (outcome === "completed") {
      if ((await taskRecords(root)).some(t=>t.session===record.id && !['done','cancelled'].includes(t.status))) throw new Error('Session has nonterminal tasks; complete or explicitly cancel them first.');
      if (record.id !== basename(record.path, '.md')) throw new Error('Session identity does not match its file.');
      if (record.gate_status === "pending") throw new Error(`Human gate remains pending: ${record.gate}`);
      await assertSessionLoopsComplete(root, record.id);
      if (!options.verifier_evidence || !record.requirement || record.requirement === "unassigned") throw new Error("Completion requires a linked requirement and --verifier-evidence receipt.");
      const receipt=await validateReceipt(root, options.verifier_evidence, { sessionId: record.id, requirement: record.requirement, implementer: record.provider });
      if (record.completion_revoked_at) {
        if (receipt.sessionEpoch!==record.resume_epoch) throw new Error('Completion was withdrawn; a new independent receipt bound to the resumed epoch is required.');
      }
    }
    if (sha256(await readFile(record.path,'utf8'))!==record.revision) throw new Error('Session changed during close.');
    if(outcome==='completed') {
      if ((await taskRecords(root)).some(t=>t.session===record.id&&!['done','cancelled'].includes(t.status))) throw new Error('Session acquired nonterminal tasks during close.');
    }
    let text = replaceFrontmatterField(record.text, "status", outcome);
    text = replaceFrontmatterField(text, "updated", timestamp());
    text += japaneseSession(record.text)
      ? `\n## 終了 ${timestamp()}\n\n- 結果: ${{ completed: "完了", blocked: "中断", superseded: "別の作業へ引継ぎ" }[outcome]}（${outcome}）\n- 要約: ${cleanInline(options.summary)}\n- 独立した確認: ${cleanInline(options.verifier_evidence, "なし（完了ではない）")}\n`
      : `\n## Closed ${timestamp()}\n\n- Outcome: ${outcome}\n- Summary: ${cleanInline(options.summary)}\n- Independent evidence: ${cleanInline(options.verifier_evidence, "not applicable; not completed")}\n`;
    await atomicWrite(record.path, text);
    console.log(repoRelative(root, record.path));
  }));
}

export async function resumeSession(root, options) {
  assertNoSecrets(JSON.stringify(options));
  for(const key of Object.keys(options)) if(!['_','id','expected_revision','summary','owner_stopped','correct_completion'].includes(key)) throw new Error('Unknown session resume option: '+key);
  if(options.owner_stopped!==true || !cleanInline(options.summary) || !/^[a-f0-9]{64}$/.test(options.expected_revision||'')) throw new Error('Resume requires --owner-stopped, --summary and --expected-revision.');
  if(options.correct_completion!==undefined && options.correct_completion!==true) throw new Error('--correct-completion is a flag.');
  const initial=await findSession(root,options.id);
  return withFileLock(initial.path,async()=>{
    const record=await findSession(root,options.id);
    if(record.id!==options.id || record.revision!==options.expected_revision) throw new Error('Exact session ID and current revision required.');
    const correction=options.correct_completion===true;
    if(correction ? record.status!=='completed' : !['blocked','superseded'].includes(record.status)) throw new Error('Resume requires blocked/superseded, or explicit correction of completed work.');
    if(correction && !(await taskRecords(root)).some(t=>t.session===record.id&&!['done','cancelled'].includes(t.status))) throw new Error('Completion correction requires nonterminal tasks.');
    const now=new Date().toISOString(),epoch=randomUUID();
    let text=replaceFrontmatterField(record.text,'status','active');
    text=replaceFrontmatterField(text,'resume_epoch',epoch);
    text=replaceFrontmatterField(text,'updated',now);
    if(correction) text=replaceFrontmatterField(text,'completion_revoked_at',now);
    text+=japaneseSession(record.text)
      ? `\n## 再開 ${now}\n\n- 再開前の状態: ${record.status}\n- 完了の取消し: ${correction?'あり':'なし'}\n- 前の作業者の停止: 申告の記録（処理の停止は確認していない）\n- 要約: ${cleanInline(options.summary)}\n- 人の判断・自律ループ・予算の記録は変更していない。\n`
      : `\n## Resumed ${now}\n\n- Previous state: ${record.status}\n- Completion withdrawn: ${correction}\n- Owner stopped: recorded assertion; not process verification\n- Summary: ${cleanInline(options.summary)}\n- Gates, loop and budget records are unchanged.\n`;
    if(sha256(await readFile(record.path,'utf8'))!==record.revision) throw new Error('Session changed during resume.');
    await atomicWrite(record.path,text);
    return {id:record.id,status:'active',revision:sha256(text),resumeEpoch:epoch,completionWithdrawn:correction,executionAuthorized:false};
  });
}

// 知見のファイル名は人が読んで中身が分かる題にする（日時は front matter の recorded_at に残す）。
// NFKC にし、大文字小文字を保ち、文字と数字以外を「-」にし、60 文字までにする。Windows の予約名と
// 索引（INDEX）は避け、同じフォルダーに同じ名前（大文字小文字を区別しない）があれば -2、-3 … を付ける。
async function knowledgeFileName(directory, title) {
  let stem = Array.from(String(title ?? '').normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')).slice(0, 60).join('').replace(/-+$/, '');
  if (!stem) stem = '知見';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9]|index)$/i.test(stem)) stem = `${stem}-知見`;
  const taken = new Set((await readdir(directory)).map(entry => entry.toLowerCase()));
  let candidate = `${stem}.md`;
  for (let suffix = 2; taken.has(candidate.toLowerCase()); suffix += 1) candidate = `${stem}-${suffix}.md`;
  return candidate;
}

export async function addKnowledge(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const scope = cleanInline(options.scope, "product");
  if (!["product", "harness"].includes(scope)) throw new Error("--scope must be product or harness.");
  for (const key of ["title", "body", "source", "confidence", "applies_to"]) if (!options[key]) throw new Error(`knowledge add requires --${key.replaceAll("_", "-")}.`);
  if (!["high", "medium", "low"].includes(options.confidence)) throw new Error("Confidence must be high, medium, or low.");
  if (options.kind && !["fact", "decision", "pattern", "pitfall"].includes(options.kind)) throw new Error("Unknown knowledge kind.");
  if (!/^https:\/\//.test(options.source)) await fileHash(root, options.source);
  const now = timestamp();
  const calendarDate = (value, label) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new Error(`${label} must be a valid YYYY-MM-DD date.`);
    return value;
  };
  const reviewAfter = calendarDate(options.review_after || new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10), "--review-after");
  // 登録した時刻と、出典を実際に確かめた日を分ける。確かめた日が無ければ未確認と記録する。
  const verifiedAt = options.verified_at === undefined ? "unverified" : calendarDate(String(options.verified_at), "--verified-at");
  const directory = join(root, "docs", scope, "knowledge");
  await mkdir(directory, { recursive: true });
  const indexPath = join(directory, "INDEX.md");
  return withFileLock(indexPath, async () => {
    // 名前の重なりの判定と書き込みを同じロックの中で行う（同時の登録や同じ題の置き換えで前の文書を壊さない）。
    const path = join(directory, await knowledgeFileName(directory, options.title));
    const supersedes = cleanInline(options.supersedes, "none");
    if (supersedes !== "none") {
      const priorPath = pathInside(root, supersedes);
      if (!priorPath.startsWith(directory + sep)) throw new Error("Superseded knowledge must be in the same scope.");
      let prior = await readFile(priorPath, "utf8");
      prior = replaceFrontmatterField(prior, "status", "superseded");
      prior = replaceFrontmatterField(prior, "superseded_by", repoRelative(root, path));
      await atomicWrite(priorPath, prior);
    }
    const content = `---\ntitle: ${cleanInline(options.title)}\nstatus: current\nkind: ${cleanInline(options.kind, "fact")}\nconfidence: ${options.confidence}\nsource: ${cleanInline(options.source)}\nrecorded_at: ${now}\nverified_at: ${verifiedAt}\nreview_after: ${reviewAfter}\napplies_to: ${cleanInline(options.applies_to)}\nsupersedes: ${supersedes}\n---\n\n# ${cleanInline(options.title)}\n\n${cleanInline(options.body)}\n\n## 適用範囲と例外\n\n${cleanInline(options.applies_to)}\n`;
    await atomicWrite(path, content);
    const index = await exists(indexPath) ? await readFile(indexPath, "utf8") : `# ${scope} knowledge\n`;
    await atomicWrite(indexPath, `${index}\n- [${cleanInline(options.title)}](${basename(path)}) — 確からしさ ${options.confidence}; 出典の確認 ${verifiedAt === "unverified" ? "未確認" : verifiedAt}; 見直し ${reviewAfter}${supersedes !== "none" ? `; 置き換え元 ${supersedes}` : ""}\n`);
    console.log(repoRelative(root, path));
    return { path };
  });
}
