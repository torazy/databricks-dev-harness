// requirements renumber: 合わせた後に重なった番号を、片方の要求の文書の側で振り直す。
// - 今の組に重なり（同じ番号の定義が 2 か所以上）がある時だけ働く。相手の枝は指定させない。既定は見せるだけで、--write で書く。
// - 道具が直すのは、別々の要求の文書（要求/REQ-NN-<題>.md）どうしの重なりだけ。「共有済み」は、取得済みの remote の既定の枝
//   （<remote>/HEAD。無ければ <remote>/main、<remote>/master）のどれかに、その文書がある事。作業の枝の upstream は見ない（自分の枝を
//   push 済みの人が、共有の枝に先にあった側を動かさないため）。片方だけが共有済みなら、もう片方を動かす。両方が共有済み・両方とも未共有・
//   既定の枝が 1 つも分からない時は、2 つの文書を見せて止まり、--move <文書> で人か AI が選ぶ。表の行・同じ文書の中の重なりは、場所を出すだけ。
// - 範囲の書き方（AC-48〜AC-51、AC-48〜51。〜・～・~・- でつなぐ形）が動かす番号に掛かる時は、書かずに場所を出して止まる。
// - 動かした文書の中で書き換える行は、行番号と前後の文の一覧（rewritten）で出す（相手の要求を指す引用やコードの塊も書き換わるため）。
// - 書き換えるのは、動かす要求の文書 1 件の中と、名前の頭が同じ番号で題も同じファイル（要求ごとのテスト仕様など）。ほかの場所に残る古い番号は、
//   どちらの要求の事か道具には決められないので、文書と行の一覧で出す（AI が読んで直す）。
// - 新しい番号は、採番と同じ読み（今の文書・番号の記録・手元の枝・取得済みの相手の枝・ほかの作業場所）の最大の次から採る。
// - 書く前に全部の計画を作り、書いた後の組に新しい重なりが無い事を確かめる。書き込みの途中で失敗したら、元の中身と名前と番号の記録に戻す。
import { readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite, pathInside, withWaitingLock } from './shared.mjs';
import { compareCodePoints, compareIds, parseRequirementSet } from './requirements-model.mjs';
import { allocateIds } from './product-documents.mjs';
import { ID_RECORD_RELATIVE_PATH, batchBlobs, parseIdRecordText, projectGit } from './requirements-id-sources.mjs';
import { readDuplicateIds, REQUIREMENT_SET_PATH, RENUMBER_COMMAND } from './requirements-duplicates.mjs';

export const RENUMBER_USAGE = 'requirements renumber [--write] [--move <動かす側の要求の文書>]';
export const NO_DUPLICATES_TEXT = '番号の重なりはありません。';
const VIEW_PATH = `${REQUIREMENT_SET_PATH}/表示`;
const REMAINING_LIMIT = 200;

const escapeRegExp = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const idPattern = ids => new RegExp(`(?<![A-Za-z0-9])(?:${ids.map(escapeRegExp).join('|')})(?![A-Za-z0-9])`, 'g');
// 範囲の書き方。右は番号の形（AC-51）か、数字だけ（51）。つなぐ字は 〜・～・~・-・–・—。
const RANGE = /(?<![A-Za-z0-9])([A-Z]+)-(\d+)\s*[〜～~\-–—]\s*(?:([A-Z]+)-)?(\d+)(?![A-Za-z0-9])/g;
const REWRITTEN_LIMIT = 200;
const numberOf = id => Number(id.split('-').pop());
const baseName = path => path.split('/').pop();
const stemOf = path => baseName(path).replace(/\.md$/i, '');
const setRelative = path => path.slice(REQUIREMENT_SET_PATH.length + 1);

// docs/product（依頼の記録と表示を除く）と work/plans の md。リンクは辿らない。
async function markdownFiles(root) {
  const found = [];
  const walk = async (directory, depth) => {
    if (depth > 24) return;
    let entries;
    try { entries = await readdir(pathInside(root, directory), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) { if (path !== 'docs/product/intake' && path !== VIEW_PATH && entry.name !== 'node_modules') await walk(path, depth + 1); }
      else if (entry.isFile() && /\.md$/i.test(entry.name)) found.push(path);
    }
  };
  await walk('docs/product', 0);
  await walk('work/plans', 0);
  return found.sort(compareCodePoints);
}

