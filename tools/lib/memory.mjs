import { mkdir, readFile, readdir } from "node:fs/promises";
import { randomUUID } from 'node:crypto';
import { basename, join, sep } from "node:path";
import { atomicWrite, cleanInline, compactTimestamp, exists, pathInside, replaceFrontmatterField, repoRelative, slugify, timestamp, withFileLock, assertNoSecrets } from "./shared.mjs";
import { validateReceipt, fileHash } from "./evidence.mjs";
import { sha256 } from "./shared.mjs";
import { sectionBody, replaceSection, currentCheckpoint, sessionRecords, localizeNewSession, japaneseSession, checkpointLabels } from "./session-state.mjs";
import { taskRecords } from "./tasks.mjs";
import { assertSessionLoopsComplete } from "./session-loop.mjs";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { bindConversation, conversationFromEnv, conversationKey, conversationState, readClaims, seenLabel } from "./work-claims.mjs";
import { pendingResponseCommits } from "./edit-records.mjs";

// ---- 作業記録の現在地----
// start・checkpoint・claim・close は、git から今の枝と HEAD を読み、作業記録の branch・head に書く。checkpoint と close は記録の塊に
// 「現在地」の 1 行（枝・HEAD・この作業記録に帰属したコミット・work/ の外の未コミット数）を足す。git が無い・読めない・案件のフォルダーが
// git のトップでない時は unassigned のまま書き、例外を投げない。成功の後、環境に会話の ID があれば、その会話をこの作業記録に結ぶ。
const POSITION_GIT_MS = 5000;
const POSITION_COMMITS_SHOWN = 5;
const foldPath = process.platform === "win32" ? value => value.toLowerCase() : value => value;
function realOrSame(path) { try { return realpathSync.native(path); } catch { return resolve(path); } }

function positionGit(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(key)));
  return args => {
    const result = spawnSync("git", ["--no-optional-locks", "-C", root, ...args], { encoding: "utf8", env, timeout: POSITION_GIT_MS, windowsHide: true, shell: false });
    return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "" };
  };
}

export function gitPosition(root) {
  const none = { branch: "unassigned", head: "unassigned", dirty: null };
  try {
    const run = positionGit(root);
    const top = run(["rev-parse", "--show-toplevel"]);
    if (!top.ok || foldPath(realOrSame(top.stdout.trim())) !== foldPath(realOrSame(root))) return none;
    const headResult = run(["rev-parse", "--verify", "-q", "HEAD"]);
    const head = headResult.ok && /^[0-9a-f]{40,64}$/.test(headResult.stdout.trim()) ? headResult.stdout.trim() : "unassigned";
    const symbolic = run(["symbolic-ref", "--short", "-q", "HEAD"]);
    const branch = symbolic.ok && symbolic.stdout.trim() ? symbolic.stdout.trim() : head !== "unassigned" ? "detached" : "unassigned";
    const status = run(["status", "--porcelain=v1", "-z", "-uall", "--no-renames"]);
    const dirty = status.ok ? status.stdout.split("\0").filter(token => token.length >= 4 && !token.slice(3).startsWith("work/")).length : null;
    return { branch, head, dirty };
  } catch { return none; }
}

// 前の記録の HEAD（previousHead）から今の HEAD（currentHead）までの範囲のコミットの SHA の集合。前の記録の HEAD が無い・今の枝の
// 祖先でない（rebase・reset など）・git を読めない時は null（呼び手は時刻で比べる今までの扱いに戻る）。範囲が空なら空の集合。
function commitRange(root, previousHead, currentHead) {
  const id = /^[0-9a-f]{40,64}$/;
  if (!id.test(String(previousHead ?? "")) || !id.test(String(currentHead ?? ""))) return null;
  if (previousHead === currentHead) return new Set();
  try {
    const run = positionGit(root);
    if (!run(["merge-base", "--is-ancestor", previousHead, currentHead]).ok) return null;
    const listed = run(["rev-list", `${previousHead}..${currentHead}`]);
    return listed.ok ? new Set(listed.stdout.split(/\s+/).filter(sha => id.test(sha))) : null;
  } catch { return null; }
}

