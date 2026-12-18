// 会話の持ち主の台帳。案件の作業記録（work/sessions/）を、どの会話が持っているか、
// その会話が作ったコミットと、編集してまだ未コミットのファイルを、道具（CLI と hook）が書く。AI の申告では書かない。
// 置き場は <root>/.harness/runtime/claims/ledger.json（Git の追跡外。その PC・その作業ツリーだけの物）。
// 書き込みはロックの中で一時ファイルからの rename で行う。読めない・壊れたファイルは「台帳が無い」として扱い、読みでは例外を投げない。
// 読み（readClaims・ownerOf・dirtyByOthers・sessionCommits・conversationState）は同期で、git を起動しない（依頼ごとの抜き書きからも呼べる）。
// 書き（touchConversation・bindConversation・recordResponseEnd・noteCheckpointRequest）は非同期で、ロックが取れない時は例外を投げる
// （呼び出し側が try/catch で今の振る舞いに戻る）。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite, withWaitingLock } from './shared.mjs';

// 応答中のまま、この時間より長く見えない会話は「止まっている」とみなす。
export const STALE_MS = 30 * 60 * 1000;
// 台帳の大きさの上限。
export const CLAIM_LIMITS = Object.freeze({ conversations: 200, commitsPerSession: 50, historyPerSession: 20, unattributedCommits: 50, dirtyFiles: 200, idLength: 512 });
const LOCK_WAIT_MS = 2000;
const STATES = new Set(['responding', 'idle']);

const ledgerFile = root => join(root, '.harness', 'runtime', 'claims', 'ledger.json');
const emptyLedger = () => ({ schemaVersion: 1, conversations: {}, sessions: {}, unattributedCommits: [] });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, limit = 500) => typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, limit) : '';

function isoOf(now) {
  const value = now === undefined || now === null ? new Date() : now instanceof Date ? now : new Date(now);
  return Number.isFinite(value.getTime()) ? value.toISOString() : new Date().toISOString();
}
const msOf = now => Date.parse(isoOf(now));

// 会話を表す安定したキー。provider ごとに区別する。id が空なら null。
export function conversationKey(provider, id) {
  const raw = typeof id === 'string' ? id.trim() : '';
  if (!raw || raw.length > CLAIM_LIMITS.idLength) return null;
  return createHash('sha256').update(`${text(provider, 40) || 'unknown'}\0${raw}`).digest('hex').slice(0, 32);
}

// CLI から見た今の会話。試験用の HARNESS_CONVERSATION_ID（provider は HARNESS_CONVERSATION_PROVIDER か claude）を優先し、
// 無ければ Claude Code が Bash の環境に置く CLAUDE_CODE_SESSION_ID。どちらも無ければ null。
// 無人の子（HARNESS_DRIVE_ID か HARNESS_LOOP_ID がある）では null。drive・loop を会話の Bash から起動すると、起動した会話の
// CLAUDE_CODE_SESSION_ID を受け継ぎ、子の記録の操作がその会話を drive の作業記録に結んでしまうため。
export function conversationFromEnv(env = process.env) {
  if (text(env?.HARNESS_DRIVE_ID, 200) || text(env?.HARNESS_LOOP_ID, 200)) return null;
  const harness = text(env?.HARNESS_CONVERSATION_ID, CLAIM_LIMITS.idLength);
  if (harness) return { provider: text(env?.HARNESS_CONVERSATION_PROVIDER, 40) || 'claude', id: harness };
  const claude = text(env?.CLAUDE_CODE_SESSION_ID, CLAIM_LIMITS.idLength);
  return claude ? { provider: 'claude', id: claude } : null;
}

// hook の入力から見た今の会話（edit-records の読み方と同じ: Claude Code は session_id、Copilot は sessionId）。無ければ null。
export function conversationFromHookInput(input) {
  const claude = text(input?.session_id, CLAIM_LIMITS.idLength);
  if (claude) return { provider: 'claude', id: claude };
  const copilot = text(input?.sessionId, CLAIM_LIMITS.idLength);
  return copilot ? { provider: 'copilot', id: copilot } : null;
}

function normalizeCommit(entry) {
  if (!isObject(entry) || typeof entry.sha !== 'string' || !/^[0-9a-f]{7,64}$/.test(entry.sha)) return null;
  return { sha: entry.sha, subject: text(entry.subject, 200), conversation: typeof entry.conversation === 'string' ? entry.conversation : null, at: typeof entry.at === 'string' ? entry.at : null };
}