// 共有済みの見分け: 取得済みの remote の既定の枝（<remote>/HEAD。無ければ <remote>/main、<remote>/master）と、
// その木のどれかに「その文書があり、その番号が書いてある」か。作業の枝の upstream は見ない。
function sharedPresence(root, candidates) {
  const none = { refs: [], present: new Map() };
  let git;
  try { git = projectGit(root); } catch { git = null; }
  if (!git || git.failed) return none;
  const lines = result => result.stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
  const remotes = git.run(['remote']);
  const listed = git.run(['for-each-ref', '--format=%(refname)%09%(symref)', 'refs/remotes']);
  if (!remotes.ok || !listed.ok) return none;
  const known = new Map(lines(listed).map(line => line.split('\t')));
  const refs = [];
  for (const remote of lines(remotes)) {
    const head = known.get(`refs/remotes/${remote}/HEAD`);
    const found = head && known.has(head) ? head : [`refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`].find(name => known.has(name));
    if (found && !refs.includes(found)) refs.push(found);
  }
  if (!refs.length) return none;
  const asked = refs.flatMap(ref => candidates.map(candidate => ({ ref, candidate })));
  const batch = git.run(['cat-file', '--batch'], Buffer.from(asked.map(entry => `${entry.ref}:${entry.candidate.document}\n`).join(''), 'utf8'));
  if (!batch.ok) return none;
  const blobs = batchBlobs(batch.stdout, asked.length);
  const present = new Map();
  asked.forEach((entry, index) => {
    const key = `${entry.candidate.document}\n${entry.candidate.id}`;
    if (typeof blobs[index] === 'string' && idPattern([entry.candidate.id]).test(blobs[index])) present.set(key, true);
  });
  return { refs: refs.map(ref => ref.slice('refs/remotes/'.length)), present };
}

// 文の中の番号を書き換える。範囲の書き方が動かす番号に掛かる時は、問題として返す（書かない）。stems: 要求の文書の名前（番号-題）。名前の中の
// 「番号-数字」を範囲と見ないために、範囲を探す時だけ隠す。
function replaceIds(text, map, document, stems = []) {
  const problems = [], rewritten = [];
  const pattern = idPattern([...map.keys()]);
  const moving = [...map.keys()].map(id => ({ kind: id.replace(/-\d+$/, ''), number: numberOf(id) }));
  const hide = stems.length ? new RegExp(stems.map(escapeRegExp).join('|'), 'g') : null;
  const lines = text.split('\n').map((line, index) => {
    for (const match of (hide ? line.replace(hide, found => '\u0000'.repeat(found.length)) : line).matchAll(RANGE)) {
      const [, kind, first, lastKind, last] = match;
      const low = Math.min(Number(first), Number(last)), high = Math.max(Number(first), Number(last));
      const touches = moving.some(entry => (entry.kind === kind || entry.kind === (lastKind ?? kind)) && entry.number >= low && entry.number <= high);
      if (touches) problems.push({ document, line: index + 1, text: match[0], reason: '範囲の書き方が、振り直す番号に掛かっています。範囲を 1 つずつの番号に書き直してから、もう一度実行します（範囲でない時は、番号と後ろの数字の間を「の」などの言葉に変えます）' });
    }
    const after = line.replace(pattern, id => map.get(id));
    if (after !== line) rewritten.push({ document, line: index + 1, before: line.trim().slice(0, 160), after: after.trim().slice(0, 160) });
    return after;
  });
  return { text: lines.join('\n'), problems, rewritten };
}

/**
 * 計画を作り、write の時だけ書く。
 * @param {string} root
 * @param {{ write?: boolean, move?: string, writeFile?: Function, removeFile?: Function }} options  writeFile・removeFile は試験用の差し替え。
 */
