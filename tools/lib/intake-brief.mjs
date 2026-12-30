// 骨子の段（要件定義は骨子を人と決めてから文書にする）。依頼の記録（intake.json）の骨子の台帳を読む道具。
// - 項目の一覧は BRIEF_ITEMS の 1 つだけ。頁（decision-page.mjs）・点検・次の手・CLI（intake brief）が同じ定数を使う。
// - 台帳は依頼の記録の brief.items に、項目 ID → 行の並びで持つ。書くのは intake.mjs の intake brief set / remove だけ。
// - 出どころは 3 つ: 人の言葉（--via chat。会話の記録と照合済み）、資料（--via agent --source パス）、AI の補い（--via agent だけ）。
//   人の言葉と資料だけを「出どころがある」と数える。AI の補いは数えない。
// - 合意は関門 brief の受領証（work/approvals/<作業記録>/brief.json）で、見せた版（台帳の中身の sha256）を固定する。
//   合意の後に台帳を変えると、版が合わなくなり合意は古くなる。
// - 台帳の行は「根拠（人の言葉・資料）」で、AI が整理した文は brief.outline（整理した骨子。intake brief outline が置く。intake-brief-outline.mjs）に持つ。
//   outline の文は人の言葉として数えない。outline は版に入る（outline を変えると版が変わり、前の合意は使えない）。
// このモジュールは fs と shared.mjs と答えの文言の定数と文書の形の末端のモジュール（document-format.mjs）と、骨子の整理・答えの文の形の
// 末端のモジュール（intake-brief-outline.mjs・intake-brief-reply.mjs）だけを読む（点検・会話の終わりの点検から、重い依存を読まずに使えるように）。
import { realpathSync } from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { documentFormat, FORMAT_HEAD_BYTES, FORMAT_READ_BATCH, FORMAT_READ_LIMIT, frontMatterValue } from "./document-format.mjs";
import { askChoices, OUTLINE_WRITES_LABEL, OUTLINE_WRITES_NONE, OUTLINE_ASK_NAME_LIMIT, OUTLINE_ASK_TOPICS, assumptionId, concernChoices, concernId, normalizeOutline, OUTLINE_FILE_EXAMPLE, OUTLINE_FLOW_KEYS, OUTLINE_FLOW_LABELS, OUTLINE_ITEM_IDS, shortName } from "./intake-brief-outline.mjs";
import { briefReplyHeading, briefReplySafe } from "./intake-brief-reply.mjs";
import { UNDECIDED_ANSWER_TERMS } from "./requirements-answer-words.mjs";
import { cleanInline, exists, pathInside, sha256, SESSION_ID } from "./shared.mjs";

/** 骨子の合意の関門。案件の設定（humanGates）には無く、骨子の台帳を持つ依頼ではいつも人の関門として扱う。 */
export const BRIEF_GATE = "brief";
export const BRIEF_GATE_LABEL = "骨子の合意";
export const BRIEF_SCHEMA_VERSION = 1;
export const BRIEF_VERSION_METHOD = "intake-brief/1";
const INTAKE_DIRECTORY = "docs/product/intake";

/**
 * 骨子の項目（7 つ。この定数が一覧の正本）。
 * - required: 人の言葉か資料の出どころが無いと合意の頁を作らない（目的・使う人と場面・範囲）。
 * - multiple: 行を複数持てる（行は --key で見分ける）。ほかは 1 行だけ（set で置き換える）。
 * - emptyUnknown: 行が 1 つも無い時、展開で「分からない」と同じに未決の行にする（データ・成功の姿）。
 */
export const BRIEF_ITEMS = Object.freeze([
  { id: "B-01", label: "目的", hint: "誰が、どの判断・業務を、今よりどう良くするか。困った具体の場面", required: true, multiple: false, emptyUnknown: false },
  { id: "B-02", label: "使う人と場面", hint: "役割・人数、何をきっかけに、どの頻度で使うか", required: true, multiple: false, emptyUnknown: false },
  { id: "B-03", label: "範囲", hint: "今回やること・やらないこと", required: true, multiple: false, emptyUnknown: false },
  { id: "B-04", label: "データ", hint: "何のデータか、どこにあるか、持ち主。無い時は見本で始めるか", required: false, multiple: false, emptyUnknown: true },
  { id: "B-05", label: "成功の姿", hint: "何がどう変われば使えると言えるか", required: false, multiple: false, emptyUnknown: true },
  { id: "B-06", label: "言葉の意味", hint: "依頼の中の曖昧な語の意味（語ごとに 1 行）", required: false, multiple: true, emptyUnknown: false },
  { id: "B-07", label: "仮定と未決", hint: "AI が置いた仮定、まだ決まっていないことと誰に聞くか（1 件 1 行）", required: false, multiple: true, emptyUnknown: false },
].map((item) => Object.freeze(item)));
export const BRIEF_REQUIRED_IDS = Object.freeze(BRIEF_ITEMS.filter((item) => item.required).map((item) => item.id));

/** 次の手の文（intake create の出力・intake brief show・断りの文・点検が同じ文を使う）。 */
export const BRIEF_STEPS = Object.freeze({
  first: "依頼の言い直しと最初の問いを会話に出して止まる（問いは 3〜5 問。先に資料 docs/product/intake/ と既にある要件・設計を読み、資料で分かることは聞かない。1 問目は目的と判断の開いた問いで、選択肢を付けない）。この会話でもう出して人が答えた後なら、問いを繰り返さず、答えの記録へ進む",
  noDocuments: "要件の文書はまだ書かない（要件の正本の組・設計の文書・実行計画は、骨子の合意の後に intake expand が作る）",
  // 台帳の行は根拠（人の言葉・資料）の記録。整理した文は書かない。主の例は答えのファイルの形（人の答えの文をコマンドの行に載せない）で、
  // 旗の形は「1 件だけの時」の控えとして 1 つだけ残す。
  record: "人の答えは、根拠（人の言葉・資料）として JSON のファイル（docs/product/intake/<依頼>/answers.json。形は { \"rows\": [ { \"item\": \"B-04\", \"quote\": \"人の言葉そのまま\" } ] }）に編集の道具で書き、intake brief set --id <依頼> --file <そのパス> で記録する（何件でも 1 回。人の言葉は削らず、言い換えない。quote だけの行の答えは引用の文。資料から読んだ行は \"via\": \"agent\" と answer と source、AI の補いの行は \"via\": \"agent\" と answer。記録の後に道具がファイルを消す。出力の notQuoted を読んで、落とした答えが無いか確かめる。AI が整理した文はここに書かない。1 件だけの時は intake brief set --id <依頼> --item <項目> --via chat --quote \"人の言葉そのまま\" でもよい）",
  ask: "出どころの無い項目を会話で人に聞いて止まる（AI の補いだけでは合意へ進めない）",
  outline: `整理した骨子を JSON のファイル（${OUTLINE_FILE_EXAMPLE}）に書き、intake brief outline --id <依頼> --file <そのパス> で記録する（人の言葉を写さず「こう受け取った」を整理する。人が言っていない事は assumptions に置いた理由つきで出し、決めると作る物が変わる点は concerns に出す。道具が出す未決の行（台帳の「分からない」の行と、記録の無いデータ・成功の姿）は、必ず open で item を付けて言い直す。形と上限と、言い直しが要る行は intake brief outline --id <依頼> --show）`,
  // 人に伝える文は approval page --gate brief --write の出力の tell（tools/harness.mjs）だけが持つ。ここには写さない。
  page: "approval page --session <作業記録> --gate brief --write で骨子の 1 枚を作り、出力の tell の文（頁の場所・答え方・かなり初期の「やることの確認」であること）だけを人に伝えて止まる（会話に ○× を書かせない。board の「確かめて答える: 骨子の合意」でも答えられる）",
  reply: "人が頁の答えを会話に貼ったら approval create --session <作業記録> --gate brief --via chat --from-reply で取り込む（道具が会話の記録の人の発言から読む。AI は ○× を書き写さない。× か ？ か、「直した物をもう一度見る」を選んだ ○ の項目の直しの文か、足された文があれば合意にならないので、整理した骨子を直して頁を作り直し、見せ直す。人が ○ の項目に直しを書いて「この直しを入れて進める」を選んだ時は合意になるので、出力の amendments の直しを、書かれた事だけ整理した骨子に入れて intake brief outline で記録し直してから展開する）",
  // 今の台帳の版の骨子の 1 枚が既に作ってあり、合意も、今の版への合意でない答えも無い時（人に渡した後。返事を待つ手を先頭にする）。
  waitReply: "骨子の 1 枚は今の台帳の版で作ってある（<頁>）ので、人の返事を待つ（頁を作り直さない。会話に ○× を書かせない）",
  retell: "頁の場所をまだ人に伝えていない時だけ、approval page --session <作業記録> --gate brief --write を打ち直し、出力の tell の文だけを人に伝えて止まる（台帳が同じなら頁の版と中身は変わらない）",
  // 合意が取り消されている時（合意の後に、人が同じ版の骨子の 1 枚に、合意でない答えを会話に貼った。または board の同じ版の頁で × か ？ を付けて差し戻した）。
  revoked: "前の骨子の合意は取り消されている（合意の後に、人が同じ骨子の 1 枚に × か ？ か直しの文を貼ったか、board で差し戻した）ので、直して見せ直す: 人の直しの文（approval create --from-reply の出力の revise・otherLines。依頼の記録の brief.replies にも残る。board で差し戻した時は、受領証の reason に書いた証拠のファイルの、項目ごとの答えと書き添え）に合わせて整理した骨子を直し（JSON のファイルを直して intake brief outline --id <依頼> --file <そのパス>。人の言葉が増えた時は intake brief set で根拠も記録する）、その後に次の手で見せ直す（全部 ○ の答えに人が足した文だけで取り消された時は、人に「足した文があるので、前の合意は取り消しました。足した文に反映が要るなら直して見せ直します。要らなければ、頁でまとめた文だけを書き換えずに貼り直してもらえば合意に戻ります」と伝える。board で差し戻された後は、差し戻しより後に貼られた答えか、board での答え直しだけが合意になる）",
  expand: "intake expand --id <依頼> で要件の正本の組を作る",
  // 展開の後に合意を取り直す時の後始末（展開済みの依頼の次の手にだけ付く）。
  reagreed: "合意を取り直した後、目的と範囲の文書と要求の文書の骨子の文を、合意した文に合わせてください。台帳を変えたまま取り直した時は、骨子の合意の経路（answeredVia: brief）で閉じた目的・範囲の問いを、JSON のファイル（docs/product/intake/<依頼>/answers.json。形は { \"rows\": [ { \"question\": \"<問い>\", \"answer\": \"…\", \"quote\": \"人の言葉そのまま\" } ] }）に書いて intake answer --id <依頼> --file <そのパス> で答え直してください（1 件だけの時は intake answer --id <依頼> --question <問い> --answer \"…\" --via chat --quote \"人の言葉そのまま\" でもよい。展開した版と違う合意では、承認の時に止まります）。",
});