// この作業記録に帰属したコミットと、この会話のまだ帰属していない応答の中のコミットのうち、前の記録の後の物（古い順）。
// 前の記録の HEAD（previousHead。作業記録の head 欄）が今の枝にあれば、その HEAD から今の HEAD までの範囲にある物だけにする（秒で比べない。
// 前の記録と同じ秒のコミットも落とさない。work/ だけのコミットは台帳にも応答の中のコミットにも入らない）。
// 前の記録の HEAD が無い・今の枝に無い時だけ、台帳の物は帰属の時刻が since（前の記録の時刻）より後の物、応答の中の物はコミットの時刻（秒）が
// 前の記録の時刻（秒）より後の物にする（同じ秒は記録済みとみなす）。
function positionCommits(root, sessionId, since, conversation, previousHead, currentHead) {
  const range = commitRange(root, previousHead, currentHead);
  const after = Date.parse(since ?? "");
  const found = [];
  try {
    for (const commit of readClaims(root).sessions[sessionId]?.commits ?? []) {
      if (range ? range.has(commit.sha) : !Number.isFinite(after) || Date.parse(commit.at ?? "") > after) found.push(commit);
    }
  } catch { /* 台帳が読めなければ帰属したコミットは無しとする */ }
  if (conversation) {
    try {
      for (const commit of pendingResponseCommits(root, { session_id: conversation.id })) {
        if (found.some(known => known.sha === commit.sha)) continue;
        if (range ? !range.has(commit.sha) : Number.isFinite(after) && Number.isFinite(commit.time) && commit.time * 1000 <= Math.floor(after / 1000) * 1000) continue;
        found.push(commit);
      }
    } catch { /* 応答の中のコミットが読めなくても記録は続ける */ }
  }
  if (range) return found;
  const boundary = /^[0-9a-f]{40,64}$/.test(String(previousHead ?? "")) ? found.findIndex(commit => commit.sha === previousHead) : -1;
  return boundary >= 0 ? found.slice(boundary + 1) : found;
}

// 現在地の行を書くか。git を読めない（git が無い・管理外・案件のフォルダーが git のトップでない）上に、台帳で帰属したコミットも無い時は、
// 行に示せる物が無い（枝・HEAD は unassigned、未コミットは不明）ので書かない（作業記録の branch・head は unassigned のまま書く）。
// 記録の塊を「要約」「次」だけの今の形に保つ（tests/session-size.test.mjs の git の無い案件の試験）。
const positionKnown = (position, commits) => !(position.branch === "unassigned" && position.head === "unassigned" && position.dirty === null && !commits.length);

function positionLine(position, commits, japanese) {
  const headShort = /^[0-9a-f]{40,64}$/.test(position.head) ? position.head.slice(0, 7) : position.head;
  const shown = commits.slice(-POSITION_COMMITS_SHOWN).map(commit => `${commit.sha.slice(0, 7)} ${cleanInline(commit.subject).slice(0, 80)}`.trim());
  const more = commits.length > shown.length ? (japanese ? ` ほか${commits.length - shown.length}件` : ` and ${commits.length - shown.length} more`) : "";
  if (japanese) {
    const commitText = commits.length ? `この作業のコミット ${commits.length} 件（${shown.join("、")}${more}）` : "この作業のコミット 0 件";
    const dirtyText = position.dirty === null ? "未コミット 不明（git を読めません）" : `未コミット ${position.dirty} 件（work/ の外）`;
    return `- 現在地: 枝 ${position.branch}・HEAD ${headShort}・${commitText}・${dirtyText}`;
  }
  const commitText = commits.length ? `commits of this work ${commits.length} (${shown.join(", ")}${more})` : "commits of this work 0";
  const dirtyText = position.dirty === null ? "uncommitted unknown (git unavailable)" : `uncommitted ${position.dirty} (outside work/)`;
  return `- position: branch ${position.branch}, HEAD ${headShort}, ${commitText}, ${dirtyText}`;
}

function withPosition(text, position) {
  return replaceFrontmatterField(replaceFrontmatterField(text, "branch", position.branch), "head", position.head);
}

