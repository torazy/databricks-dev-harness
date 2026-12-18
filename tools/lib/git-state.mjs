// 配備の準備で「出す版が履歴に残っているか」を示すための Git の状態の読み取り。
// 読むだけで止めない。git が無い・Git 管理外・コミットが無い・リモートが無い、は例外にせず状態として返す。
// 判断（コミットしてから出す／未コミットを含める範囲／見送る）は利用者がする。hook からは読み込まない。
import { commandResult } from './shared.mjs';

const TIMEOUT_MS = 10_000;
const WORK_PREFIX = 'work/';

const emptyCounts = () => ({ changes: { total: 0, staged: 0, unstaged: 0, renamed: 0, unmerged: 0, work: 0 }, untracked: { total: 0, work: 0 } });

function baseState(git, extra = {}) {
  return { git, repository: null, hasCommits: null, head: null, headShort: null, branch: null, detached: false, ...emptyCounts(), uncommitted: { total: 0, work: 0 }, remotes: null, upstream: null, error: null, ...extra };
}

// 英語の固定文言で失敗の種類を見分けるため、git の表示の言語を固定する（ファイル名は -z でそのまま受け取る）。
function gitEnvironment() {
  return { ...process.env, LANGUAGE: 'C', LC_ALL: 'C' };
}

function failureKind(result) {
  const reason = String(result?.error ?? '');
  if (/ENOENT/.test(reason)) return 'missing';
  return null;
}

function firstLine(text) {
  return String(text ?? '').trim().split(/\r?\n/)[0] ?? '';
}

// git status --porcelain=v2 --branch -z の出力を読む。rename（2）は元の名前が次の区切りに続く。
export function parsePorcelainV2(stdout) {
  const tokens = String(stdout ?? '').split('\0');
  const state = { head: null, branch: null, detached: false, hasCommits: true, upstream: null, ...emptyCounts() };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token.startsWith('# ')) {
      const [, key, ...values] = token.split(' ');
      const value = values.join(' ');
      if (key === 'branch.oid') { if (value === '(initial)') state.hasCommits = false; else state.head = value; }
      else if (key === 'branch.head') { if (value === '(detached)') state.detached = true; else state.branch = value; }
      else if (key === 'branch.upstream') state.upstream = { name: value, ahead: null, behind: null };
      else if (key === 'branch.ab' && state.upstream) {
        const match = /^\+(\d+) -(\d+)$/.exec(value);
        if (match) { state.upstream.ahead = Number(match[1]); state.upstream.behind = Number(match[2]); }
      }
      continue;
    }
    const type = token[0];
    if (type === '1' || type === '2' || type === 'u') {
      const fields = token.split(' ');
      const pathFields = { 1: 8, 2: 9, u: 10 }[type];
      const path = fields.slice(pathFields).join(' ');
      const [x, y] = fields[1] ?? '..';
      state.changes.total += 1;
      if (path.startsWith(WORK_PREFIX)) state.changes.work += 1;
      if (type === 'u') state.changes.unmerged += 1;
      else {
        if (x !== '.') state.changes.staged += 1;
        if (y !== '.') state.changes.unstaged += 1;
      }
      if (type === '2') { state.changes.renamed += 1; index += 1; }
    } else if (type === '?') {
      state.untracked.total += 1;
      if (token.slice(2).startsWith(WORK_PREFIX)) state.untracked.work += 1;
    }
  }
  return state;
}

export function readGitState(root, { runner = commandResult, timeout = TIMEOUT_MS } = {}) {
  const run = (args) => {
    try { return runner('git', ['--no-optional-locks', ...args], { cwd: root, timeout, env: gitEnvironment() }); }
    catch (error) { return { ok: false, status: null, stdout: '', stderr: '', error: error?.message ?? String(error) }; }
  };
  const status = run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']);
  if (!status.ok) {
    if (failureKind(status) === 'missing') return baseState('missing');
    if (status.error) return baseState('error', { error: firstLine(status.error) });
    if (/not a git repository/i.test(status.stderr)) return baseState('available', { repository: false });
    return baseState('error', { error: firstLine(status.stderr) || `git status が終了コード ${status.status} で終わりました` });
  }
  const parsed = parsePorcelainV2(status.stdout);
  const remote = run(['remote']);
  const remotes = remote.ok ? remote.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : null;
  return {
    ...baseState('available'),
    repository: true,
    hasCommits: parsed.hasCommits,
    head: parsed.head,
    headShort: parsed.head ? parsed.head.slice(0, 7) : null,
    branch: parsed.branch,
    detached: parsed.detached,
    changes: parsed.changes,
    untracked: parsed.untracked,
    uncommitted: { total: parsed.changes.total + parsed.untracked.total, work: parsed.changes.work + parsed.untracked.work },
    remotes,
    upstream: parsed.upstream,
    error: remote.ok ? null : `リモートの一覧を読めませんでした: ${firstLine(remote.stderr || remote.error)}`,
  };
}