// 形の崩れた項目は落とす（台帳全体を捨てない）。
function normalizeLedger(value) {
  const ledger = emptyLedger();
  if (!isObject(value)) return ledger;
  for (const [key, conversation] of Object.entries(isObject(value.conversations) ? value.conversations : {})) {
    if (!isObject(conversation) || typeof conversation.id !== 'string') continue;
    ledger.conversations[key] = {
      key,
      provider: text(conversation.provider, 40) || 'unknown',
      id: conversation.id,
      state: STATES.has(conversation.state) ? conversation.state : 'idle',
      lastSeen: typeof conversation.lastSeen === 'string' ? conversation.lastSeen : null,
      workSession: typeof conversation.workSession === 'string' && conversation.workSession ? conversation.workSession : null,
      dirtyFiles: Array.isArray(conversation.dirtyFiles) ? conversation.dirtyFiles.filter(path => typeof path === 'string' && path).slice(0, CLAIM_LIMITS.dirtyFiles) : [],
      ...(typeof conversation.checkpointRequestedHead === 'string' ? { checkpointRequestedHead: conversation.checkpointRequestedHead } : {}),
    };
  }
  for (const [id, session] of Object.entries(isObject(value.sessions) ? value.sessions : {})) {
    if (!isObject(session)) continue;
    ledger.sessions[id] = {
      owner: typeof session.owner === 'string' && ledger.conversations[session.owner] ? session.owner : null,
      history: Array.isArray(session.history) ? session.history.filter(isObject).slice(-CLAIM_LIMITS.historyPerSession) : [],
      commits: Array.isArray(session.commits) ? session.commits.map(normalizeCommit).filter(Boolean).slice(-CLAIM_LIMITS.commitsPerSession) : [],
      // 結び付けの外れた会話から移した未コミットの一覧（持ち主の会話を持たない。決めること 2: 帰属は前の作業記録に残る）。
      dirtyFiles: Array.isArray(session.dirtyFiles) ? session.dirtyFiles.filter(path => typeof path === 'string' && path).slice(0, CLAIM_LIMITS.dirtyFiles) : [],
      // 最後に記録を書いた会話と時刻（記録の CLI が成功の後に結んだ時・hook が記録の書き込みを確かめて結んだ時。lastRecordOf）。
      ...(isObject(session.lastRecord) && typeof session.lastRecord.by === 'string' && typeof session.lastRecord.at === 'string' ? { lastRecord: { by: session.lastRecord.by, at: session.lastRecord.at } } : {}),
    };
  }
  ledger.unattributedCommits = Array.isArray(value.unattributedCommits) ? value.unattributedCommits.map(normalizeCommit).filter(Boolean).slice(-CLAIM_LIMITS.unattributedCommits) : [];
  return ledger;
}

// 台帳を読む。無い・読めない・壊れている時は空の台帳。
export function readClaims(root) {
  try { return normalizeLedger(JSON.parse(readFileSync(ledgerFile(root), 'utf8'))); }
  catch { return emptyLedger(); }
}

// 会話の状態。responding のまま STALE_MS を過ぎたら stale。
export function conversationState(conversation, now) {
  if (!conversation) return null;
  if (conversation.state !== 'responding') return 'idle';
  const seen = Date.parse(conversation.lastSeen ?? '');
  return Number.isFinite(seen) && msOf(now) - seen > STALE_MS ? 'stale' : 'responding';
}

const ownerView = (conversation, now) => conversation ? { key: conversation.key, provider: conversation.provider, id: conversation.id, state: conversationState(conversation, now), lastSeen: conversation.lastSeen } : null;

export function ownerOf(root, workSession, now) {
  const ledger = readClaims(root);
  const owner = ledger.sessions[workSession]?.owner;
  return ownerView(owner ? ledger.conversations[owner] : null, now);
}

// 会話（provider と id）の結び付けを持つ台帳の項目。その provider のキーの項目が作業記録を持てばそれ、持たなければ
// 同じ会話の id の別の provider の項目で作業記録を持つ物（最後に見えた時刻の新しい方）、どちらも無ければその provider のキーの項目か null。
// Copilot は .claude/settings.json の側（Claude の形の入力。provider claude）と .github/hooks/harness.json の側（Copilot の形の入力。
// provider copilot）の 2 か所の hook を同じ会話の id で走らせ、結び付けはどちらのキーにもありうるため。
export function boundConversation(ledger, provider, id) {
  const key = conversationKey(provider, id);
  if (!key || !isObject(ledger?.conversations)) return null;
  const own = ledger.conversations[key] ?? null;
  const holds = conversation => Boolean(conversation?.workSession && ledger.sessions?.[conversation.workSession]?.owner === conversation.key);
  if (holds(own)) return own;
  const raw = String(id).trim();
  const sibling = Object.values(ledger.conversations).filter(conversation => conversation.key !== key && conversation.id === raw && holds(conversation))
    .sort((a, b) => String(b.lastSeen ?? '').localeCompare(String(a.lastSeen ?? '')))[0];
  return sibling ?? own;
}