const normalized = (text) => cleanInline(String(text ?? "")).normalize("NFKC");

/** 項目を ID（B-01）か名前（目的）で引く。無ければ null。 */
export function briefItem(nameOrId) {
  const wanted = normalized(nameOrId);
  if (!wanted) return null;
  return BRIEF_ITEMS.find((item) => item.id === wanted.toUpperCase() || normalized(item.label) === wanted) ?? null;
}

/** 答えが「分からない」「未定」「未確認」だけか（intake の台帳の未定の答えと同じ語。前後の空白と末尾の句点は許す）。 */
export function isUnknownAnswer(answer) {
  const text = normalized(answer).replace(/[。．.]+$/u, "").trim();
  return UNDECIDED_ANSWER_TERMS.includes(text);
}

/** 空の台帳（intake create の骨子の段が依頼の記録に持たせる）。 */
export function emptyBrief(now) {
  return { schemaVersion: BRIEF_SCHEMA_VERSION, items: {}, updatedAt: now };
}

/**
 * 骨子の段を通る依頼か（依頼の記録に骨子の台帳か、骨子の段の印がある）。この変更の前に作った依頼は false で、何も当てない。
 * 台帳（brief）だけを消しても、骨子の段の印（briefStage）が残っていれば骨子の段を通る依頼のまま。
 */
export function hasBriefLedger(manifest) {
  const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
  return isObject(manifest?.brief) || isObject(manifest?.briefStage);
}

/** 展開（intake expand）が済んだか。 */
export const briefExpanded = (manifest) => typeof manifest?.brief?.expandedAt === "string" && manifest.brief.expandedAt !== "";

/** 項目の行の並び（形の合わない行は捨てる）。 */
export function briefRows(manifest, itemId) {
  const rows = manifest?.brief?.items?.[itemId];
  return (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row === "object" && typeof row.answer === "string" && row.answer.trim() !== "");
}

/**
 * 行の出どころ。human: 人の言葉（chat の照合の記録を持つ）。source: 資料（パスを持つ agent）。agent: AI の補い。
 * 照合の記録の無い chat の行は人の言葉として数えない（台帳の via だけを書き換えても数えない）。
 */
export function rowProvenance(row) {
  if (row?.via === "chat" && typeof row.quote === "string" && row.quote.trim() && typeof row.humanEntryId === "string" && row.humanEntryId) return "human";
  if (row?.via === "agent" && typeof row.source === "string" && row.source.trim()) return "source";
  return "agent";
}

/** 出どころの文（頁と intake brief show が同じ文を出す）。 */
export function provenanceText(row) {
  const kind = rowProvenance(row);
  if (kind === "human") return `あなたの言葉「${cleanInline(row.quote)}」${row.answerSource === "assistant" ? "（AI が見せた案への了承）" : ""}`;
  if (kind === "source") return `資料 ${cleanInline(row.source)}`;
  return "AI の補い（人の言葉でも資料でもない）";
}

/** 行の内容の文（「分からない」は聞く相手を添える）。 */
export function rowText(row) {
  const answer = cleanInline(row.answer);
  const text = row.unknown === true ? `${answer}（聞く相手: ${cleanInline(row.ask) || "未定"}）` : answer;
  return row.key ? `${cleanInline(row.key)}: ${text}` : text;
}

/**
 * 「分からない」の行（と、行の無いデータ・成功の姿）を、人が読んで分かる名前にする（骨子の 1 枚の「まだ決まっていないこと」と、
 * 展開の後の未決の行が同じ名前を使う）。台帳の言い回し（「言葉の意味「異常」」）のままにしない。
 */
export function unknownName(itemId, label, key = null) {
  const word = key ? cleanInline(key) : "";
  if (itemId === "B-06" && word) return `「${word}」の意味`;
  if (itemId === "B-07" && word) return word;
  if (itemId === "B-04") return "データの場所と持ち主";
  if (itemId === "B-03") return "今回やること・やらないこと";
  return `${label}${word ? `「${word}」` : ""}`;
}

/**
 * 台帳の状態（書かない）。
 * - items: 項目ごとの { id, label, hint, required, multiple, rows: [{ key, answer, unknown, ask, via, provenance, provenanceText, text }], provenance, unknown, empty }
 *   項目の provenance は、行のどれかに人の言葉があれば human、無くて資料があれば source、AI の補いだけなら agent、行が無ければ none。
 *   必須の項目は「分からない」の行を出どころに数えない。
 * - withoutProvenance: 人の言葉も資料の出どころも無い項目（行の無い項目を含む）
 * - missingRequired: そのうち必須の項目（合意の頁を作れない。人に聞く）
 * - unknowns: 展開で未決の行にする物（「分からない」の行と、行の無いデータ・成功の姿）。name は人が読んで分かる名前（unknownName）
 */
export function briefStatus(manifest) {
  const items = BRIEF_ITEMS.map((item) => {
    const rows = briefRows(manifest, item.id).map((row) => ({
      ...(row.key ? { key: cleanInline(row.key) } : {}), answer: cleanInline(row.answer), unknown: row.unknown === true,
      ...(row.ask ? { ask: cleanInline(row.ask) } : {}), via: row.via, provenance: rowProvenance(row), provenanceText: provenanceText(row), text: rowText(row),
    }));
    const counted = rows.filter((row) => !(item.required && row.unknown));
    const provenance = counted.some((row) => row.provenance === "human") ? "human" : counted.some((row) => row.provenance === "source") ? "source" : rows.length ? "agent" : "none";
    return { id: item.id, label: item.label, hint: item.hint, required: item.required, multiple: item.multiple, rows, provenance, unknown: rows.some((row) => row.unknown), empty: rows.length === 0 };
  });
  const withoutProvenance = items.filter((item) => item.provenance === "agent" || item.provenance === "none");
  const unknowns = [];
  for (const item of items) {
    const definition = BRIEF_ITEMS.find((entry) => entry.id === item.id);
    for (const row of item.rows) if (row.unknown) unknowns.push({ item: item.id, label: item.label, name: unknownName(item.id, item.label, row.key), ...(row.key ? { key: row.key } : {}), ask: row.ask ?? null, text: row.text });
    if (item.empty && definition.emptyUnknown) unknowns.push({ item: item.id, label: item.label, name: unknownName(item.id, item.label), ask: null, text: "記録なし" });
  }
  return {
    items,
    withoutProvenance: withoutProvenance.map(({ id, label }) => ({ id, label })),
    missingRequired: withoutProvenance.filter((item) => item.required).map(({ id, label, hint }) => ({ id, label, hint })),
    unknowns,
  };
}

/**
 * 整理した骨子（outline）の状態（書かない）。台帳の brief.outline を、形の決まり（normalizeOutline）で確かめ直す
 * （依頼の記録は hook の保護の外なので、手で書き換えて形の合わなくなった outline では頁を作らない）。
 * @returns {{ present: boolean, outline: object|null, problems: string[] }}  present は台帳に outline の欄があるか。outline は使える時だけ。
 */
export function briefOutlineState(manifest) {
  const stored = manifest?.brief?.outline;
  if (stored === undefined || stored === null) return { present: false, outline: null, problems: [] };
  const { outline, problems } = normalizeOutline(stored);
  return { present: true, outline, problems };
}

/**
 * 台帳の版（見せた版）。依頼の ID・題・要約と、項目の行の中身と出どころと、整理した骨子（outline）の sha256（64 桁）。記録の時刻は入れない
 * （同じ中身を記録し直しても版は変わらない。中身か出どころか outline を変えると変わる）。outline の無い台帳の版は、outline を入れる前と同じ。
 */
export function briefVersion(manifest) {
  const rows = (itemId) => briefRows(manifest, itemId).map((row) => [row.key ?? null, row.answer, row.unknown === true, row.ask ?? null, row.via ?? null,
    row.source ?? null, row.sourceSha256 ?? null, row.quote ?? null, row.humanEntryId ?? null, row.answerSource ?? null]);
  // 直しの入れ先の欄（amended。直しのある合意の後に AI が書く、どの直しでどの欄を変えたかの覚え）は、頁に出ないので版に入れない。
  const stored = manifest?.brief?.outline;
  const outline = stored && typeof stored === "object" && !Array.isArray(stored) && "amended" in stored ? Object.fromEntries(Object.entries(stored).filter(([key]) => key !== "amended")) : stored;
  return sha256(JSON.stringify({ method: BRIEF_VERSION_METHOD, intake: manifest?.id ?? null, title: manifest?.title ?? null, summary: manifest?.summary ?? null,
    items: BRIEF_ITEMS.map((item) => [item.id, rows(item.id)]), ...(outline === undefined || outline === null ? {} : { outline }) }));
}

/** 骨子の合意の受領証のパス（根からの相対）。 */
export const briefReceiptPath = (sessionId) => `work/approvals/${sessionId}/${BRIEF_GATE}.json`;

/**
 * 骨子の合意の状態（書かない）。
 * - none: 受領証が無い。 broken: 読めない・この依頼の骨子の合意の形でない。
 * - stale: 合意の後に台帳が変わった（合意した版と今の版が違う）。 valid: 今の台帳への合意がある。
 *   直しのある合意（人が頁で「この直しを入れて進める」を選んだ合意）で、合意の後に整理した骨子だけが変わった時も valid で、amended: true を付ける
 *   （agreedVersion が合意した版、version が今の版。違いの確かめは展開が行う）。
 * - revoked: 合意が取り消されている（合意の後に、人が同じ版の骨子の 1 枚に、合意でない答え（× か ？・直しの文・未回答・足した文）を会話に貼り、
 *   approval create --from-reply が受領証を取り消した。または、人が board の同じ版の骨子の 1 枚で × か ？ を付けて差し戻し、board が取り消した。
 *   受領証の decision が revoked）。合意としては使えない（展開は断る）。
 *   取り消しの印は受領証の側に残す（依頼の記録の brief.replies は hook の保護の外で手で書き換えられるので、正にしない）。
 * - shownPage: 今の台帳の版の骨子の 1 枚（approval page --gate brief --write が書いた控えの頁）が既にあれば、その場所。無ければ null（次の手の文だけが使う。止めの判定には使わない）。
 * @returns {Promise<{ state: 'none'|'broken'|'stale'|'valid'|'revoked', path: string, version: string, shownPage: string|null, agreedVersion?: string, decidedAt?: string, revokedAt?: string, via?: string, receipt?: object }>}
 */
export async function readBriefAgreement(root, manifest) {
  const agreement = await readBriefReceipt(root, manifest);
  // 頁の場所の形は approval.mjs の decisionPagePath と同じ（approval.mjs はこのモジュールを読むので、ここからは読まない。試験が同じ場所かを照らす）。
  const page = `${BRIEF_PAGE_DIRECTORY}/${manifest.sessionId}-${BRIEF_GATE}-${agreement.version.slice(0, 16)}.html`;
  let shownPage = null;
  try { if (await exists(pathInside(root, page, "brief page"))) shownPage = page; } catch { /* 場所を作れない作業記録の名前の時は、頁は無いとして扱う */ }
  return { ...agreement, shownPage };
}