// 成功の後に、環境の会話をこの作業記録に結ぶ。会話の ID が無い・台帳に書けない時は何もしない（記録の成否を変えない）。
async function bindFromEnv(root, workSession, via) {
  const conversation = conversationFromEnv();
  if (!conversation) return { bound: false, previousOwner: null, previousWorkSession: null };
  try { return { bound: true, conversation, ...(await bindConversation(root, { ...conversation, workSession, via })) }; }
  catch { return { bound: false, previousOwner: null, previousWorkSession: null }; }
}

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
  const position = gitPosition(root);
  const content = localizeNewSession(`---\nid: ${id}\ntitle: ${title}\nstatus: active\nintent: ${intent}\nprovider: ${cleanInline(options.provider, "unspecified")}\nphase: define\ngate: ${requiredGate}\ngate_status: ${requiredGate === "none" ? "not-applicable" : "pending"}\nstarted: ${now}\nupdated: ${now}\nlast_checkpoint: ${now}\nrequirement: ${cleanInline(options.requirement, "unassigned")}\narchitecture: ${cleanInline(options.architecture, "unassigned")}\nplan: ${cleanInline(options.plan, "unassigned")}\nbranch: ${cleanInline(options.branch, position.branch)}\nhead: ${position.head}\nworktree: ${cleanInline(options.worktree, ".")}\nresources: none\ncheckpoint_format: 2\n---\n\n# 作業セッション: ${title}\n\n## Objective\n\n${cleanInline(options.objective, title)}\n\n## Verified current state\n\n- リポジトリの現状確認は未実施。\n\n## Next actions\n\n- 関係する要件・設計を読み、修正の大きさ（小・中・大）を決めてから進める。\n\n## Blockers and human gates\n\n- ${blocker}\n`);
  const path = join(root, "work/sessions", `${id}.md`);
  await atomicWrite(path, content);
  console.log(repoRelative(root, path));
  const claim = await bindFromEnv(root, id, "start");
  return { id, path, branch: position.branch, head: position.head, claim };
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
    const label = key => japanese ? checkpointLabels[key] : key;
    const position = gitPosition(root);
    text = withPosition(text, position);
    const commits = positionCommits(root, record.id, record.last_checkpoint, conversationFromEnv(), record.head, position.head);
    // 現在地の行は「次」より前（要約・判断・証拠の後）に置き、記録の塊を「次」（と止まっている理由・task）で終える。
    const line = key => options[key] ? [`- ${label(key)}: ${cleanInline(options[key])}`] : [];
    const lines = [...["summary", "decision", "evidence"].flatMap(line), ...(positionKnown(position, commits) ? [positionLine(position, commits, japanese)] : []), ...["next", "blocker", "task"].flatMap(line)];
    text += `\n## ${japanese ? "記録" : "Checkpoint"} ${now}\n\n${lines.join("\n")}\n`;
    if (sha256(await readFile(record.path, "utf8")) !== sha256(record.text)) throw new Error("Session revision changed during checkpoint.");
    await atomicWrite(record.path, text);
    console.log(repoRelative(root, record.path));
    const claim = await bindFromEnv(root, record.id, "checkpoint");
    return { id: record.id, path: record.path, branch: position.branch, head: position.head, claim };
  });
}