// ---- commit 済みの証拠の変更 ----
// テストの出力などで commit 済みの証拠（work/evidence/）が書き換わっていないかを読むだけで示す。
// 証拠は receipt・承認・UI 契約・task が {path, sha256} で束縛するので、上書きすると束縛も無効になる。
const EVIDENCE_PATHSPEC = 'work/evidence';
const EVIDENCE_SHOWN = 6;

// HEAD に commit 済みの work/evidence/ の下のファイルの変更・削除・型の変更を、root からの相対パスで返す。
// 作業ツリー（diff HEAD）と索引（diff --cached HEAD）の両方を HEAD と比べる。索引に足しただけの新規・未追跡・work/evidence/ の外は返さない。
// 返り値は { changes: [...], reason: null }。git が無い・Git 管理外・HEAD が無い・失敗した時は例外にせず
// { changes: [], reason: 'git-missing' | 'not-repository' | 'no-head' | 'error', detail?: '...' } を返す。
export function readTrackedEvidenceChanges(root, { runner = commandResult, timeout = TIMEOUT_MS } = {}) {
  const run = (args) => {
    try { return runner('git', ['--no-optional-locks', ...args], { cwd: root, timeout, env: gitEnvironment() }); }
    catch (error) { return { ok: false, status: null, stdout: '', stderr: '', error: error?.message ?? String(error) }; }
  };
  const empty = (reason, detail) => ({ changes: [], reason, ...(detail === undefined ? {} : { detail }) });
  const head = run(['rev-parse', '--verify', '-q', 'HEAD']);
  if (!head.ok) {
    if (failureKind(head) === 'missing') return empty('git-missing');
    if (head.error) return empty('error', firstLine(head.error));
    if (/not a git repository/i.test(head.stderr)) return empty('not-repository');
    if (head.status === 1 && !String(head.stderr ?? '').trim()) return empty('no-head');
    return empty('error', firstLine(head.stderr) || `git rev-parse が終了コード ${head.status} で終わりました`);
  }
  const changes = new Set();
  for (const cached of [[], ['--cached']]) {
    const diff = run(['diff', ...cached, '--name-only', '-z', '--no-renames', '--diff-filter=DMT', '--relative', 'HEAD', '--', EVIDENCE_PATHSPEC]);
    if (!diff.ok) return empty('error', firstLine(diff.stderr || diff.error) || `git diff が終了コード ${diff.status} で終わりました`);
    for (const path of String(diff.stdout ?? '').split('\0')) if (path) changes.add(path);
  }
  return { changes: [...changes].sort(), reason: null };
}

// check が stdout に出す警告。0 件・読めなかった時は null（何も出さない）。
// 更新後の検査は stderr の "- " 行を指摘として拾うので、どの行も "- " で始めない。
export function renderTrackedEvidenceChanges(result) {
  const changes = Array.isArray(result?.changes) ? result.changes : [];
  if (!changes.length) return null;
  const lines = [`警告: commit 済みの証拠（work/evidence/）が ${changes.length} 件、HEAD から変わっています（変更・削除・型の変更）。証拠は receipt・承認・UI 契約・task が {path, sha256} で束縛しているので、上書きすると束縛も無効になります。`];
  for (const path of changes.slice(0, EVIDENCE_SHOWN)) lines.push(`  ${path}`);
  if (changes.length > EVIDENCE_SHOWN) lines.push(`  ほか ${changes.length - EVIDENCE_SHOWN} 件`);
  lines.push('直し方: テストの出力は test-results/ に出してください（証拠として残す時だけ、HARNESS_EVIDENCE_DIR で work/evidence/ の下の新しいフォルダーを指定します）。証拠の訂正は新しいファイルで残してください。変わったファイルを元に戻すかどうかは利用者が決めます（この警告は check の合否を変えません）。');
  return lines.join('\n');
}