const BRIEF_PAGE_DIRECTORY = "work/evidence/decision-pages";

// 直しのある合意（受領証に、人が頁で「この直しを入れて進める」を選んだ項目がある）が、今の台帳に効くか。次の全部が要る。
// - 依頼の記録に、合意した整理した骨子の写し（brief.agreed）があり、今の台帳の行と写しの骨子で数えた版が、受領証の版と同じ
//   （台帳の行は合意の時のまま・写しは合意した骨子そのもの。写しを書き換えた時・行を変えた時は合わない）。
// - 展開の後は、今の版が展開した時の版と同じ（展開の後に整理した骨子をまた変えたら、合意は古い）。
// 展開の前は、整理した骨子がどう変わっていても有効として返し、違いの確かめ（直しの入れ忘れ・数の上限・違いごとの未決）は展開が行う。
function amendedAgreementHolds(manifest, receipt, version) {
  if (!Array.isArray(receipt.amendments) || !receipt.amendments.length) return false;
  const copy = manifest?.brief?.agreed;
  if (!copy || typeof copy !== "object" || Array.isArray(copy) || copy.version !== receipt.briefVersion || copy.outline === undefined || copy.outline === null) return false;
  if (briefVersion({ ...manifest, brief: { ...manifest.brief, outline: copy.outline } }) !== receipt.briefVersion) return false;
  return !briefExpanded(manifest) || manifest.brief.expandedVersion === version;
}

async function readBriefReceipt(root, manifest) {
  const path = briefReceiptPath(manifest.sessionId);
  const version = briefVersion(manifest);
  let text;
  try { text = await readFile(pathInside(root, path, "brief approval"), "utf8"); }
  catch (error) { return { state: error?.code === "ENOENT" ? "none" : "broken", path, version }; }
  let receipt;
  try { receipt = JSON.parse(text); } catch { return { state: "broken", path, version }; }
  const route = receipt?.route?.via;
  if (receipt?.schemaVersion !== 1 || receipt.gate !== BRIEF_GATE || (receipt.decision !== "approved" && receipt.decision !== "revoked") || receipt.sessionId !== manifest.sessionId
    || receipt.intakeId !== manifest.id || typeof receipt.briefVersion !== "string" || !/^[a-f0-9]{64}$/.test(receipt.briefVersion) || (route !== "board" && route !== "chat")) {
    return { state: "broken", path, version };
  }
  if (receipt.decision === "revoked") return { state: "revoked", path, version, agreedVersion: receipt.briefVersion, decidedAt: receipt.decidedAt, revokedAt: receipt.revokedAt, via: route, receipt };
  // 直しのある合意: 合意の後に AI が整理した骨子を直すので、今の版は合意した版と違う。合意した骨子の写しで確かめられる時だけ、有効な合意として扱う。
  if (receipt.briefVersion !== version && amendedAgreementHolds(manifest, receipt, version)) {
    return { state: "valid", path, version, agreedVersion: receipt.briefVersion, decidedAt: receipt.decidedAt, via: route, receipt, amended: true };
  }
  return { state: receipt.briefVersion === version ? "valid" : "stale", path, version, agreedVersion: receipt.briefVersion, decidedAt: receipt.decidedAt, via: route, receipt };
}

/**
 * 依頼の骨子の段の状態をまとめて返す（点検・止め・次の手が使う）。
 * - applicable: 骨子の段を通る依頼か（false なら、ほかの欄は見なくてよい。前の依頼には何も当てない）
 * - expanded: 展開が済んだか
 * - status: briefStatus の結果
 * - agreement: readBriefAgreement の結果（applicable でなければ null）
 * - canWriteDocuments: 要件の正本の組にこの依頼の文書を書いてよいか（有効な合意があるか、展開が済んでいる）
 * - next: 次の手の文
 */
export async function briefState(root, manifest) {
  if (!hasBriefLedger(manifest)) return { applicable: false, expanded: false, status: null, agreement: null, canWriteDocuments: true, next: null };
  const status = briefStatus(manifest);
  const agreement = await readBriefAgreement(root, manifest);
  const expanded = briefExpanded(manifest);
  return { applicable: true, expanded, status, agreement, canWriteDocuments: agreement.state === "valid" || expanded, next: briefNextStep(manifest, status, agreement) };
}

const withIds = (text, manifest) => text.replaceAll("<依頼>", manifest.id).replaceAll("<作業記録>", manifest.sessionId);

// 今の台帳の版へ、人が貼った合意でない答えが台帳に残っているか（残っていれば、次の手は「返事を待つ」ではなく、直して見せ直す）。
const declinedOnVersion = (manifest, version) => (Array.isArray(manifest?.brief?.replies) ? manifest.brief.replies : []).some((entry) => entry?.version === version && entry?.agreed === false);

/** 次の手の文（依頼の ID と作業記録を入れた 1 文）。 */
export function briefNextStep(manifest, status = briefStatus(manifest), agreement = null) {
  const names = (list) => list.map((item) => `${item.id} ${item.label}`).join("、");
  const expanded = briefExpanded(manifest);
  // 展開済みの依頼（要件の文書は既にある）では「要件の文書はまだ書かない」を出さず、合意を取り直す時の後始末を付ける。
  const tail = !expanded ? `${BRIEF_STEPS.noDocuments}。` : agreement?.state === "valid" ? "" : ` ${BRIEF_STEPS.reagreed}`;
  if (status.missingRequired.length) {
    return withIds(`${BRIEF_STEPS.ask}: ${names(status.missingRequired)}。${BRIEF_STEPS.record}。${tail}`, manifest);
  }
  if (agreement?.state === "valid") {
    return expanded ? "展開済み。残りの雛形の行を埋め、回答の画面を人に渡して止まる。" : withIds(`${BRIEF_STEPS.expand}。`, manifest);
  }
  // 合意が古い時: 展開の前は合意を取り直す。展開の後は、台帳を展開した時の中身に戻せば合意は有効に戻る（版は台帳の中身で決まる）。
  // 合意が取り消されている時（合意の後に、人が同じ骨子の 1 枚に合意でない答えを貼った）: 人の直しに合わせて直して見せ直す。
  const stale = agreement?.state === "revoked" ? `${BRIEF_STEPS.revoked}: ` : agreement?.state !== "stale" ? "" : expanded
    ? "骨子の合意の後に台帳が変わった。台帳を展開した時の中身に戻す（intake brief set・intake brief remove・intake brief outline）か、次の手で合意を取り直す: "
    : "骨子の合意の後に台帳が変わったので、合意を取り直す。";
  // 整理した骨子（outline）が無い・足りない時は、頁を作る前に outline を書く（人の言葉の写しだけの頁は作らない）。
  const gaps = briefSheet(manifest, status).problems;
  if (gaps.length) return withIds(`${stale}${BRIEF_STEPS.outline}。今は足りない: ${gaps.join("／")}。その後に、${BRIEF_STEPS.page}。${tail}`, manifest);
  // 今の版の骨子の 1 枚が既に作ってある時（合意の前で、今の版への合意でない答えも無い）は、頁を作る手ではなく、返事を待って記録する手を先頭にする。
  const waiting = (agreement?.state === "none" || agreement?.state === "stale") && typeof agreement.shownPage === "string" && agreement.shownPage !== "" && !declinedOnVersion(manifest, agreement.version);
  if (waiting) return withIds(`${stale}${BRIEF_STEPS.waitReply.replace("<頁>", agreement.shownPage)}。${BRIEF_STEPS.reply}。${BRIEF_STEPS.retell}。${tail}`, manifest);
  return withIds(`${stale}${BRIEF_STEPS.page}。${BRIEF_STEPS.reply}。${tail}`, manifest);
}

/** intake create（骨子の段）の出力の next。 */
export const briefCreateNextStep = (manifest) => withIds(`${BRIEF_STEPS.first} → ${BRIEF_STEPS.noDocuments} → ${BRIEF_STEPS.record} → ${BRIEF_STEPS.outline} → ${BRIEF_STEPS.page} → ${BRIEF_STEPS.reply} → ${BRIEF_STEPS.expand}`, manifest);

async function readManifest(root, id) {
  try { return JSON.parse(await readFile(pathInside(root, join(INTAKE_DIRECTORY, id, "intake.json"), "intake manifest"), "utf8")); }
  catch { return null; }
}

async function intakeIds(root) {
  try { return (await readdir(pathInside(root, INTAKE_DIRECTORY), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(); }
  catch { return []; }
}

/** 作業記録の ID から、その作業記録の依頼の記録を探す（無ければ null）。作業記録の ID は「<依頼の ID>-delivery」。 */
export async function intakeForSession(root, session) {
  if (typeof session !== "string" || !SESSION_ID.test(session)) return null;
  const guess = session.endsWith("-delivery") ? session.slice(0, -"-delivery".length) : null;
  if (guess) {
    const manifest = await readManifest(root, guess);
    if (manifest?.sessionId === session && manifest.id === guess) return manifest;
  }
  for (const id of await intakeIds(root)) {
    const manifest = await readManifest(root, id);
    if (manifest?.sessionId === session && manifest.id === id) return manifest;
  }
  return null;
}

// ある所までを実際の名前（ファイルの置き場が持つ大文字と小文字・リンクの先）に直し、無い残りは書いたとおりに足す。
function actualPath(target) {
  const rest = [];
  let current = target;
  for (;;) {
    try {
      const actual = realpathSync.native(current);
      return rest.length ? join(actual, ...rest) : actual;
    } catch { /* 無い所は 1 つ上で確かめる。 */ }
    const parent = dirname(current);
    if (parent === current) return target;
    rest.unshift(basename(current));
    current = parent;
  }
}

/**
 * 要件の文書の実際の場所（案件の根からの相対パス。区切りは /）。書き方の違い（..・重なる区切り・先頭の ./・区切りの向き・
 * 大文字と小文字を区別しないファイルの置き場での大文字と小文字・リンク）を畳む。文字の並びは比べず、ファイルの置き場が答える場所で
 * 比べるので、大文字と小文字を区別する置き場では、大文字と小文字だけ違う別の文書は別の場所になる。
 * 返すのは 1〜2 個: リンクを畳んだ先と、フォルダーの実際の場所 + 書いたとおりのファイル名（リンクそのものの場所）。
 * 無いファイルは、ある所までを実際の名前にして残りを書いたとおりに足す。空・unassigned・案件の外は空の並び。
 * @returns {string[]}
 */
export function requirementLocations(root, path, actualRoot = actualPath(resolve(root))) {
  const text = String(path ?? "").trim().replaceAll("\\", "/");
  if (!text || text === "unassigned") return [];
  let resolved;
  try { resolved = pathInside(root, text, "requirement"); } catch { return []; }
  const locations = new Set();
  for (const candidate of [actualPath(resolved), join(actualPath(dirname(resolved)), basename(resolved))]) {
    const inside = relative(actualRoot, candidate);
    if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) continue;
    locations.add(inside.split(sep).join("/").normalize("NFC"));
  }
  return [...locations];
}

/** 2 つの書き方が同じ要件の文書を指すか（実際の場所で比べる）。 */
export function sameRequirementLocation(root, left, right) {
  const other = new Set(requirementLocations(root, right));
  return requirementLocations(root, left).some((location) => other.has(location));
}

/**
 * 要件の文書が、要件の正本の組の置き場（docs/product/requirements/）の直下の .md なら、そろえた書き方のパスを返す（違えば null）。
 * 置き場も文書も実際の場所で比べる。
 */
export const UNIT_REQUIREMENT_DIRECTORY = "docs/product/requirements/";
export function unitRequirementPath(root, requirementPath) {
  const directories = new Set(requirementLocations(root, UNIT_REQUIREMENT_DIRECTORY.slice(0, -1)));
  const found = requirementLocations(root, requirementPath).find((location) => /\.md$/i.test(location) && directories.has(posix.dirname(location)));
  return found ? `${UNIT_REQUIREMENT_DIRECTORY}${posix.basename(found)}` : null;
}

// 場所の書き方の末尾のファイルの名前（小文字・NFC）。実際の場所を引く前に、名前の違う物を落とすのに使う。
const fileNameKey = (path) => posix.basename(String(path ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "")).normalize("NFC").toLowerCase();

// 依頼の記録を読む。無い時は missing、あるのに読めない・JSON として読めない・中身が物でない時は unreadable。
// directory は案件の中と確かめた依頼の記録の置き場（呼ぶ側が 1 回だけ確かめる）。id は置き場のフォルダーの名前。
async function readManifestState(directory, id) {
  let text;
  try { text = await readFile(join(directory, id, "intake.json"), "utf8"); }
  catch (error) { return { state: error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "missing" : "unreadable" }; }
  try {
    const manifest = JSON.parse(text);
    if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) return { state: "ok", manifest };
  } catch { /* 下で unreadable を返す。 */ }
  return { state: "unreadable" };
}