// 作業記録に今の会話を結ぶ。作業記録の status・resume_epoch・last_checkpoint・updated は変えず、branch・head を今の git から書き、
// 末尾に「引継ぎ」の塊（引き継いだ時刻と前の持ち主の 1 行と現在地の行）を足す。成功のたびに作業記録を書くので、環境に会話の ID が無い
// provider の hook（hook-policy.mjs の confirmBindingPlan）は、他の記録の操作と同じく「予定の後に作業記録が更新された」ことで成功を確かめられる。
// 「引継ぎ」の塊は「## 記録」ではないので、最後の記録（要約・次）の読み方は変えない。
// 進行中（active）の作業記録だけ。閉じた・止めた作業記録を開き直すのは今のまま session resume。
const OWNER_STATE_TEXT = { responding: ["応答中", "responding"], idle: ["応答を終えた", "idle"], stale: ["止まっている", "stale"] };
function claimLine(at, owner, self, japanese) {
  const index = japanese ? 0 : 1;
  const state = owner ? (OWNER_STATE_TEXT[owner.state] ?? ["状態不明", "unknown"])[index] : "";
  if (japanese) {
    const former = !owner ? "前の持ち主 なし" : self && owner.key === self ? "前の持ち主 この会話（持ち主は変わらない）"
      : `前の持ち主 ${cleanInline(owner.provider)}・${state}・最後に見えた ${seenLabel(owner.lastSeen, "未記録")}`;
    return `- 引継ぎ: ${at} にこの作業記録を引き継いだ（${former}）`;
  }
  const former = !owner ? "previous owner none" : self && owner.key === self ? "previous owner this conversation (unchanged)"
    : `previous owner ${cleanInline(owner.provider)}, ${state}, last seen ${seenLabel(owner.lastSeen, "not recorded")}`;
  return `- claimed: ${at} took over this session (${former})`;
}
export async function claimSession(root, options = {}) {
  assertNoSecrets(JSON.stringify(options));
  const initial = await findSession(root, options.id);
  return withFileLock(initial.path, async () => {
    const record = await findSession(root, options.id);
    if (record.status !== "active") throw new Error(`session claim は進行中（active）の作業記録だけに使えます（${record.id} は ${record.status}）。閉じた・止めた作業記録を開き直すのは session resume です。`);
    const position = gitPosition(root);
    const conversation = conversationFromEnv();
    const now = timestamp();
    const japanese = japaneseSession(record.text);
    let owner = null;
    try {
      const ledger = readClaims(root);
      const key = ledger.sessions[record.id]?.owner;
      const entry = key ? ledger.conversations[key] : null;
      if (entry) owner = { key, provider: entry.provider, state: conversationState(entry, options.now), lastSeen: entry.lastSeen };
    } catch { /* 台帳が読めなければ前の持ち主は無しとして書く */ }
    const self = conversation ? conversationKey(conversation.provider, conversation.id) : null;
    const commits = positionCommits(root, record.id, record.last_checkpoint, conversation, record.head, position.head);
    const lines = [claimLine(now, owner, self, japanese), ...(positionKnown(position, commits) ? [positionLine(position, commits, japanese)] : [])];
    const text = `${withPosition(record.text, position)}\n## ${japanese ? "引継ぎ" : "Claimed"} ${now}\n\n${lines.join("\n")}\n`;
    if (sha256(await readFile(record.path, "utf8")) !== sha256(record.text)) throw new Error("Session revision changed during claim.");
    await atomicWrite(record.path, text);
    let claim = { bound: false, previousOwner: null, previousWorkSession: null };
    if (conversation) claim = { bound: true, conversation, ...(await bindConversation(root, { ...conversation, workSession: record.id, via: "claim", now: options.now })) };
    return { id: record.id, path: record.path, title: record.title, branch: position.branch, head: position.head, claim };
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
    const position = gitPosition(root);
    text = withPosition(text, position);
    const japanese = japaneseSession(record.text);
    // 現在地の行は checkpoint と同じく要約の後に置く（git を読めず帰属したコミットも無い時は書かない）。
    const commits = positionCommits(root, record.id, record.last_checkpoint, conversationFromEnv(), record.head, position.head);
    const line = positionKnown(position, commits) ? `${positionLine(position, commits, japanese)}\n` : "";
    text += japanese
      ? `\n## 終了 ${timestamp()}\n\n- 結果: ${{ completed: "完了", blocked: "中断", superseded: "別の作業へ引継ぎ" }[outcome]}（${outcome}）\n- 要約: ${cleanInline(options.summary)}\n${line}- 独立した確認: ${cleanInline(options.verifier_evidence, "なし（完了ではない）")}\n`
      : `\n## Closed ${timestamp()}\n\n- Outcome: ${outcome}\n- Summary: ${cleanInline(options.summary)}\n${line}- Independent evidence: ${cleanInline(options.verifier_evidence, "not applicable; not completed")}\n`;
    await atomicWrite(record.path, text);
    console.log(repoRelative(root, record.path));
    const claim = await bindFromEnv(root, record.id, "close");
    return { id: record.id, path: record.path, branch: position.branch, head: position.head, claim };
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