// 別の会話の未コミットの一覧に relPath がある時、その会話の一覧。同じ会話は数えない。
// 会話の id が同じなら provider が違っても同じ会話とみなす（Copilot は .claude/settings.json の側（Claude の形の入力）と
// .github/hooks/harness.json の側（Copilot の形の入力）の 2 か所の hook を、同じ会話の id で走らせるため）。
// 作業記録の側に移した未コミット（結び付けの外れた会話の物。持ち主の会話を持たない）は数えない（止めない）。
// 要件の止める条件は「別の会話の未コミットの編集」で、移した物は、その会話が別の作業記録へ移った・別の会話に引き継がれた後の物のため。
// 引き継いだ会話（session claim の後）や、別の作業記録へ移った元の会話自身の編集を止めない（重なりの理由の文が勧める手 claim が効く）。
export function dirtyByOthers(root, conversation = {}, relPath, now) {
  return dirtyIndexOfOthers(readClaims(root), conversation, now)(relPath);
}

// dirtyByOthers の引き方を、台帳を 1 回だけ読んで多くのパスに使う形（書き込み先の多い編集の重なりの確認）。
// 戻り値は relPath を受けて、その相対パスを未コミットの一覧に持つ別の会話の一覧を返す関数。パスは 1 度だけ集合に入れて引く。
const foldClaimPath = process.platform === 'win32' ? value => value.toLowerCase() : value => value;
export function dirtyIndexOfOthers(ledger, { provider, id } = {}, now) {
  const self = conversationKey(provider, id);
  const selfId = typeof id === 'string' ? id.trim() : '';
  const index = new Map();
  for (const conversation of Object.values(ledger?.conversations ?? {})) {
    if (conversation.key === self || (selfId && conversation.id === selfId)) continue;
    const view = { key: conversation.key, provider: conversation.provider, state: conversationState(conversation, now), lastSeen: conversation.lastSeen, workSession: conversation.workSession };
    for (const path of new Set((conversation.dirtyFiles ?? []).map(path => foldClaimPath(String(path).replaceAll('\\', '/'))))) {
      if (!index.has(path)) index.set(path, []);
      index.get(path).push(view);
    }
  }
  return relPath => {
    const wanted = String(relPath ?? '').replaceAll('\\', '/');
    return wanted ? [...(index.get(foldClaimPath(wanted)) ?? [])] : [];
  };
}