/**
 * 作業記録か要件の文書の場所に結ぶ依頼の記録を全部探す。要件の文書の front matter の intake: の欄は見ない
 * （欄を消しただけで、依頼から作った要件でなくなる事は無い）。要件の場所は実際の場所で比べる（sameRequirementLocation）。
 * 読めない依頼の記録は、結ぶかどうかを決められないので ID を unreadable に入れて返す（読み飛ばすかは呼び出す側が決める）。
 * @returns {Promise<{ manifests: object[], unreadable: string[] }>}
 */
export async function intakesForRequirement(root, { session, requirementPath } = {}) {
  const manifests = [];
  const unreadable = [];
  const ids = await intakeIds(root);
  if (!ids.length) return { manifests, unreadable };
  // 根と見たい要件の場所は 1 回だけ引く。台帳の要件のパスは、先にファイルの名前で落とし、見たい要件の名前（書いたとおりの名前と
  // 実際の場所の名前）のどれかと同じ物だけ、実際の場所を引いて比べる（依頼の件数ぶん実際の場所を引かない）。
  const actualRoot = actualPath(resolve(root));
  const wanted = new Set(requirementLocations(root, requirementPath, actualRoot));
  const wantedNames = new Set([requirementPath, ...wanted].map(fileNameKey));
  const directory = pathInside(root, INTAKE_DIRECTORY, "intake directory");
  for (let start = 0; start < ids.length; start += FORMAT_READ_BATCH) {
    const batch = ids.slice(start, start + FORMAT_READ_BATCH);
    const reads = await Promise.all(batch.map((id) => readManifestState(directory, id)));
    for (const [index, id] of batch.entries()) {
      const read = reads[index];
      if (read.state === "unreadable") { unreadable.push(id); continue; }
      if (read.state !== "ok" || read.manifest.id !== id) continue;
      const bySession = typeof session === "string" && read.manifest.sessionId === session;
      const recorded = read.manifest.artifacts?.requirementPath;
      const byLocation = !bySession && wanted.size > 0 && wantedNames.has(fileNameKey(recorded))
        && requirementLocations(root, recorded, actualRoot).some((location) => wanted.has(location));
      if (bySession || byLocation) manifests.push(read.manifest);
    }
  }
  return { manifests, unreadable };
}

/** 依頼の ID から依頼の記録を読む（無い・読めない時は null）。 */
export const intakeById = (root, id) => readManifest(root, id);

/**
 * 骨子の段を通る依頼の一覧と状態（点検と会話の終わりの点検が使う）。読めない依頼の記録は読み飛ばす。
 * @returns {Promise<{ id: string, title: string, sessionId: string, tier: number|null, name: string|null, manifest: object, state: Awaited<ReturnType<typeof briefState>> }[]>}
 */
export async function briefIntakes(root) {
  const found = [];
  for (const id of await intakeIds(root)) {
    const manifest = await readManifest(root, id);
    if (!manifest || manifest.id !== id || !hasBriefLedger(manifest) || typeof manifest.sessionId !== "string") continue;
    found.push({ id, title: String(manifest.title ?? ""), sessionId: manifest.sessionId, tier: manifest.tier ?? null,
      name: typeof manifest.briefStage?.name === "string" ? manifest.briefStage.name : null, manifest, state: await briefState(root, manifest) });
  }
  return found;
}

/** 骨子の合意が無い（か古い）まま展開していない依頼（要件の正本の組にその依頼の文書を書いてはいけない物）。 */
export async function intakesBeforeBrief(root) {
  return (await briefIntakes(root)).filter((entry) => !entry.state.canWriteDocuments);
}

// ---- 骨子の合意の前に書かれた文書（決めること 8。点検の code written-before-brief と requirements new・design new の断り） ----
//
// 見る物（どれも案件の中の決まった置き場だけ。Git の履歴・更新時刻は見ない）:
//   (1) その依頼の文書: 要件の正本の組の直下の、依頼の名前の文書（10-<名前>.md・<名前>-要件定義.md・<名前>.md と前の名前）と、
//       題がその依頼の題のまとまりの文書（doc_format: 3・part: まとまり）。要求/ の下の、front matter の「まとまり」がその依頼の題
//       （か、上のまとまりの文書の題）の要求の文書。
//   (2) 製品の 1 件目（要件の正本の組を作ってよい段 2・3 の依頼が 1 件も無く、最初の骨子の段の依頼を作った時に形 3 の組が無かった）の時は、
//       組の直下の形 3 の文書（目的と範囲の文書などの製品の文書と、名前の違うまとまりの文書）と、要求/ の下の文書の全部。
//   (3) 実行計画 work/plans/<名前>-実行計画.md と、機能ごとの設計の置き場（functions・ui・interfaces・tests）の <名前>- で始まる文書。
//       依頼の記録が骨子の合意の前の物しか無い案件では、ID ごとの設計の文書とテスト仕様（FN-NN-… など。承認の後にしか作れない物）も。
// 見ない物: その依頼を作った時に既にあった文書（依頼の記録の briefStage.existing。手で作った組・見本から写した組・依頼の記録が消えた案件の組を
//   「この依頼が先に書いた物」と読まない。前からある組に足した依頼は、2 件目からの依頼と同じに、その依頼の名前・題の文書だけを見る）、
//   ほかの依頼（骨子の台帳の無い前の依頼・展開済み・合意済みの依頼）の記録が指す文書、2 件目からの依頼の時の製品の文書と
//   ほかのまとまりの文書、形 2 の文書（直下の doc_format が 3 でない物。依頼の名前の物を除く）、製品に 1 つの設計（全体設計・データ設計・
//   環境設計・運用手順。前からある物と見分けられない）、名前も題も依頼と違う実行計画、表示/・変更/・番号の記録。
export const WRITTEN_BEFORE_BRIEF_CODE = "written-before-brief";
const REQUIREMENTS_DIRECTORY = "docs/product/requirements";
const REQUIREMENT_DOCUMENTS = "要求";
const PLAN_DIRECTORY = "work/plans";
const FEATURE_DESIGN_DIRECTORIES = Object.freeze(["docs/product/functions", "docs/product/ui", "docs/product/interfaces", "docs/product/tests"]);
const PER_ID_DESIGN_NAME = /^(?:FN|UI|RP|BT|IF|REQ)-\d+(?:-[^/\\]*)?\.md$/i;
const fold = (text) => String(text ?? "").normalize("NFC").toLowerCase();
const firstHeading = (text) => /^#[ \t]+(.+?)[ \t]*$/m.exec(String(text ?? "").trimStart().replace(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, ""))?.[1]?.trim() ?? null;