// ---- commit されていないファイル（置き場ごと） ----
// 置き場（pathspecs。root からの相対パス）の下のファイルのうち、未追跡の物（無視の物は入れない。追跡されることが無いので手掛かりにならない）と、
// HEAD から変わった物（変更・追加・型の変更。索引に足しただけの物を含む）を、root からの相対パスで返す。読むだけ。
// 返り値は { paths: [...], reason: null }。git が無い・Git 管理外・HEAD が無い・失敗した時は例外にせず
// { paths: [], reason: 'git-missing' | 'not-repository' | 'no-head' | 'error' } を返す（数えられない）。
export function readUncommittedPaths(root, pathspecs, { runner = commandResult, timeout = 5_000 } = {}) {
  const run = (args) => {
    try { return runner('git', ['--no-optional-locks', ...args], { cwd: root, timeout, env: gitEnvironment() }); }
    catch (error) { return { ok: false, status: null, stdout: '', stderr: '', error: error?.message ?? String(error) }; }
  };
  const empty = (reason) => ({ paths: [], reason });
  const head = run(['rev-parse', '--verify', '-q', 'HEAD']);
  if (!head.ok) {
    if (failureKind(head) === 'missing') return empty('git-missing');
    if (head.error) return empty('error');
    if (/not a git repository/i.test(head.stderr)) return empty('not-repository');
    return empty(head.status === 1 && !String(head.stderr ?? '').trim() ? 'no-head' : 'error');
  }
  const paths = new Set();
  for (const args of [['ls-files', '-z', '--others', '--exclude-standard'], ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMT', '--relative', 'HEAD']]) {
    const listed = run([...args, '--', ...pathspecs]);
    if (!listed.ok) return empty('error');
    for (const path of String(listed.stdout ?? '').split('\0')) if (path) paths.add(path);
  }
  return { paths: [...paths].sort(), reason: null };
}

// ---- 追跡済みのファイル（置き場ごと） ----
// 置き場（pathspecs。root からの相対パス）の下のファイルのうち、Git が追跡している物（索引にある物）を、root からの相対パスで返す。読むだけ。
// 未追跡の物と無視の対象は入らない（無視の対象は、未追跡の一覧にも追跡済みの一覧にも出ない）。
// 返り値は { paths: [...], reason: null }。読めなかった時は例外にせず { paths: [], reason: 'error' }（HEAD の有無は readUncommittedPaths が先に確かめる）。
export function readTrackedPaths(root, pathspecs, { runner = commandResult, timeout = 5_000 } = {}) {
  let listed;
  try { listed = runner('git', ['--no-optional-locks', 'ls-files', '-z', '--', ...pathspecs], { cwd: root, timeout, env: gitEnvironment() }); }
  catch { return { paths: [], reason: 'error' }; }
  if (!listed?.ok) return { paths: [], reason: 'error' };
  return { paths: String(listed.stdout ?? '').split('\0').filter(Boolean).sort(), reason: null };
}

const TITLE ='Git の状態（読み取りだけ。配備は止めません）';
// 判断を求めるのは本番など人が行う反映の時だけ。dev への配備は hook が work/ に記録を書き続けて未コミットがほぼ常にあるので、
// 毎回聞き直さず、件数と HEAD を記録に残すだけにする。
const ASK = '本番など人が行う反映では、どの版を出すか（コミットしてから HEAD を出す／未コミットを含めるなら範囲を明示する／見送る）を利用者に決めてもらってください。';
const DECISION = `${ASK}dev への配備では件数と HEAD を記録するだけでよい（止めない・聞き直さない）。`;
const UNKNOWN = `出す版が履歴に残っているか分かりません。${ASK}dev への配備では確かめられなかったことを記録するだけでよい（止めない・聞き直さない）。`;

// 利用者に示す日本語の要約。読み取りだけで、配備を止めない。
export function renderGitState(state) {
  const title = TITLE;
  if (state.git === 'missing') return `${title}\ngit が見つかりません。未コミットの件数と出す版（HEAD）を確かめられません。${UNKNOWN}`;
  if (state.git === 'error') return `${title}\nGit の状態を確かめられませんでした（${state.error ?? '理由不明'}）。${UNKNOWN}`;
  if (state.repository === false) return `${title}\nGit の管理外です（履歴がありません）。出す版を履歴で示せず、履歴の写し（バックアップ）もありません。${ASK}dev への配備では管理外であることを記録するだけでよい（止めない・聞き直さない）。`;
  const lines = [title];
  const { changes, untracked, uncommitted } = state;
  if (!uncommitted.total) lines.push('未コミット: なし');
  else {
    // 合計を先に出し、work/ の件数は合計の内訳。stage 済みと競合は変更の内訳で、rename は変更の件数に含まれる（足さない）。
    const subsets = [['stage 済み', changes.staged], ['競合', changes.unmerged]].filter(([, count]) => count).map(([label, count]) => `${label} ${count} 件`);
    const notes = [];
    if (subsets.length) notes.push(`うち ${subsets.join('・')}`);
    if (changes.renamed) notes.push(`rename ${changes.renamed} 件はこの ${changes.total} 件に含む`);
    const changed = `変更 ${changes.total} 件${notes.length ? `（${notes.join('。')}）` : ''}`;
    lines.push(`未コミット: 計 ${uncommitted.total} 件（うち work/ の記録 ${uncommitted.work} 件）。内訳は${changed}・未追跡 ${untracked.total} 件`);
  }
  const place = state.detached ? 'detached HEAD・ブランチなし' : (state.branch ?? 'ブランチ不明');
  lines.push(state.hasCommits ? `HEAD ${state.headShort}（${place}）` : `HEAD: コミットがありません（${place}）。出す版が履歴にありません`);
  if (state.remotes === null) lines.push(`リモート: 確かめられませんでした（${state.error ?? '理由不明'}）`);
  else lines.push(state.remotes.length ? `リモート: ${state.remotes.join('、')}` : 'リモート: 未設定（履歴の写し（バックアップ）がありません）');
  const upstream = state.upstream;
  let unpushed = false;
  if (!upstream) lines.push('upstream: 未設定（このブランチの push 先がありません）');
  else if (upstream.ahead === null) { lines.push(`upstream ${upstream.name} が見つかりません（未 push の件数を確かめられません）`); unpushed = true; }
  else if (upstream.ahead > 0) { lines.push(`upstream ${upstream.name} より ${upstream.ahead} 件先行（未 push）${upstream.behind ? `・${upstream.behind} 件遅れ` : ''}`); unpushed = true; }
  else lines.push(`upstream ${upstream.name} と同じか遅れ（未 push なし${upstream.behind ? `・${upstream.behind} 件遅れ` : ''}）`);
  const concerns = [];
  if (uncommitted.total) concerns.push('未コミット');
  if (!state.hasCommits) concerns.push('コミットなし');
  if (unpushed) concerns.push('未 push');
  else if (!upstream && state.remotes?.length && state.hasCommits) concerns.push('push 先の未設定（push 済みか不明）');
  if (state.remotes && !state.remotes.length) concerns.push('リモート未設定');
  // git が無い・状態を読めない時と同じく、リモートを確かめられない時も判断の行を出す（履歴の写しと push 済みかが分からない）。
  if (state.remotes === null) concerns.push('リモートを確かめられないこと（履歴の写しと push 済みかが不明）');
  if (concerns.length) lines.push(`出す版の判断: ${concerns.join('・')}があります。${DECISION}`);
  return lines.join('\n');
}

// platform check の実行時に出す要約。読み取り・整形のどこで失敗しても例外を外へ出さない（platform check の合否・終了コード・出力を変えない）。
export function summarizeGitState(root, { read = readGitState, render = renderGitState } = {}) {
  try { return render(read(root)); }
  catch (error) { return `${TITLE}\nGit の状態を確かめられませんでした（${firstLine(error?.message ?? error) || '理由不明'}）。${UNKNOWN}`; }
}