// 最後に見えた時刻などの表し方（開始時の文・重なりの理由・引継ぎの行で同じ形）。UTC の分までを「2026-12-10 01:23 UTC」の形で返す。
// 読めない時は fallback。
export function seenLabel(iso, fallback = '不明') {
  const date = new Date(typeof iso === 'string' ? iso : '');
  if (!iso || !Number.isFinite(date.getTime())) return fallback;
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function sessionCommits(root, workSession) {
  return [...(readClaims(root).sessions[workSession]?.commits ?? [])];
}

async function updateLedger(root, change) {
  const file = ledgerFile(root);
  return withWaitingLock(file, async () => {
    const ledger = readClaims(root);
    const result = await change(ledger);
    trim(ledger);
    await atomicWrite(file, `${JSON.stringify(ledger, null, 2)}\n`);
    return result;
  }, { waitMs: LOCK_WAIT_MS, label: '会話の持ち主の台帳' });
}

// 会話の数の上限を超えたら、最後に見えた時刻の古い物から落とす（持っていた作業記録は「持ち主なし」にする。コミットの帰属は残る）。
function trim(ledger) {
  const conversations = Object.values(ledger.conversations);
  if (conversations.length > CLAIM_LIMITS.conversations) {
    conversations.sort((a, b) => String(a.lastSeen ?? '').localeCompare(String(b.lastSeen ?? '')));
    for (const conversation of conversations.slice(0, conversations.length - CLAIM_LIMITS.conversations)) {
      if (conversation.workSession) moveDirtyToSession(ledger, conversation, conversation.workSession);
      delete ledger.conversations[conversation.key];
      for (const session of Object.values(ledger.sessions)) if (session.owner === conversation.key) session.owner = null;
    }
  }
  for (const session of Object.values(ledger.sessions)) {
    session.history = session.history.slice(-CLAIM_LIMITS.historyPerSession);
    session.commits = session.commits.slice(-CLAIM_LIMITS.commitsPerSession);
    session.dirtyFiles = (session.dirtyFiles ?? []).slice(0, CLAIM_LIMITS.dirtyFiles);
  }
  ledger.unattributedCommits = ledger.unattributedCommits.slice(-CLAIM_LIMITS.unattributedCommits);
}

function conversationEntry(ledger, provider, id) {
  const key = conversationKey(provider, id);
  if (!key) throw new Error('会話の ID がありません。');
  ledger.conversations[key] ??= { key, provider: text(provider, 40) || 'unknown', id: text(id, CLAIM_LIMITS.idLength), state: 'idle', lastSeen: null, workSession: null, dirtyFiles: [] };
  return ledger.conversations[key];
}
const sessionEntry = (ledger, workSession) => (ledger.sessions[workSession] ??= { owner: null, history: [], commits: [], dirtyFiles: [] });

// 会話の未コミットの一覧を作業記録の側へ移す（結び付けが外れる時。帰属はその作業記録に残る）。会話の一覧は空にする。
function moveDirtyToSession(ledger, conversation, workSession) {
  if (!conversation?.dirtyFiles?.length || !workSession) return;
  const session = sessionEntry(ledger, workSession);
  session.dirtyFiles = [...new Set([...(session.dirtyFiles ?? []), ...conversation.dirtyFiles])].slice(0, CLAIM_LIMITS.dirtyFiles);
  conversation.dirtyFiles = [];
}

// 会話の状態と最後に見えた時刻を更新する。state: "responding" | "idle"。
// 状態が同じで、最後に見えた時刻が TOUCH_REFRESH_MS より新しい時は書かない（hook の道具の前ごとにロックと書き込みをしない。
// 「止まっている」の判定（STALE_MS）と表示（分まで）には十分な細かさ）。
const TOUCH_REFRESH_MS = 60 * 1000;
export async function touchConversation(root, { provider, id, state = 'responding', now } = {}) {
  if (!STATES.has(state)) throw new Error(`会話の状態が不明です: ${state}`);
  const key = conversationKey(provider, id);
  const current = key ? readClaims(root).conversations[key] : null;
  const age = msOf(now) - Date.parse(current?.lastSeen ?? '');
  if (current && current.state === state && age >= 0 && age < TOUCH_REFRESH_MS) return ownerView(current, now);
  return updateLedger(root, ledger => {
    const conversation = conversationEntry(ledger, provider, id);
    conversation.state = state;
    conversation.lastSeen = isoOf(now);
    return ownerView(conversation, now);
  });
}

// 会話を作業記録に結ぶ。1 会話 1 作業記録で、前の結び付けを外す（前の作業記録は持ち主なし。帰属は残る）。
// 別の会話が持っていた作業記録は止めずに移し、作業記録の履歴に { at, from, to, via } を足す。
// 結び付けが外れる会話の未コミットの一覧は、外れる作業記録の側（sessions[X].dirtyFiles）へ移す（決めること 2: 未コミットの編集の帰属は
// 前の作業記録に残る。移さないと、結び直した先の作業記録の物として数えてしまう）。
export async function bindConversation(root, { provider, id, workSession, via = 'claim', now } = {}) {
  if (typeof workSession !== 'string' || !workSession) throw new Error('結ぶ作業記録の ID がありません。');
  return updateLedger(root, ledger => {
    const at = isoOf(now);
    const conversation = conversationEntry(ledger, provider, id);
    const previousWorkSession = conversation.workSession && conversation.workSession !== workSession ? conversation.workSession : null;
    if (previousWorkSession) {
      if (ledger.sessions[previousWorkSession]?.owner === conversation.key) ledger.sessions[previousWorkSession].owner = null;
      moveDirtyToSession(ledger, conversation, previousWorkSession);
    }
    const target = sessionEntry(ledger, workSession);
    const formerKey = target.owner && target.owner !== conversation.key ? target.owner : null;
    const former = formerKey ? ledger.conversations[formerKey] : null;
    const previousOwner = ownerView(former, now);
    if (former) {
      target.history.push({ at, from: formerKey, to: conversation.key, via: text(via, 40) || 'claim' });
      if (former.workSession === workSession) {
        moveDirtyToSession(ledger, former, workSession);
        former.workSession = null;
      }
    }
    target.owner = conversation.key;
    if (RECORDING_VIA.has(text(via, 40) || 'claim')) target.lastRecord = { by: conversation.key, at };
    conversation.workSession = workSession;
    conversation.state = 'responding';
    conversation.lastSeen = at;
    return { previousOwner, previousWorkSession };
  });
}

// 記録の書き込みを確かめて結んだ時の via（依頼の文の ID で結んだ prompt は記録を書いていないので除く）。
const RECORDING_VIA = new Set(['start', 'checkpoint', 'close', 'claim', 'hook']);

// 既に持っている作業記録に、記録を書いたことだけを残す（hook が記録の書き込みを確かめたが、結び付けは変わらない時）。
export async function markRecorded(root, { provider, id, workSession, now } = {}) {
  if (typeof workSession !== 'string' || !workSession) throw new Error('作業記録の ID がありません。');
  return updateLedger(root, ledger => {
    const conversation = conversationEntry(ledger, provider, id);
    const holder = boundConversation(ledger, provider, id) ?? conversation;
    sessionEntry(ledger, workSession).lastRecord = { by: holder.key, at: isoOf(now) };
  });
}

// 作業記録に最後に記録を書いた会話（{ id, provider, key, at }）。分からなければ null。
export function lastRecordOf(ledger, workSession) {
  const last = ledger?.sessions?.[workSession]?.lastRecord;
  const conversation = last ? ledger.conversations?.[last.by] : null;
  return conversation ? { key: conversation.key, provider: conversation.provider, id: conversation.id, at: last.at } : null;
}

// 応答の終わり。状態を idle にし、コミットをこの会話が持つ作業記録に（持たなければ持ち主の分からないコミットに）足し、
// 未コミットの一覧を dirtyFiles で置き換える（コミットされた物・元に戻った物は呼び出し側が除いて渡す。undefined なら変えない）。
// 結び付けは boundConversation で引く（この provider のキーに無ければ、同じ会話の id の別の provider の項目。Copilot の 2 か所の hook）。
// stillDirty（相対パスを受けて今も未コミットなら真を返す関数。git を読めた時だけ渡す）があれば、作業記録の側に移した未コミットの一覧から
// 今は未コミットでない物（コミットされた・元に戻った）を除く。
export async function recordResponseEnd(root, { provider, id, commits = [], dirtyFiles, stillDirty, now } = {}) {
  return updateLedger(root, ledger => {
    const at = isoOf(now);
    const own = conversationEntry(ledger, provider, id);
    own.state = 'idle';
    own.lastSeen = at;
    const conversation = boundConversation(ledger, provider, id) ?? own;
    conversation.state = 'idle';
    conversation.lastSeen = at;
    if (typeof stillDirty === 'function') {
      for (const session of Object.values(ledger.sessions)) {
        if (session.dirtyFiles?.length) session.dirtyFiles = session.dirtyFiles.filter(path => { try { return Boolean(stillDirty(path)); } catch { return true; } });
      }
    }
    const known = new Set([...Object.values(ledger.sessions).flatMap(session => session.commits.map(commit => commit.sha)), ...ledger.unattributedCommits.map(commit => commit.sha)]);
    const target = conversation.workSession ? sessionEntry(ledger, conversation.workSession).commits : ledger.unattributedCommits;
    let added = 0;
    for (const commit of Array.isArray(commits) ? commits : []) {
      const entry = normalizeCommit({ ...commit, conversation: conversation.key, at });
      if (!entry || known.has(entry.sha)) continue;
      known.add(entry.sha);
      target.push(entry);
      added += 1;
    }
    if (Array.isArray(dirtyFiles)) conversation.dirtyFiles = [...new Set(dirtyFiles.filter(path => typeof path === 'string' && path).map(path => path.replaceAll('\\', '/')))].slice(0, CLAIM_LIMITS.dirtyFiles);
    return { workSession: conversation.workSession, added };
  });
}

// 応答の中のコミットの後の checkpoint を求めた HEAD を残す（同じ HEAD では繰り返さない）。
// 結び付けを持つ項目（boundConversation）に書く（応答の終わりの帰属と同じ項目を見る）。
export async function noteCheckpointRequest(root, { provider, id, head } = {}) {
  return updateLedger(root, ledger => {
    const own = conversationEntry(ledger, provider, id);
    (boundConversation(ledger, provider, id) ?? own).checkpointRequestedHead = String(head ?? '');
  });
}