// 文書の先頭（front matter と題を読める量）だけを読む。読めない物は null。
async function readHead(path) {
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(FORMAT_HEAD_BYTES * 2);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

// フォルダーの直下の .md の名前（無ければ空。上限は形を確かめる時の上限と同じ）。
async function markdownNames(root, directory, limit = FORMAT_READ_LIMIT) {
  try { return (await readdir(pathInside(root, directory), { withFileTypes: true })).filter((entry) => entry.isFile() && /\.md$/i.test(entry.name)).map((entry) => entry.name).sort().slice(0, limit); }
  catch { return []; }
}

// 先頭を FORMAT_READ_BATCH 件ずつまとめて読む（until を過ぎたら null）。
async function readHeads(root, directory, names, until) {
  const heads = [];
  for (let start = 0; start < names.length; start += FORMAT_READ_BATCH) {
    if (performance.now() >= until) return null;
    const batch = names.slice(start, start + FORMAT_READ_BATCH);
    const texts = await Promise.all(batch.map((name) => readHead(join(root, directory, name))));
    batch.forEach((name, index) => heads.push({ name, text: texts[index] ?? "" }));
  }
  return heads;
}

/** 骨子の合意の前の依頼 1 件の次の手（台帳が空なら最初の応答の文、そうでなければ briefNextStep の文）。 */
export function beforeBriefNextStep(entry) {
  const empty = entry.state.status.items.every((item) => item.empty);
  return empty ? withIds(`${BRIEF_STEPS.first}。${BRIEF_STEPS.noDocuments}。${BRIEF_STEPS.record}。`, entry.manifest) : entry.state.next;
}

/**
 * 骨子の段の依頼を作る時点で、見る置き場に既にあった文書（書かない。intake create の骨子の段が、依頼の記録の briefStage.existing に残す）。
 * - format3Set: 要件の正本の組の直下に、形 3 の文書が既にあったか（手で作った組・見本から写した組・依頼の記録が無い組を含む）。
 * - documents: 要件の正本の組の直下・要求/・実行計画・機能ごとの設計の置き場の .md（案件の根からの相対パス。件数の上限は当てない）。
 * 作成の前からあった文書は、その依頼が骨子の合意の前に書いた物ではないので、written-before-brief と「製品の 1 件目」の判定から外す。
 * readGit は、出どころの分からない組の文書を Git で分ける関数（intake-brief-git.mjs の uncommittedAtCreate。依頼を作る道具が渡す）。
 * Git を読むモジュールを会話の終わりの点検（hook）の読み込みの連鎖に入れないため、このモジュールは Git を読まない。渡されない時は数えない（印だけ）。
 */
export async function existingDocumentsAtCreate(root, { readGit = null } = {}) {
  const top = await markdownNames(root, REQUIREMENTS_DIRECTORY, Infinity);
  const heads = await readHeads(root, REQUIREMENTS_DIRECTORY, top.slice(0, FORMAT_READ_LIMIT), Infinity);
  const documents = top.map((name) => `${REQUIREMENTS_DIRECTORY}/${name}`);
  for (const directory of [`${REQUIREMENTS_DIRECTORY}/${REQUIREMENT_DOCUMENTS}`, PLAN_DIRECTORY, ...FEATURE_DESIGN_DIRECTORIES]) {
    documents.push(...(await markdownNames(root, directory, Infinity)).map((name) => `${directory}/${name}`));
  }
  const existing = { format3Set: heads.some(({ text }) => documentFormat(text) === 3), documents };
  // 出どころの分からない組: 形 3 の文書が既にあるのに、組を作った・認めた記録（段 2・3 の依頼の記録、作るものの決定の承認の受領証）が 1 件も無い。
  // この会話で人に聞く前に書いた物かもしれないので、印を残す（普通の 2 件目からの依頼と、組の無い案件では、欄を足さない）。
  if (!existing.format3Set || await hasSetOrigin(root)) return existing;
  // Git の記録（作成の時の 1 回だけ読む。点検と hook の中では読まない）: counted: true の時、uncommitted は未追跡か HEAD から変わった文書、
  // committed は追跡済みで変わっていない文書の数、ignored は追跡済みでも未追跡・変更ありでもない文書（無視の対象）。数えられない時は counted: false。
  let git = { counted: false, reason: "not-read" };
  if (typeof readGit === "function") {
    try { git = await readGit(root, documents, [REQUIREMENTS_DIRECTORY, PLAN_DIRECTORY, ...FEATURE_DESIGN_DIRECTORIES]); } catch { git = { counted: false, reason: "error" }; }
  }
  return { ...existing, unowned: true, git };
}

// 要件の正本の組を作った・認めた記録があるか（段 2・3 の依頼の記録が 1 件でもある、か、作るものの決定の承認の受領証が 1 件でもある）。
const PRODUCT_INTENT_RECEIPT = "product-intent.json";
async function hasSetOrigin(root) {
  for (const id of await intakeIds(root)) {
    const manifest = await readManifest(root, id);
    if (manifest?.tier === 2 || manifest?.tier === 3) return true;
  }
  let sessions;
  try { sessions = (await readdir(pathInside(root, "work/approvals"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
  catch { return false; }
  for (const session of sessions) {
    try { if ((await readdir(pathInside(root, `work/approvals/${session}`))).includes(PRODUCT_INTENT_RECEIPT)) return true; } catch { /* 読めないフォルダーは数えない */ }
  }
  return false;
}

// 依頼の記録の「作成の時に既にあった文書」を読む。欄が無い・形が合わない時は known: false
// （作成の前からあったかを決められないので、前からある文書を止めない側に倒す。その依頼の名前・題の文書は、欄が無くても見る）。
// unowned は出どころの分からない組の印、recorded は作成の時にあった文書の全部、suspects はそのうち作成の時に Git で未追跡か変更ありだった物
// （印がある時だけ）。paths（前からある物として失敗にしない文書）には suspects を入れない。
// unconfirmed は、前からある正本と確かめられなかった文書（知らせの本数に数える）: Git で数えられなかった時は全部、数えられた時は
// suspects と無視の対象（ignored。失敗にはしない）。commit 済みで変わっていなかった文書は入れない。
function existingAtCreate(manifest) {
  const existing = manifest?.briefStage?.existing;
  if (!existing || typeof existing !== "object" || Array.isArray(existing) || typeof existing.format3Set !== "boolean" || !Array.isArray(existing.documents)) {
    return { known: false, format3Set: false, paths: new Set(), unowned: false, recorded: new Set(), suspects: new Set(), unconfirmed: new Set() };
  }
  const recorded = existing.documents.filter((path) => typeof path === "string").map(fold);
  const unowned = existing.unowned === true;
  const git = unowned && existing.git?.counted === true ? existing.git : null;
  const list = (value) => (Array.isArray(value) ? value.filter((path) => typeof path === "string").map(fold) : []);
  const suspects = new Set(git ? list(git.uncommitted) : []);
  const unconfirmed = new Set(!unowned ? [] : git ? [...suspects, ...list(git.ignored)] : recorded);
  return { known: true, format3Set: existing.format3Set, paths: new Set(recorded.filter((path) => !suspects.has(path))), unowned, recorded: new Set(recorded), suspects, unconfirmed };
}

/**
 * 依頼の記録の作成の時の欄から、出どころの分からない組の要件の文書（要件の正本の組の下）のうち、前からある正本と確かめられなかった物の数を数える
 * （intake create の出力が使う）。印が無ければ null。Git で数えられた時は、commit 済みで変わっていなかった物を数えない（0 本になり得る）。
 */
export function unownedRequirementCount(existing) {
  if (existing?.unowned !== true || !Array.isArray(existing.documents)) return null;
  const { unconfirmed } = existingAtCreate({ briefStage: { existing } });
  return existing.documents.filter((path) => typeof path === "string" && path.startsWith(`${REQUIREMENTS_DIRECTORY}/`) && unconfirmed.has(fold(path))).length;
}

/**
 * 依頼の記録を、骨子の合意の前の物（before）とほかの物（others）に分ける（書かない）。
 * first は製品の 1 件目か: 要件の正本の組を作ってよい段 2・3 の依頼がほかに 1 件も無く、最初に作った骨子の合意の前の依頼（before の先頭。
 * 依頼の ID は作成の時刻で始まる）の作成の時に、形 3 の組が無かった。「組を作ってよい依頼の記録が無い」だけでは 1 件目にしない
 * （手で作った組・見本から写した組・依頼の記録が消えた案件の組は、この依頼が先に書いた物ではない）。作成の時の記録が無い・読めない時も 1 件目にしない。
 * alone は、製品の 1 件目で、依頼の記録が骨子の合意の前の物だけか。before の要素の existing は existingAtCreate の結果。
 */
async function intakeSides(root) {
  const before = [], others = [];
  for (const id of await intakeIds(root)) {
    const manifest = await readManifest(root, id);
    if (!manifest || typeof manifest !== "object" || manifest.id !== id) continue;
    if (!hasBriefLedger(manifest)) { others.push(manifest); continue; }
    if (typeof manifest.sessionId !== "string") continue;
    const state = await briefState(root, manifest);
    if (state.canWriteDocuments) others.push(manifest);
    else before.push({ id, title: String(manifest.title ?? ""), sessionId: manifest.sessionId, tier: manifest.tier ?? null,
      name: typeof manifest.briefStage?.name === "string" ? manifest.briefStage.name : null, manifest, state, existing: existingAtCreate(manifest) });
  }
  const paths = new Set(others.flatMap((manifest) => [manifest.artifacts?.requirementPath, manifest.artifacts?.planPath, ...(Array.isArray(manifest.createdDocuments) ? manifest.createdDocuments : [])])
    .filter((path) => typeof path === "string").map(fold));
  const titles = new Set(others.map((manifest) => String(manifest.title ?? "")).filter(Boolean));
  const origin = before[0]?.existing;
  const first = !others.some((manifest) => manifest.tier === 2 || manifest.tier === 3) && Boolean(origin?.known) && !origin.format3Set;
  return { before, others, paths, titles, first, alone: first && others.length === 0 };
}

// 依頼の名前の文書の名前（直下の文書の名前と比べる。大文字小文字は区別しない）。
function ownDocumentNames(entry) {
  const legacy = Array.isArray(entry.manifest.briefStage?.legacyNames) ? entry.manifest.briefStage.legacyNames.filter((name) => typeof name === "string" && name) : [];
  return new Set([...(entry.name ? [`10-${entry.name}.md`, `${entry.name}-要件定義.md`, `${entry.name}.md`] : []), ...legacy.map((name) => `${name}.md`)].map(fold));
}

/**
 * まとまり（題）が、骨子の合意の前の依頼の物か（requirements new の断り）。そうならその依頼（briefIntakes の要素の形）、違えば null。
 * 製品の 1 件目の時は、どのまとまりも骨子の合意の前の依頼の物として扱う（要件の正本の組を作ってよい依頼がまだ無い）。
 * 前からある形 3 の組に足した依頼は製品の 1 件目ではないので、前からあるまとまりは断らない（intakeSides の first）。
 */
export async function intakeBeforeBriefForUnit(root, unit) {
  const sides = await intakeSides(root);
  if (!sides.before.length) return null;
  const wanted = String(unit ?? "").trim();
  const own = sides.titles.has(wanted) ? null : sides.before.find((entry) => entry.title.trim() === wanted);
  return own ?? (sides.first ? sides.before[0] : null);
}

/**
 * 設計の文書を作ってよいか（design new の断り）。作業記録の依頼か、ID のまとまり（units。全部が骨子の合意の前の依頼の題の時）が
 * 骨子の合意の前なら、その依頼。製品の 1 件目の時は最初の依頼。作ってよければ null。
 */
export async function intakeBeforeBriefForDesign(root, { session, units = [] } = {}) {
  const sides = await intakeSides(root);
  if (!sides.before.length) return null;
  const bySession = typeof session === "string" ? sides.before.find((entry) => entry.sessionId === session) : null;
  if (bySession) return bySession;
  const byUnit = units.length ? units.map((unit) => (sides.titles.has(unit) ? null : sides.before.find((entry) => entry.title.trim() === String(unit).trim()))) : [];
  if (byUnit.length && byUnit.every(Boolean)) return byUnit[0];
  return sides.first ? sides.before[0] : null;
}

/**
 * 骨子の合意の前に書かれた文書を探す（書かない。点検 requirements check と会話の終わりの点検が使う）。
 * 骨子の合意の前の依頼が無い案件（前の依頼だけ・形 2 の案件・段 1 の依頼だけ）では、置き場を読まずに空を返す。
 * until（performance.now() の時刻）を過ぎたら読むのをやめ、timedOut: true で、そこまでに見つけた物を返す。
 * @returns {Promise<{ errors: { code: string, document: string|null, line: null, id: null, path: string, intake: string, detail: string }[],
 *   intakes: { id: string, title: string, sessionId: string, next: string }[], first: boolean, timedOut: boolean }>}
 *   errors の document は要件の正本の組のフォルダーからの相対パス（組の外の文書は null。path が案件の根からの相対パス）。
 *   intakes は骨子の合意の前の依頼と次の手（文書が書かれていなくても返す）。first は製品の 1 件目か。
 */
export async function writtenBeforeBrief(root, { until = Infinity } = {}) {
  const sides = await intakeSides(root);
  const intakes = sides.before.map((entry) => ({ id: entry.id, title: cleanInline(entry.title), sessionId: entry.sessionId, next: beforeBriefNextStep(entry) }));
  if (!sides.before.length) return { errors: [], intakes, first: false, timedOut: false };
  const errors = [];
  const label = (entry) => `依頼 ${entry.id}「${cleanInline(entry.title)}」`;
  // その依頼の作成の時に既にあった文書は、その依頼が書いた物ではないので失敗にしない（依頼の記録の briefStage.existing）。
  // 足した時は true（その依頼の作成の時に既にあった文書は足さずに false）。
  const flagged = new Set();
  const add = (entry, path, why) => {
    if (entry.existing.paths.has(fold(path))) return false;
    flagged.add(fold(path));
    errors.push({
      code: WRITTEN_BEFORE_BRIEF_CODE, document: path.startsWith(`${REQUIREMENTS_DIRECTORY}/`) ? path.slice(REQUIREMENTS_DIRECTORY.length + 1) : null, line: null, id: null, path, intake: entry.id,
      detail: `骨子の合意の前に書かれた文書（${path}）: ${why}。${label(entry)} は骨子の合意と展開（intake expand）の前で、要件の正本の組・設計の文書・実行計画はまだ書かない。この文書は消すか置き場の外へ移す`,
    });
    return true;
  };
  const firstWhy = "要件の正本の組を作ってよい依頼がまだ無い（どの依頼も骨子の合意の前）";
  // 出どころの分からない組（作成の時に既にあった、組を作った依頼の記録も承認も無い文書）。今も置き場にある要件の文書（inSet）のうち、
  // 前からある正本と確かめられなかった物を数え（Git で数えられなかった時は全部。数えられた時は未追跡・変更あり・無視の対象）、
  // 作成の時に Git で未追跡か変更ありだった物は失敗にする（Git は作成の時に読んだ記録だけを使い、ここでは読まない）。
  const loose = sides.before.find((entry) => entry.existing.unowned) ?? null;
  let looseCount = 0;
  let loosePresent = 0;
  const seen = (path, inSet) => {
    if (!loose || !loose.existing.recorded.has(fold(path))) return;
    if (inSet) loosePresent += 1;
    if (inSet && loose.existing.unconfirmed.has(fold(path))) looseCount += 1;
    if (loose.existing.suspects.has(fold(path)) && !flagged.has(fold(path))) {
      add(loose, path, "依頼を作った時に、組を作った依頼の記録も作るものの決定の承認も無く、Git で未追跡か変更ありだった（人に聞く前に書いた物の手掛かり。前からある正本を直しただけの時は、そのままにして人に確かめる）");
    }
  };
  // unowned は、出どころの分からない組の要件の文書が今も置き場にある時だけ返す（依頼と本数。知らせと次の手に使う）。
  // count は前からある正本と確かめられなかった文書の数で、0 本の時（残っている物が全部 commit 済みだった）は弱い知らせだけになる。
  const done = (timedOut) => ({ errors, intakes, first: sides.first, timedOut, ...(loose && loosePresent ? { unowned: { intake: loose.id, count: looseCount } } : {}) });
  const ownNames = new Map(sides.before.map((entry) => [entry.id, ownDocumentNames(entry)]));
  const ownerByTitle = (title) => (title && !sides.titles.has(title) ? sides.before.find((entry) => entry.title.trim() === title) ?? null : null);

  // (1)(2) 要件の正本の組の直下。
  const top = await readHeads(root, REQUIREMENTS_DIRECTORY, await markdownNames(root, REQUIREMENTS_DIRECTORY), until);
  if (top === null) return done(true);
  const unitTitles = new Map(); // 骨子の合意の前の依頼の物と決まったまとまりの文書の題 → 依頼
  for (const { name, text } of top) {
    const path = `${REQUIREMENTS_DIRECTORY}/${name}`;
    if (sides.paths.has(fold(path))) continue;
    const format3 = documentFormat(text) === 3;
    const heading = firstHeading(text);
    const named = sides.before.find((entry) => ownNames.get(entry.id).has(fold(name)));
    const titled = !named && format3 && frontMatterValue(text, "part") === "まとまり" ? ownerByTitle(heading) : null;
    const owner = named ?? titled;
    if (owner && heading) unitTitles.set(heading, owner);
    const owned = owner ? add(owner, path, named ? "この依頼の名前の文書" : "題がこの依頼の題のまとまりの文書") : false;
    if (!owned && sides.first && format3) add(sides.before[0], path, firstWhy);
    seen(path, true);
  }
  // (1)(2) 要求の文書。
  const requirementDirectory = `${REQUIREMENTS_DIRECTORY}/${REQUIREMENT_DOCUMENTS}`;
  const requirements = await readHeads(root, requirementDirectory, await markdownNames(root, requirementDirectory), until);
  if (requirements === null) return done(true);
  for (const { name, text } of requirements) {
    const path = `${requirementDirectory}/${name}`;
    if (sides.paths.has(fold(path))) continue;
    const unit = frontMatterValue(text, "まとまり")?.trim() || null;
    const owner = unit ? unitTitles.get(unit) ?? ownerByTitle(unit) : null;
    const owned = owner ? add(owner, path, `まとまり「${cleanInline(unit)}」の要求の文書`) : false;
    if (!owned && sides.first) add(sides.before[0], path, firstWhy);
    seen(path, true);
  }
  // (3) 実行計画と設計の文書。
  for (const name of await markdownNames(root, PLAN_DIRECTORY)) {
    const path = `${PLAN_DIRECTORY}/${name}`;
    const owner = sides.paths.has(fold(path)) ? null : sides.before.find((entry) => entry.name && fold(name) === fold(`${entry.name}-実行計画.md`));
    if (owner) add(owner, path, "この依頼の名前の実行計画");
    if (!sides.paths.has(fold(path))) seen(path, false);
  }
  for (const directory of FEATURE_DESIGN_DIRECTORIES) {
    if (performance.now() >= until) return done(true);
    for (const name of await markdownNames(root, directory)) {
      const path = `${directory}/${name}`;
      if (sides.paths.has(fold(path))) continue;
      const named = sides.before.find((entry) => entry.name && fold(name).startsWith(fold(`${entry.name}-`)));
      if (named) add(named, path, "この依頼の名前の設計の文書");
      else if (sides.alone && PER_ID_DESIGN_NAME.test(name)) add(sides.before[0], path, "ID ごとの設計の文書・テスト仕様は要件の承認の後に作る物で、承認できる依頼がまだ無い");
      seen(path, false);
    }
  }
  return done(false);
}

/** 人に聞く項目の断りの文（合意の頁を作らない時）。 */
export function briefMissingError(manifest, status) {
  const list = status.missingRequired.map((item) => `${item.id} ${item.label}（${item.hint}）`).join("、");
  return new Error([
    `骨子の合意の頁を作れません: ${status.missingRequired.map((item) => item.label).join("・")} に、人の言葉（--via chat）も資料の出どころ（--via agent --source）もありません。`,
    `人に聞く項目: ${list}`,
    withIds(`次の手: ${BRIEF_STEPS.ask}。${BRIEF_STEPS.record}。その後に頁を作り直してください。`, manifest),
  ].join("\n"));
}

/** 整理した骨子（outline）が無い・足りない時の断りの印（error.code）。 */
export const BRIEF_OUTLINE_MISSING_CODE = "brief-outline-missing";
/** 整理した骨子（outline）が無い・足りない時の断りの文（合意の頁を作らない。人の言葉の写しだけの頁は作らない）。 */
export function briefOutlineError(manifest, problems) {
  // 整理した骨子はあるが、直す所（形・根拠との食い違い・言い直していない未決の行）が残る時は、「ありません」と言わない。
  const recorded = briefOutlineState(manifest).present;
  return Object.assign(new Error([
    recorded ? "骨子の合意の頁を作れません: 整理した骨子（outline。AI が「こう受け取った」をまとめた文）に直す所があります。"
      : "骨子の合意の頁を作れません: 整理した骨子（outline。AI が「こう受け取った」をまとめた文）がありません。人の言葉の写しだけの頁は作りません。",
    `足りない物: ${problems.join("／")}`,
    withIds(`次の手: ${BRIEF_STEPS.outline}。その後に頁を作り直してください。`, manifest),
  ].join("\n")), { code: BRIEF_OUTLINE_MISSING_CODE });
}

// ---- 骨子の 1 枚の中身（整理した文と根拠を分ける） ----

/** 頁の項目の種類ごとの短い名前（答えの文の行の先頭に付く。道具が決める）。 */
const SHEET_NAMES = Object.freeze({ "S-01": "ひとこと", "B-02": "使われ方", "S-02": "あら絵", "B-03": "範囲", "B-01": "目的", "B-05": "成功の姿", "B-06": "言葉の意味", "B-04": "データ", "B-07": "前提" });
const LEDGER_ASSUMPTION_WHY = "置いた理由の記録なし（骨子の台帳に AI の補いとして記録された行）";

// 根拠の 1 行（頁の「根拠」の欄に出す文）。人の言葉は引用、資料はパス。
function evidenceOf(row) {
  const kind = rowProvenance(row);
  const key = row.key ? `${cleanInline(row.key)}: ` : "";
  const ask = row.unknown === true && row.ask ? `（聞く相手: ${cleanInline(row.ask)}）` : "";
  if (kind === "human") {
    const quote = cleanInline(row.quote);
    const text = row.answerSource === "assistant" ? `${key}AI が見せた案「${cleanInline(row.answer)}」への了承「${quote}」` : `${key}「${quote}」${ask}`;
    return { kind, text, unknown: row.unknown === true };
  }
  return { kind, text: `${key}資料 ${cleanInline(row.source)}（${cleanInline(row.answer)}）${ask}`, unknown: row.unknown === true };
}

const sameUnknownKey = (left, right) => cleanInline(left ?? "") === cleanInline(right ?? "");

/**
 * 整理した骨子の open（まだ決まっていないこと）の item・key が、台帳の「分からない」の行（か、行の無いデータ・成功の姿）に当たるかを確かめる（書かない）。
 * 当たらない物を、どこが違うかを言う文で返す（空なら合っている）。intake brief outline（記録する時）と骨子の 1 枚（briefSheet）が同じ確かめを使う。
 * @param {object} outline  形を確かめた整理した骨子（normalizeOutline の outline）
 * @param {ReturnType<typeof briefStatus>} status
 */
export function outlineOpenProblems(outline, status) {
  const problems = [];
  const known = status.unknowns.map((entry) => `${entry.item}${entry.key ? `（key "${entry.key}"）` : ""}`);
  (outline?.open ?? []).forEach((entry, index) => {
    if (!entry.item) return;
    const definition = BRIEF_ITEMS.find((item) => item.id === entry.item);
    const where = `open[${index}]`;
    if (definition?.multiple && !entry.key) { problems.push(`${where}: ${entry.item} ${definition.label} は行を複数持つ項目なので、言い直す行を key（台帳の行の語・題）でも示します`); return; }
    if (definition && !definition.multiple && entry.key) { problems.push(`${where}: ${entry.item} ${definition.label} は 1 行だけの項目なので、key は書きません`); return; }
    if (status.unknowns.some((unknown) => unknown.item === entry.item && sameUnknownKey(unknown.key, entry.key))) return;
    problems.push(`${where}: item "${entry.item}"${entry.key ? `・key "${entry.key}"` : ""} に当たる「分からない」の行が、骨子の台帳にありません（今の台帳の「分からない」: ${known.length ? known.join("、") : "無し"}）。`
      + "item は、台帳に「分からない」と記録した事を言い直す時だけ付けます（台帳に無い未決は、item を付けずに書く）");
  });
  return problems;
}

/** 道具が出す未決の行の文（台帳の「分からない」の行と、記録の無いデータ・成功の姿）。整理した骨子の open が言い直すので、頁には出ない（言い直しが要る行の一覧と断りの文に使う）。 */
const toolOpenText = (entry) => `${entry.name}${entry.text === "記録なし" ? "（まだ聞いていない）" : "（あなたの答え: 分からない）"}`;

/**
 * 道具が出す未決の行（台帳の「分からない」の行と、記録の無いデータ・成功の姿）のうち、整理した骨子の open が item（行が複数の項目は key も）を付けて
 * 言い直していない物（書かない）。1 件でもあれば、骨子の 1 枚は作らない（道具の行と AI の行で、同じ事が 2 行・同じ問いが 2 問にならないように、
 * 道具の行は必ず AI が人の読める文に言い直す）。整理した骨子が無い時は、道具の行の全部。
 * @param {object|null} outline  形を確かめた整理した骨子（無ければ null）
 * @param {ReturnType<typeof briefStatus>} status
 * @returns {{ item: string, key?: string, toolText: string, ask: string|null, add: string }[]}  add は、open に足す 1 件の形（JSON の文）
 */
export function unrestatedUnknowns(outline, status) {
  const restated = (entry) => (outline?.open ?? []).some((item) => item.item === entry.item && sameUnknownKey(item.key, entry.key));
  return status.unknowns.filter((entry) => !restated(entry)).map((entry) => ({
    item: entry.item, ...(entry.key ? { key: entry.key } : {}), toolText: toolOpenText(entry), ask: entry.ask ?? null,
    add: `{ "item": "${entry.item}", ${entry.key ? `"key": ${JSON.stringify(entry.key)}, ` : ""}"text": "何が決まっていないか", "ask": "誰に聞くか" }`,
  }));
}

/**
 * 骨子の 1 枚の中身（書かない・投げない）。整理した骨子（outline。AI の文）と台帳の行（根拠。人の言葉・資料）を分けて組む。
 * - problems: 頁を作れない理由（outline が無い・形が違う・項目の整理した文と根拠が合わない）。空なら頁を作れる。
 * - items: 答える項目（頁の並びの順。board の判断の頁と、会話に貼る答えの文が同じ項目で動く）。
 *     S-01 ひとこと・B-02 使われ方・S-02 あら絵（ある時だけ）・B-03 範囲・項目ごとの受け取り（B-01・B-05・B-06・B-04・B-07 のうち根拠のある物）・
 *     A-01…（AI が置いた仮定。outline の assumptions と、台帳の「AI の補い」の行）・C-01…（気になった点。選ぶ項目）
 *     確かめる項目は { id, kind: "check", name, label, facts }、選ぶ項目は { id, kind: "choice", name, label, facts, choices: [{ value, label, effect?, ask }] }。
 * - AI の仮定は、人の言葉の根拠と同じ節に置かない（台帳の「AI の補い」の行は、どの項目の物でも仮定の節に出す）。
 */
export function briefSheet(manifest, status = briefStatus(manifest)) {
  const state = briefOutlineState(manifest);
  if (!state.present) return { problems: ["整理した骨子（outline）がまだ記録されていない"], items: [] };
  if (!state.outline) return { problems: state.problems, items: [] };
  const outline = state.outline;
  const problems = [];
  const raw = (id) => briefRows(manifest, id);
  const evidence = (id) => raw(id).filter((row) => rowProvenance(row) !== "agent").map(evidenceOf);
  const evidenceFacts = (list) => list.map((entry) => `根拠（${entry.kind === "human" ? "あなたの言葉" : "資料"}）: ${entry.text}`);

  // 項目ごとの受け取り（整理した文と根拠の組）。
  const received = [];
  for (const id of OUTLINE_ITEM_IDS) {
    const label = BRIEF_ITEMS.find((item) => item.id === id).label;
    const rows = evidence(id);
    const text = outline.items?.[id] ?? null;
    if (rows.some((row) => !row.unknown) && !text) problems.push(`${id} ${label} に根拠（人の言葉・資料）の行があるのに、整理した文が無い（outline の items に "${id}" を足す）`);
    if (text && !rows.length) problems.push(`${id} ${label} の整理した文に、根拠（人の言葉・資料）の行が台帳に無い（根拠を intake brief set で記録するか、人が言っていない事なら assumptions へ移す）`);
    if (text && rows.length) received.push({ id, label, name: SHEET_NAMES[id], text, evidence: rows });
  }

  // AI が置いた仮定: outline の assumptions と、台帳の「AI の補い」の行（「分からない」の行は未決の節に出すので除く）。
  const assumptions = (outline.assumptions ?? []).map((entry) => ({ text: entry.text, why: entry.why, from: "outline" }));
  for (const item of BRIEF_ITEMS) {
    for (const row of raw(item.id)) {
      if (rowProvenance(row) !== "agent" || row.unknown === true) continue;
      assumptions.push({ text: `${item.label}${row.key ? `「${cleanInline(row.key)}」` : ""}: ${cleanInline(row.answer)}`, why: LEDGER_ASSUMPTION_WHY, from: "ledger" });
    }
  }
  // 項目の名前は、頁の答えの文（1 行。項目の区切りは「 ｜ 」）の行の先頭に入る。台帳の行から作る名前に区切りの字（｜）があれば「|」に置き換える
  // （整理した骨子の仮定の text・気になった点の question の「｜」は、形の検査が断っている）。
  assumptions.forEach((entry, index) => { entry.id = assumptionId(index); entry.name = briefReplySafe(shortName(entry.text)); });
  const concerns = (outline.concerns ?? []).map((entry, index) => ({ id: concernId(index), name: briefReplySafe(shortName(entry.question)), question: entry.question, note: entry.note ?? null, aspect: entry.aspect ?? null, choices: concernChoices(entry) }));

  // まだ決まっていないこと: 台帳の「分からない」の行・行の無いデータと成功の姿と、outline の open。
  // 道具が出す未決の行（台帳の「分からない」の行と、行の無いデータ・成功の姿）は、outline の open が item（と key）を付けて、人の読める文に言い直す。
  // 頁には、道具の行の代わりにその文を出す（同じ事を 2 行にしない。聞く相手は、open に ask があればそれ、無ければ台帳の行の物）。
  // 言い直していない行がある時と、当たる行が台帳に無い item・key がある時は、頁を作れない理由にする（1 行ずつ、何をすればよいかを言う）。
  problems.push(...outlineOpenProblems(outline, status));
  for (const entry of unrestatedUnknowns(outline, status)) {
    problems.push(`未決の行「${entry.toolText}」を、整理した骨子の open で言い直していません。open に ${entry.add} を足してください（道具が出す未決の行は、必ず open で言い直す。item を付けずに同じ事を書くと、同じ問いが 2 回出る）`);
  }
  const restated = (entry) => (outline.open ?? []).find((item) => item.item === entry.item && sameUnknownKey(item.key, entry.key)) ?? null;
  const open = [
    ...status.unknowns.map((entry) => {
      const said = restated(entry);
      const base = { item: entry.item, ...(entry.key ? { key: entry.key } : {}) };
      return said ? { text: said.text, ask: said.ask ?? entry.ask ?? null, from: "outline", restates: true, ...base }
        : { text: toolOpenText(entry), ask: entry.ask ?? null, from: "ledger", ...base };
    }),
    ...(outline.open ?? []).filter((entry) => !entry.item).map((entry) => ({ text: entry.text, ask: entry.ask ?? null, from: "outline" })),
  ];

  // 誰に確かめるか: 4 つの事ごとに、答える人を人が選ぶ。AI の仮の割り当て（outline の askTo.assign。無ければ依頼した人）を、頁で先に選んでおく。
  problems.push(...outlineAskProblems(outline, manifest));
  const askOptions = askChoices(outline);
  const ask = OUTLINE_ASK_TOPICS.map((topic) => {
    const assigned = outline.askTo?.assign?.[topic.key] ?? null;
    const preset = (assigned ? askOptions.find((choice) => choice.who === "named" && choice.label === assigned) : null) ?? askOptions[0];
    return { id: topic.id, key: topic.key, name: topic.name, detail: topic.detail, choices: askOptions, preset: preset.value, presetLabel: preset.label };
  });

  const flowEvidence = evidence("B-02");
  const scopeEvidence = evidence("B-03");
  const flowLine = (key) => `${OUTLINE_FLOW_LABELS[key]}: ${outline.flow[key].replaceAll("\n", "・")}`;
  const items = [
    { id: "S-01", kind: "check", name: SHEET_NAMES["S-01"], label: "ひとことで言うと（AI の整理）は合っている", facts: [`AI の整理: ${outline.headline}`] },
    { id: "B-02", kind: "check", name: SHEET_NAMES["B-02"], label: "使われ方（誰が → いつ → 何を見て → 何を決める）は合っている", facts: [...OUTLINE_FLOW_KEYS.map(flowLine), ...evidenceFacts(flowEvidence)] },
    ...(outline.sketch ? [{ id: "S-02", kind: "check", name: SHEET_NAMES["S-02"], label: "画面のあら絵（話を合わせるための絵で、画面の設計ではない）はこういう物でよい",
      facts: [`${outline.sketch.caption ? `${outline.sketch.caption}　` : ""}※数字は架空`, `列: ${outline.sketch.columns.join("｜")}`, ...outline.sketch.rows.map((row) => `行: ${row.join("｜")}`), ...(outline.sketch.note ? [outline.sketch.note] : [])] }] : []),
    { id: "B-03", kind: "check", name: SHEET_NAMES["B-03"], label: "今回やること・やらないことは合っている",
      facts: [`やること: ${outline.scope.in.join("、")}`, `やらないこと: ${outline.scope.out.length ? outline.scope.out.join("、") : "（書かれていない）"}`,
        ...(Array.isArray(outline.writes) ? [`${OUTLINE_WRITES_LABEL}: ${outline.writes.length ? outline.writes.join("、") : OUTLINE_WRITES_NONE}`] : []), ...evidenceFacts(scopeEvidence)] },
    ...received.map((entry) => ({ id: entry.id, kind: "check", name: entry.name, label: `${entry.label}の AI の受け取りは合っている`, facts: [`AI の受け取り: ${entry.text}`, ...evidenceFacts(entry.evidence)] })),
    ...assumptions.map((entry) => ({ id: entry.id, kind: "check", name: entry.name, label: `AI が置いた仮定（あなたは言っていません）: ${entry.text}`, facts: [`なぜ置いたか: ${entry.why}`] })),
    ...concerns.map((entry) => ({ id: entry.id, kind: "choice", name: entry.name, label: `AI が気になった点（ここを決めると、作る物が変わります）: ${entry.question}`,
      facts: [...(entry.note ? [entry.note] : []), ...entry.choices.filter((choice) => choice.effect).map((choice) => `「${choice.label}」を選ぶと: ${choice.effect}`)], choices: entry.choices })),
    // ask: true は「誰に確かめるか」の項目（preset は、頁が先に選んでおく選択肢の値。other の選択肢は、名前を書いた時だけ答えになる）。
    ...ask.map((entry) => ({ id: entry.id, kind: "choice", ask: true, name: entry.name, label: `誰に確かめるか: ${entry.name}`,
      facts: [`先に選んである人: ${entry.presetLabel}`], choices: entry.choices.map((choice) => ({ value: choice.value, label: choice.label, ...(choice.other ? { other: true } : {}) })), preset: entry.preset })),
  ];
  const title = cleanInline(manifest.title);
  return { problems, title, summary: cleanInline(manifest.summary), ui: manifest?.capabilities?.ui !== false, outline, headline: outline.headline, flow: outline.flow, flowEvidence, sketch: outline.sketch ?? null, scope: outline.scope, scopeEvidence,
    received, assumptions, concerns, open, ask, items,
    // このアプリでの登録・変更（整理した骨子に writes がある時だけ。空は「見るだけ」）。
    ...(Array.isArray(outline.writes) ? { writes: outline.writes } : {}),
    // 成功の姿をまだ聞いていない時（台帳に行が無い）の、書いて答える欄（空でもよい。答える項目 items には入れない: ○× も選択肢も無く、合意を止めない）。
    success: status.unknowns.some((entry) => entry.item === BRIEF_SUCCESS_ITEM.id && entry.text === "記録なし") ? BRIEF_SUCCESS_ITEM : null };
}

/** 成功の姿の、書いて答える欄（答えの文では「B-05 成功の姿: 文」の 1 行。空の時は行が無い）と、文の上限、受領証に残す出どころの文。 */
export const BRIEF_SUCCESS_ITEM = Object.freeze({ id: "B-05", kind: "text", name: SHEET_NAMES["B-05"] });
export const BRIEF_SUCCESS_LIMIT = 400;
export const BRIEF_SUCCESS_WRITTEN = "人が骨子の 1 枚に書いた";

/** 答える人の表・未決の「答える人」に書く、依頼した人の呼び名。 */
export const ASK_REQUESTER = "依頼した人";
/** 「誰に確かめるか」の答えの出どころ（人が頁か会話で選んだ・答えを省いたので道具の既定）。 */
export const ASK_CHOSEN = Object.freeze({ human: "人が選んだ", default: "道具の既定（答えを省いた）" });

/**
 * 整理した骨子の askTo の名前のうち、台帳の人の言葉（引用）にも資料の行（資料の名前と中身）にも字面で出ていない物（1 件ずつ、断る文）。
 * AI が名前を作るのを断る（空白の違いは見ない）。台帳に無い人は、頁で人が「ほかの人」に名前を書く。
 */
export function outlineAskProblems(outline, manifest) {
  const people = Array.isArray(outline?.askTo?.people) ? outline.askTo.people : [];
  if (!people.length) return [];
  const bare = (text) => String(text ?? "").replace(/[\s　]+/gu, "");
  const texts = BRIEF_ITEMS.flatMap((item) => briefRows(manifest, item.id)).flatMap((row) => {
    const kind = rowProvenance(row);
    return kind === "agent" ? [] : kind === "human" ? [row.quote] : [row.answer, row.source];
  }).map(bare).filter(Boolean);
  return people.filter((name) => !texts.some((text) => text.includes(bare(name))))
    .map((name) => `askTo.people の「${name}」は、台帳の人の言葉にも資料の行にも出ていません（会話か資料に出た人・役職の名前だけを書けます。AI が名前を作ってはいけません。出ていない人は、人が頁の「ほかの人」に書きます）`);
}

/** 「誰に確かめるか」の答えを省けるか（AI の仮の割り当てが 1 つも無く、4 つとも依頼した人が先に選ばれている時だけ）。 */
export function briefAskOmittable(sheet) {
  return (sheet?.ask ?? []).every((entry) => entry.preset === entry.choices[0].value);
}

/**
 * 「誰に確かめるか」の 4 つの事の答え（項目ごとの答え checks から）。答えの無い事は、依頼した人（道具の既定）。
 * 「分からない」は依頼した人に確かめる（kind: unknown）。「ほかの人」は、補足に書かれた名前（名前が無ければ投げる）。
 * @returns {{ id: string, topic: string, who: string, kind: 'requester'|'named'|'other'|'unknown', chosen: string }[]}
 */
/**
 * 骨子の 1 枚で、依頼した人が見て合意した・自分で書いた「聞く相手」（純粋な関数）。展開が未決の答える人にし、答える人の表に足す。
 * - open: 合意した骨子の「まだ決まっていないこと」の聞く相手（ask）が、骨子の聞く人の一覧（askTo.people）か「誰に確かめるか」で選ばれた人の時。
 * - notes: 受領証の気になった点の補足（人が書いた文）で、その人たちのうち 1 人だけを名指しした時（named が名指しを読む）。
 * 2 人以上・一覧に無い名前・名前が無い時は入れない（知らない名前を答える人にしない）。
 * @param {object} outline 合意した骨子  @param {object[]} checks 受領証の項目ごとの答え  @param {string[]} chosen 「誰に確かめるか」で選ばれた人
 * @param {(note: string, names: string[]) => string[]} named
 * @returns {{ names: string[], open: Map<string, string>, notes: Map<string, string> }} open は ask の名前、notes は項目の ID → 名前
 */
export function briefAgreedAnswerers(outline, checks, chosen, named) {
  const listed = [...new Set([...(Array.isArray(outline?.askTo?.people) ? outline.askTo.people : []), ...(Array.isArray(chosen) ? chosen : [])].map((name) => cleanInline(String(name ?? ""))).filter((name) => name && name !== ASK_REQUESTER))];
  const open = new Map(), notes = new Map();
  for (const entry of Array.isArray(outline?.open) ? outline.open : []) { const ask = cleanInline(String(entry?.ask ?? "")); if (listed.includes(ask)) open.set(ask, ask); }
  for (const check of Array.isArray(checks) ? checks : []) {
    if (typeof check?.id !== "string" || !check.id.startsWith("C-") || !check.note) continue;
    const found = named(cleanInline(String(check.note)), listed);
    if (found.length === 1) notes.set(check.id, found[0]);
  }
  return { names: [...new Set([...open.values(), ...notes.values()])], open, notes };
}

export function briefAskAnswers(sheet, checks) {
  const byId = new Map((Array.isArray(checks) ? checks : []).map((check) => [check?.id, check]));
  return (sheet?.ask ?? []).map((entry) => {
    const check = byId.get(entry.id) ?? null;
    const choice = check ? entry.choices.find((item) => item.value === check.answer) : entry.choices[0];
    if (!choice) throw new Error(`誰に確かめるか（${entry.name}）の答えが、頁の選択肢のどれでもありません。`);
    const written = [...cleanInline(String(check?.note ?? "")).replaceAll("|", "／")].slice(0, OUTLINE_ASK_NAME_LIMIT).join("").trim();
    if (choice.who === "other" && !written) throw new Error(`誰に確かめるか（${entry.name}）で「${choice.label}」が選ばれていますが、名前がありません。`);
    const who = choice.who === "named" ? choice.label : choice.who === "other" ? written : ASK_REQUESTER;
    // 「ほかの人」に依頼した人の呼び名を書いた時は、依頼した人として扱う（答える人の表に同じ呼び名を 2 行にしない）。
    const kind = choice.who === "other" && who === ASK_REQUESTER ? "requester" : choice.who;
    return { id: entry.id, topic: entry.name, who, kind, chosen: check ? ASK_CHOSEN.human : ASK_CHOSEN.default };
  });
}

/**
 * 骨子の 1 枚の答える項目 1 つの、中身の指紋（sha256）。頁でその項目に出る中身（名前・確かめる文・事実の行・選択肢）から作る。
 * 見せ直す時に、前の頁と中身が同じ項目かを見分けるのに使う（同じ指紋の項目だけ、前の答えを先に選ぶ）。
 */
export function briefItemFingerprint(item) {
  return sha256(JSON.stringify(["intake-brief-item/1", item?.id ?? null, item?.kind ?? null, item?.name ?? null, item?.label ?? null, item?.facts ?? [],
    (item?.choices ?? []).map((choice) => [choice.value, choice.label, choice.effect ?? null, choice.ask === true])]));
}

/**
 * 骨子の 1 枚の中身（書かない）。台帳と整理した骨子から道具が作る。必須の項目に出どころが無ければ断り（briefMissingError）、
 * 整理した骨子（outline）が無い・足りない時も断る（briefOutlineError。人の言葉の写しだけの頁は作らない）。
 * 返り値: { intakeId, manifest, version, items（判断の頁の項目）, sheet（briefSheet の結果）, replyHead（答えの文の 1 行目）,
 *   ledger（台帳の項目ごとの根拠の行。受領証に残す）, request: { title, summary }, status }
 * verify: 必須の項目の確かめの後・整理した骨子の確かめの前に呼ぶ関数（台帳の人の言葉の行の照らし直し）。
 */
export async function briefPagePlan(root, session, { verify = null } = {}) {
  const manifest = await intakeForSession(root, session);
  if (!manifest || !hasBriefLedger(manifest)) {
    throw new Error(`作業記録 ${cleanInline(String(session)).slice(0, 128)} の依頼に、骨子の台帳がありません。骨子の合意（${BRIEF_GATE}）は、骨子の段を通る依頼（intake create の段 2・3）だけにあります。`);
  }
  const status = briefStatus(manifest);
  if (status.missingRequired.length) throw briefMissingError(manifest, status);
  // 台帳の人の言葉の行の照らし直し（呼ぶ側が渡す。重い依存をここに持たないため）。整理した骨子の不足より先に確かめる
  // （台帳を手で人の言葉の形に書き換えた行は、整理の不足としてではなく、照らし直せない行として断る）。
  if (verify) await verify(manifest);
  const sheet = briefSheet(manifest, status);
  if (sheet.problems.length) throw briefOutlineError(manifest, sheet.problems);
  const version = briefVersion(manifest);
  const ledger = status.items.map((item) => ({ id: item.id, name: item.label, rows: item.rows.map((row) => ({ text: row.text, provenance: row.provenance, provenanceText: row.provenanceText, unknown: row.unknown })) }));
  return { intakeId: manifest.id, manifest, version, items: sheet.items, sheet, replyHead: briefReplyHeading(sheet.title, version), ledger,
    request: { title: sheet.title, summary: sheet.summary }, status };
}