export async function renumberRequirements(root, { write = false, move, writeFile = atomicWrite, removeFile = path => rm(path, { force: true }) } = {}) {
  if (!existsSync(join(root, ID_RECORD_RELATIVE_PATH))) throw new Error(`要件の正本の組（${ID_RECORD_RELATIVE_PATH}）がありません。requirements renumber は形 3 の正本の組がある案件だけで使えます。`);
  const moveDocument = move === undefined ? null : String(move).replaceAll('\\', '/').replace(/^\.\//, '');
  const run = async () => {
    const found = await readDuplicateIds(root);
    const recordText = await readFile(join(root, ID_RECORD_RELATIVE_PATH), 'utf8');
    const parsedRecord = parseIdRecordText(recordText);
    if (parsedRecord.error) throw new Error(`${ID_RECORD_RELATIVE_PATH} を読めないため、番号を振り直せません（${parsedRecord.message}）。記録を直してください。`);
    const recordDirty = parsedRecord.merged;
    const result = { status: 'none', shared: [], renumbered: [], renamed: [], files: [], rewritten: [], rewrittenOmitted: 0, remaining: [], remainingOmitted: 0, undecided: [], approvals: [], record: recordDirty ? 'needs-rewrite' : 'clean', views: 'unchanged' };
    const rewriteRecord = async () => { if (recordDirty && write) { await allocateIds(root, {}); result.record = 'rewritten'; } };
    if (!found.duplicates.length) {
      if (moveDocument) throw new Error(`${NO_DUPLICATES_TEXT}--move は、重なった番号を持つ要求の文書を選ぶ時だけ使います。`);
      await rewriteRecord();
      return result;
    }

    // どの重なりを道具が直せるか（別々の要求の文書どうしの重なりだけ）。
    const idDocuments = new Map(found.model.documents.filter(document => Object.hasOwn(document, 'fieldLines')).map(document => [`${REQUIREMENT_SET_PATH}/${document.path}`, document]));
    const documentLevel = duplicate => {
      const documents = duplicate.places.map(place => place.document);
      return new Set(documents).size === documents.length && documents.every(document => idDocuments.has(document));
    };
    const decidable = found.duplicates.filter(documentLevel);
    if (moveDocument) {
      const named = moveDocument.startsWith(`${REQUIREMENT_SET_PATH}/`) ? moveDocument : `${REQUIREMENT_SET_PATH}/${moveDocument}`;
      if (!decidable.some(duplicate => duplicate.places.some(place => place.document === named))) {
        throw new Error(`--move に指定した文書（${moveDocument}）は、重なった番号を持つ要求の文書ではありません。指定できる文書: ${[...new Set(decidable.flatMap(duplicate => duplicate.places.map(place => place.document)))].join('、') || 'なし'}`);
      }
    }
    const moveNamed = moveDocument ? (moveDocument.startsWith(`${REQUIREMENT_SET_PATH}/`) ? moveDocument : `${REQUIREMENT_SET_PATH}/${moveDocument}`) : null;
    const shared = sharedPresence(root, decidable.flatMap(duplicate => duplicate.places.map(place => ({ document: place.document, id: duplicate.id }))));
    result.shared = shared.refs;
    const moves = new Map(); // 動かす文書 → 振り直す番号
    const kept = new Map(); // 番号 → 動かさない文書
    for (const duplicate of found.duplicates) {
      const documents = duplicate.places.map(place => place.document);
      if (!documentLevel(duplicate)) {
        result.undecided.push({ id: duplicate.id, places: duplicate.places, reason: '表の行か、同じ文書の中の重なりです。道具は書き換えません。2 つの行を読み、別の物なら片方の番号を requirements id で採り直して書き換え、同じ物なら 1 行にします。' });
        continue;
      }
      let moving;
      if (moveNamed && documents.includes(moveNamed)) moving = [moveNamed];
      else {
        const inShared = documents.filter(document => shared.present.get(`${document}\n${duplicate.id}`));
        if (shared.refs.length && inShared.length === 1) moving = documents.filter(document => document !== inShared[0]);
        else {
          result.undecided.push({
            id: duplicate.id, places: duplicate.places,
            reason: `${!shared.refs.length ? '共有の枝（取得済みの remote の既定の枝）が分からないので' : inShared.length ? `2 つ以上の文書が共有の枝（${shared.refs.join('、')}）にもうあるので` : `どの文書も共有の枝（${shared.refs.join('、')}）にまだ無いので`}、動かす側を道具が決められません。後から足した側の文書を --move <文書> で選びます（先に共有されていた番号は変えない）。`,
          });
          continue;
        }
      }
      for (const document of moving) moves.set(document, [...(moves.get(document) ?? []), duplicate.id]);
      kept.set(duplicate.id, documents.filter(document => !moving.includes(document)));
    }
    if (!moves.size) { result.status = 'undecided'; await rewriteRecord(); return result; }

    // 新しい番号（採番と同じ読みで、まず数えるだけ）。
    const order = [...moves.keys()].sort(compareCodePoints);
    const needs = {};
    for (const document of order) for (const id of moves.get(document)) { const kind = id.replace(/-\d+$/, ''); needs[kind] = (needs[kind] ?? 0) + 1; }
    const assign = allocated => {
      const cursor = {}, maps = new Map();
      for (const document of order) {
        const map = new Map();
        for (const id of [...moves.get(document)].sort(compareIds)) { const kind = id.replace(/-\d+$/, ''); cursor[kind] = (cursor[kind] ?? 0) + 1; map.set(id, allocated[kind][cursor[kind] - 1]); }
        maps.set(document, map);
      }
      return maps;
    };
    const peeked = await allocateIds(root, needs, { peek: true });
    const maps = assign(peeked);

    // 書き換えるファイル: 動かす要求の文書と、名前の頭が同じ番号で題も同じファイル。
    const allFiles = await markdownFiles(root);
    const stems = [...idDocuments.keys()].map(path => ({ path, stem: stemOf(path) })).sort((a, b) => b.stem.length - a.stem.length);
    const ownerOf = path => {
      if (idDocuments.has(path)) return path;
      const stem = stemOf(path);
      return stems.find(entry => stem === entry.stem || stem.startsWith(`${entry.stem}-`))?.path ?? null;
    };
    const changes = [], problems = [], rewritten = [];
    const stemNames = stems.map(entry => entry.stem);
    const texts = new Map();
    const textOf = async path => { if (!texts.has(path)) texts.set(path, await readFile(pathInside(root, path), 'utf8')); return texts.get(path); };
    for (const path of allFiles) {
      const owner = ownerOf(path);
      if (!owner || !maps.has(owner)) continue;
      const map = maps.get(owner);
      const before = await textOf(path);
      const replaced = replaceIds(before, map, path, stemNames);
      problems.push(...replaced.problems);
      rewritten.push(...replaced.rewritten);
      const ownId = idDocuments.get(owner).id;
      const name = baseName(path);
      const renamed = ownId && map.has(ownId) && name.startsWith(`${ownId}-`) ? `${path.slice(0, path.length - name.length)}${map.get(ownId)}${name.slice(ownId.length)}` : path;
      if (renamed !== path && (existsSync(pathInside(root, renamed)) || changes.some(change => change.to === renamed))) problems.push({ document: path, line: 0, text: renamed, reason: '改名の先に同じ名前のファイルがもうあります' });
      if (renamed !== path || replaced.text !== before) changes.push({ from: path, to: renamed, before, after: replaced.text });
    }
    if (problems.length) {
      result.status = 'undecided';
      result.undecided.push(...problems.map(problem => ({ id: null, places: [{ document: problem.document, line: problem.line }], reason: `${problem.reason}（${problem.text}）` })));
      return result;
    }
    for (const document of order) for (const [from, to] of maps.get(document)) result.renumbered.push({ from, to, document });
    result.renamed = changes.filter(change => change.to !== change.from).map(change => ({ from: change.from, to: change.to }));
    result.files = changes.map(change => change.to);
    // 書き換える行（改名する文書は、改名の後の名前で出す）。
    const renamedTo = new Map(changes.map(change => [change.from, change.to]));
    result.rewritten = rewritten.slice(0, REWRITTEN_LIMIT).map(entry => ({ ...entry, document: renamedTo.get(entry.document) ?? entry.document }));
    result.rewrittenOmitted = Math.max(0, rewritten.length - REWRITTEN_LIMIT);

    // ほかの場所に残る古い番号（どちらの要求の事か、道具には決められない）。動かさない側の文書と、その名前で始まるファイルは除く。
    const oldIds = [...new Set([...maps.values()].flatMap(map => [...map.keys()]))];
    const scan = idPattern(oldIds);
    const changed = new Set(changes.map(change => change.from));
    const remaining = [];
    for (const path of allFiles) {
      if (changed.has(path)) continue;
      const owner = ownerOf(path);
      (await textOf(path)).split('\n').forEach((line, index) => {
        for (const match of line.matchAll(scan)) {
          if (owner && (kept.get(match[0]) ?? []).includes(owner)) continue;
          remaining.push({ document: path, line: index + 1, id: match[0], text: line.trim().slice(0, 160) });
        }
      });
    }
    // 依頼の記録（intake.json）に残る、改名した文書の古いパス。
    if (result.renamed.length) {
      let intakes = [];
      try { intakes = (await readdir(pathInside(root, 'docs/product/intake'), { withFileTypes: true })).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(entry => `docs/product/intake/${entry.name}/intake.json`); } catch { intakes = []; }
      for (const path of intakes.sort(compareCodePoints)) {
        let text;
        try { text = await readFile(pathInside(root, path), 'utf8'); } catch { continue; }
        text.split('\n').forEach((line, index) => { for (const renamed of result.renamed) if (line.includes(renamed.from)) remaining.push({ document: path, line: index + 1, id: null, text: `古いパス: ${renamed.from}` }); });
      }
    }
    result.remaining = remaining.slice(0, REMAINING_LIMIT);
    result.remainingOmitted = Math.max(0, remaining.length - REMAINING_LIMIT);

    // 書いた後の組をメモリで読み、新しい重なりが無い事を確かめる。
    const byFrom = new Map(changes.map(change => [change.from, change]));
    const afterSources = found.sources.map(source => {
      const change = byFrom.get(`${REQUIREMENT_SET_PATH}/${source.path}`);
      return change ? { path: setRelative(change.to), text: change.after } : source;
    }).sort((a, b) => compareCodePoints(a.path, b.path));
    const afterModel = parseRequirementSet(afterSources);
    const beforeIds = new Set(found.duplicates.map(duplicate => duplicate.id));
    const fresh = afterModel.duplicates.filter(duplicate => !beforeIds.has(duplicate.id));
    if (fresh.length) throw new Error(`振り直した後の組に新しい重なり（${fresh.map(duplicate => duplicate.id).join('、')}）ができるため、何も書かずに止めました。`);

    // 承認: 動かす要求の文書（か、その番号）が、承認の受領証の範囲に入っているか。入っていれば、承認の取り直しが要る事を言う。
    if (existsSync(join(root, 'work/approvals'))) {
      const { approvalScopeStatus } = await import('./requirements-approval.mjs');
      for (const entry of (await readdir(pathInside(root, 'work/approvals'), { withFileTypes: true })).sort((a, b) => compareCodePoints(a.name, b.name))) {
        if (!entry.isDirectory()) continue;
        try {
          const status = await approvalScopeStatus(root, entry.name);
          if (status.state === 'none') continue;
          const receipt = JSON.parse(await readFile(pathInside(root, status.confirmation ?? `work/approvals/${entry.name}/product-intent.json`), 'utf8'));
          const scopes = JSON.stringify(receipt.requirementScopes ?? []);
          const documents = order.filter(document => scopes.includes(JSON.stringify(setRelative(document)).slice(1, -1)) || scopes.includes(JSON.stringify(stemOf(document)).slice(1, -1)));
          if (documents.length) result.approvals.push({ session: entry.name, documents, ids: documents.flatMap(document => [...maps.get(document).keys()]), note: '承認した範囲にある要求の番号が変わります。振り直した後に、このまとまりの承認を取り直します。' });
        } catch { /* 読めない受領証は、ここでは数えない（requirements check が知らせる） */ }
      }
    }
    result.status = 'planned';
    if (!write) return result;

    // 書く。途中で失敗したら、元の中身と名前と番号の記録に戻す。
    const done = [];
    try {
      const allocated = await allocateIds(root, needs);
      if (JSON.stringify(allocated) !== JSON.stringify(peeked)) throw new Error('番号の記録が、計画の後に変わりました。');
      for (const change of changes) {
        done.push(change);
        await writeFile(pathInside(root, change.to), change.after);
        if (change.to !== change.from) await removeFile(pathInside(root, change.from));
      }
    } catch (error) {
      const failed = [];
      for (const change of done.reverse()) {
        await atomicWrite(pathInside(root, change.from), change.before).catch(() => failed.push(change.from));
        if (change.to !== change.from) await rm(pathInside(root, change.to), { force: true }).catch(() => failed.push(change.to));
      }
      await atomicWrite(pathInside(root, ID_RECORD_RELATIVE_PATH), recordText).catch(() => failed.push(ID_RECORD_RELATIVE_PATH));
      throw new Error(`requirements renumber の書き込みの途中で失敗しました（${String(error?.message ?? error).split(/\r?\n/)[0].slice(0, 200)}）。${failed.length ? `元に戻せなかった物: ${failed.join('、')}（git で戻してください）。` : '文書と番号の記録は元に戻しました。'}`);
    }
    result.status = 'written';
    result.record = 'rewritten';
    // 表示は正本から作る物なので、作り直す（作り直せなくても、requirements views --write で作れる）。
    if (existsSync(join(root, VIEW_PATH))) {
      try {
        const { latestRequirementTier } = await import('./requirements-stop.mjs');
        const tier = await latestRequirementTier(root);
        if (tier) { await (await import('./requirements-views.mjs')).writeRequirementViews(join(root, REQUIREMENT_SET_PATH), { tier }); result.views = 'rewritten'; }
        else result.views = 'stale';
      } catch { result.views = 'stale'; }
    }
    return result;
  };
  return write ? withWaitingLock(pathInside(root, 'docs/product/intake/.create'), run, { label: '依頼の作成' }) : run();
}

/** 人が読む文（stderr に出す行）。 */
export function renumberSummary(result, { write = false } = {}) {
  const lines = [];
  const pairs = result.renumbered.map(entry => `${entry.from} → ${entry.to}`).join('、');
  if (result.status === 'none') lines.push(NO_DUPLICATES_TEXT + (result.record === 'rewritten' ? '番号の記録を、大きい方の番号で書き戻しました。' : result.record === 'needs-rewrite' ? `番号の記録に、合わせた後の形が残っています（読む時は大きい方を採ります。${RENUMBER_COMMAND} --write で書き戻せます）。` : ''));
  if (result.status === 'planned') lines.push(`番号を次のように振り直します（まだ書いていません）: ${pairs}（書き換えるファイル ${result.files.length} 件、名前を変えるファイル ${result.renamed.length} 件）。書くには: ${RENUMBER_COMMAND} --write`);
  if (result.status === 'written') lines.push(`番号を振り直しました: ${pairs}（書き換えたファイル ${result.files.length} 件、名前を変えたファイル ${result.renamed.length} 件）。`);
  if (result.rewritten?.length) lines.push(`書き換え${result.status === 'written' ? 'た' : 'る'}行は ${result.rewritten.length + result.rewrittenOmitted} 行です（出力の rewritten に、行番号と前後の文）。相手の要求を指して書いた古い番号（引用・コードの塊など）も新しい番号になるので、行を読んで確かめてください。`);
  if (result.views === 'stale') lines.push('表示（表示/）は作り直していません。node tools/harness.mjs requirements views --tier 2|3 --write で作り直してください。');
  if (result.remaining.length) lines.push(`ほかの場所に、古い番号が ${result.remaining.length + result.remainingOmitted} か所あります（出力の remaining）。どちらの要求の事か道具には決められないので、行を読み、動かした要求の事なら新しい番号に直してください。`);
  if (result.approvals.length) lines.push(`承認済みの依頼（${[...new Set(result.approvals.flatMap(entry => [entry.session]))].join('・')}）の番号が${result.status === 'written' ? '変わりました' : '変わります'}。承認の取り直しが要ります。`);
  if (result.undecided.length) lines.push(`道具が決められない重なりが ${result.undecided.length} 件あります（出力の undecided に場所と理由）。${write ? '' : '何も書いていません。'}`);
  return lines;
}
