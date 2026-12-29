// hook の policy（ツールを呼ぶ前）の判定（tools/agent-hook.mjs から呼ぶ。hook は結果を JSON で返し、記録の補助を残すだけ）。
// 判定の順:
// 0. 硬い上限。判定する文字列の長さが HARD_LIMIT_CHARS を超えたら、関門も細かい判定（worker を含む）も走らせず、対話でも無人でも deny。
//    長さは元の長さと、判定の中で広げた後の長さ（NFKC と小文字。expandedLength）の両方で比べる。
//    deny は最も厳しいので、上限の外で今までの hook（関門を組み込む前の hook）より緩くなる入力は構造上無い。値の根拠は HARD_LIMIT_CHARS の注記。
//    apply_patch の本文（*** Begin Patch で始まる。JSON でない 1 つの文字列の引数を含む）は、判定する文字列に含めない（ファイルに書く中身。toolCallOf の前の注記）。
//    この本文だけは、今までの hook がコマンドとして読んで止めていた形が通る（書き込み先の判定は変えず、書き込み先を読み切れないパッチは対話で ask・無人で deny）。
//    案件の編集のツールでは、書き込み先の数（重複を除く）が HARD_LIMIT_TARGETS を超えた時と、書き込み先のどれかのパスが HARD_LIMIT_TARGET_CHARS 字を
//    超えた時も同じく deny（値の根拠はそれぞれの注記）。
// 1. 関門（command-gate.mjs）。大きさの検査と、読み切れない書き方の承認。
// 2. 今の細かい判定（hook-detailed.mjs の detailedJudgment）。関門と両方をかけて、厳しい方を採る（deny > ask > none）。
//    今までの hook より緩くならないことを構造で保つため、大きさの上限の内でも外でも同じ関数を通す（関門が上限の外で deny の時だけ省く。deny が最も厳しい）。
//    例外は 2 つだけ: apply_patch の本文（上の 0。関門にも細かい判定にもかけない）と、ハーネスの CLI の答えの旗の値（command-gate.mjs の HARNESS_ANSWER_FLAGS。関門だけが緩む）。
//    上限の外は worker_threads で走らせ、締め切り（DETAILED_DEADLINE_MS）を過ぎたら deny（長すぎて判定できない。分けて実行する）。
// 3. 管理ファイルの直接編集（productEditDenial）と、自律ループの保護対象。
// 4. 要件の承認の前の製品の編集（editApprovalCheck。対話は ask、無人は deny、作業記録の ID のある drive の子は判定しない）。関門の deny の後、関門の ask の前。
//    同じ所で、別の会話が未コミットで編集中のファイルとの重なり（overlapCheck。対話は ask、無人は deny）も見る。
// 配備の記録は、全部の判定の後で最終が通す時だけ書く。書けなければ止める。
// このファイルの末尾に、hook の各事件で会話の持ち主の台帳（work-claims.mjs）を更新する補助も置く。
// 時間の予算: 0〜3 の判定の全体（policyJudgment）を子プロセス（tools/lib/hook-judge.mjs）で走らせ、
// hook の起動から POLICY_BUDGET_MS を過ぎたら子を kill して deny にする（policyWithinBudget。値と形の理由はその注記）。
// 配備の記録は、判定が全部終わって none と決まった後に、hook の main の側で書く。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { startJudge } from "./hook-judge-spawn.mjs";
import { atomicWrite, parseFrontmatter } from "./shared.mjs";
import { bindConversation, conversationFromHookInput, dirtyIndexOfOthers, lastRecordOf, markRecorded, readClaims, seenLabel, touchConversation } from "./work-claims.mjs";
import { editTargetNames, hardlinkReason, hardlinkedTarget, isProduct, productChangeNames, productEditDenial, withPlaceMemo } from "./edit-records.mjs";
import { recordDeployments } from "./platform.mjs";
import { gateOfShells } from "./command-gate.mjs";
import { defaultCmdEntry } from "./cmd-entry.mjs";
import { writesFiles } from "./danger-words.mjs";
import { frozenVerdictArtifacts } from "./verdict.mjs";
import { DETAILED_DEADLINE_MS, SHELL_TOOL, detailedJudgment, detailedWithin, sqlTool } from "./hook-detailed.mjs";

const MALFORMED = "ツール呼出しの形式を確認できないため、安全のため止めました。";
export const PROTECTED_LOOP_REASON = "自律ループは、自身の方針・評価・承認の仕組みを変更できません。別途レビューするハーネス保守として行ってください。";
// 書き込み先のリンクの行き先を辿りきれず、保護対象（上の仕組み）でないことを確かめられない時。
export const PROTECTED_LOOP_UNRESOLVED_REASON = "書き込み先のリンクの行き先を辿りきれない（リンクが輪になっている、続きすぎている、または行き先を読めない）ため、自律ループの保護対象（自身の方針・評価・承認の仕組み）でないことを確かめられず止めました。リンクを通らない実体のパスで指定してください。";
// 入力の長さの硬い上限。見る長さは判定する文字列（コマンド: command・cmd・script を改行でつないだもの。
// シェルのツールと SQL のツールでは query・sql・statement の SQL も足す）。Write などの本文（content）は関門も細かい判定も通らないので数えない。
// apply_patch の本文（*** Begin Patch で始まる。JSON でない文字列の引数で渡る形も）も判定する文字列に含めない（toolCallOf の前の注記）。
// 値の根拠（この PC で hook 全体を一時のコピーで起動して測った。試験は tests/hook-gate.test.mjs）:
// - 上限の内側の時間 ≒ 起動と入力の読み取り（約 0.3 秒）＋関門の上限の外の走査（command-gate.mjs の oversized。案件で凍結の読めない承認があれば 2 回、
//   端末ツールは 3 つの読み方）＋細かい判定の worker（締め切り DETAILED_DEADLINE_MS の 2.5 秒で打ち切る）。関門は NFKC で広げた文字列を走査するので、
//   走査の時間は広げた後の長さにほぼ比例する（そのため広げた後の長さも上限と比べる。比べないと U+FDFA を 25 万字近く並べると
//   450 万字を走査し、単独 8.4〜9.2 秒・16 本同時に 11.0〜11.5 秒かかる）。
// - 上限のすぐ内側の最悪の形（案件・凍結の読めない承認・端末ツール）: 単独で a| の並び 3.4〜4.0 秒（細かい判定が締め切りまで走る）、改行の並び 3.0〜4.0 秒、
//   閉じていない { 2.9 秒、広げた後の長さで内側の形（U+FDFA・⒜・U+0130・全角の ｜ を並べた形）0.6〜2.9 秒。同じ入力の hook を 16 本同時に起こすと
//   最も遅い形で 5.5 秒（a| と改行の並び）。どれも host の 10 秒の内（単独では設計の目安の 5 秒の内）。
//   - で始まりランナーの名前になる語の並び（git push --force の後ろに -/bun を並べる形）は、関門の走査を
//   語の数に比例させて単独 0.6 秒・16 本同時に 0.8 秒で deny（2 乗の走査では 16.5〜24 秒）。-/node -- の並びは細かい判定の締め切りで単独 3.4 秒・16 本同時に 3.7 秒で deny。
//   a| の並びは単独 3.8 秒、16 本同時に 5.3〜5.6 秒（締め切りで deny）。どの形も、判定の全体の時間の予算（POLICY_BUDGET_MS）で 6 秒の内に止まる。
//   上限の外は、判定の子へ渡す前に main で deny（policyWithinBudget。子へ大きな入力を渡さず、子の結果も待たない）。hook 全体は入力の読み取りの分だけで、
//   400 万字 0.36〜0.38 秒、2,000 万字 0.38〜0.49 秒、4,000 万字 0.48〜0.58 秒、6,000 万字 0.53〜0.56 秒（案件とハーネス本体の Bash の echo a…）。
//   子に判定させてコマンドを返させる形（前に試した形）は、結果の読み取りが 2 乗で 4,000 万字 7.5 秒・6,000 万字 14.4 秒かかる。
//   広げた後の長さで超える形も 0.1〜0.5 秒で deny。
// - 日常のコマンドは数百字、長い文言のヒアドキュメントでも数万字。関門の大きさの上限（LIMITS.chars 2 万字）の外でも、25 万字までは今までどおり判定する。
export const HARD_LIMIT_CHARS = 250000;
// expanded: 広げた後の長さで超えた時だけ渡す（元の長さは上限の内）。
export const hardLimitReason = (length, expanded = false) => expanded
  ? `長すぎて判定できない。分けて実行する（コマンドが ${length} 字で、判定の中で広げる（NFKC の正規化と小文字）と硬い上限 ${HARD_LIMIT_CHARS} 字を超えました）。`
  : `長すぎて判定できない。分けて実行する（コマンドが ${length} 字で、硬い上限 ${HARD_LIMIT_CHARS} 字を超えました）。`;
// 判定する文字列（硬い上限と比べる）。コマンドと、シェルのツール・SQL のツールの SQL の欄。
export function judgedTexts(tool, args, command) {
  const sql = /bash|powershell|terminal|execute/.test(tool) || sqlTool(tool) ? [args.query, args.sql, args.statement].filter((value) => typeof value === "string") : [];
  return [command, ...sql];
}
// 判定する文字列の長さ（元の長さ）。
export function judgedLength(tool, args, command) {
  return judgedTexts(tool, args, command).reduce((sum, value) => sum + value.length, 0);
}

// ---- 広げた後の長さ（硬い上限を、判定の中で文字列を広げる処理の後の長さでも数える）----
// 判定の中で入力より長い文字列を作る処理は、関門（danger-words.mjs）の normalizeText・databricksScope の NFKC と小文字だけ（1 字が最大 18 字。U+FDFA。
// 小文字は U+0130 が 2 字）。ほかの展開（\xHH・$'…'・ヒアドキュメントの取り出し・JSON.parse など）は入力より短いか同じ長さ（一覧と理由は要件の文書）。
// 関門はこの広げた文字列を走査するので、時間は広げた後の長さで決まる。ここで同じ処理（NFKC → 小文字）を塊ごとにかけて長さを足し、
// limit を超えた時点で打ち切る（入力の全体を広げない）。
// 塊の切れ目は ASCII の文字の前に置く。ASCII は結合文字でなく、前の文字と合成されない（どの合成の 2 つ目の文字でもない）ので、
// そこで切った塊ごとの長さの和は、全体に NFKC をかけた長さと等しい。ASCII の無い長い並びは塊の大きさで切り、
// 切れ目で失われうる合成の数（1 つの基底の文字に合成されるのは最大 3 つ。正準分解の最大の長さ 4 から 1 を引いた数）を足す（数えすぎる側に倒す）。
export const EXPAND_CHUNK = 4096;
export const FORCED_CUT_MARGIN = 3;
const expand = (text) => text.normalize("NFKC").toLowerCase();
export function expandedLength(text, limit = Infinity, { chunk = EXPAND_CHUNK } = {}) {
  const source = String(text ?? "");
  let total = 0;
  for (let at = 0; at < source.length && total <= limit;) {
    let end = Math.min(at + chunk, source.length);
    if (end < source.length) {
      let cut = end;
      while (cut > at && source.charCodeAt(cut) >= 0x80) cut -= 1;
      if (cut > at) end = cut;
      else {
        // ASCII の無い並び。サロゲートの組は割らない。
        if (/[\uD800-\uDBFF]/.test(source[end - 1]) && end - 1 > at) end -= 1;
        total += FORCED_CUT_MARGIN;
      }
    }
    total += expand(source.slice(at, end)).length;
    at = end;
  }
  return total;
}
// 判定する文字列の、広げた後の長さ（limit を超えた時点で打ち切る。超えた時の値は limit より大きいことだけが確か）。
export function judgedExpandedLength(tool, args, command, limit = HARD_LIMIT_CHARS) {
  let total = 0;
  for (const text of judgedTexts(tool, args, command)) {
    total += expandedLength(text, limit - total);
    if (total > limit) break;
  }
  return total;
}
// ---- 書き込み先の数の硬い上限----
// 編集のツール（apply_patch の *** Add File・Update File・Delete File・Move to、MultiEdit の edits、replacements・files など。toolCallOf が集める書き込み先）の
// 書き込み先の数（重複を除く）が HARD_LIMIT_TARGETS を超えたら、文字の長さの硬い上限と同じく、関門も細かい判定も走らせずに対話でも無人でも deny。
// 理由: 管理ファイルの判定（edit-records.mjs の productEditDenial。時間の予算の内）と記録の補助（trackEdits。予算の外で記録の締め切りまで）は、
// 書き込み先ごとに場所（実体のパス）を調べるので、時間が書き込み先の数に比例する。apply_patch の本文・edits は文字の長さの上限で数えないので、
// 数万件を並べると予算の deny（6 秒）か記録の締め切り（7 秒）まで hook を使い切っていた（関門を組み込む前の hook では host の 10 秒を超えて通した）。
// 案件（product.config.json がある）だけに効かせる。この 2 つの処理は案件でしか走らず、ハーネス本体では書き込み先が多くても遅くならない
// （apply_patch 100 万件で hook 全体 0.8 秒）ので、ハーネス本体の保守を止めない。数えるツールは、この 2 つの処理が走るツール（edit-records.mjs の EDIT_TOOL と同じ。
// tests/hook-gate.test.mjs で同じことを確かめる）。重複は toolCallOf で除く（同じパスを 2 万回並べた形は 1 件で、通常の判定をする）。
// 値の根拠（この PC で hook 全体を一時のコピーで起動して測った。案件・対話、src/f<番号>.ts の異なる書き込み先。試験は tests/hook-gate.test.mjs）:
// - 書き込み先 1 件 0.4〜0.9 秒、200 件 0.9 秒、500 件 1.3〜1.6 秒、1,000 件 2.3〜2.7 秒、1,500 件 3.3 秒、2,000 件 5.4 秒（この上限を掛けずに測った値）。
//   内訳（同じ process で測った）: 1,000 件で管理ファイルの判定 0.35 秒（予算の内）、記録の補助 1.45 秒（予算の外）。判定の側は予算の 6 秒に対して十分小さいので、
//   負荷で数倍遅くなっても上限ちょうどの入力が予算の deny にならない。記録の補助は締め切りで打ち切られ、通す判定は変わらない。
// - 上限の 1 件外は、子へ渡す前に main で deny する（起動と入力の読み取りだけ。0.1〜0.5 秒）。上限が無いと 2 万件（同じパスでも）で予算の deny 6.0〜6.3 秒かかる。
// - 普段の編集は 1 回に数件〜数十件、大きな置き換えでも数百件。1,000 件を超える一括の書き換えは、分けて実行するかシェル・スクリプトで行う（それは別の判定が見る）。
// 上限のすぐ内側の最悪の形は、書き込み先のパスの字数の上限（HARD_LIMIT_TARGET_CHARS）と合わせて下の注記に書いた。
export const HARD_LIMIT_TARGETS = 1000;
// ---- 書き込み先 1 件ごとのパスの字数の硬い上限----
// 場所を調べる処理（edit-records.mjs の locate・realPath と、記録の補助の pathInside）は、まだ無いフォルダーを親へ 1 段ずつ辿り、段ごとにパス全体を
// 切り直すので、1 件の時間が段の数のほぼ 2 乗で増える。1 件を調べる間は締め切りを確かめられない（記録の補助の締め切りの確かめは書き込み先の間だけ）。
// そのため、数の上限だけでは 1 件の深く長いパス（src/ と a/ を 1 万 5 千段重ねた 3 万字の Write）で hook 全体が 10.3 秒になり、host の 10 秒を超えて通した。
// 案件の編集のツールの書き込み先（toolCallOf が集めたもの。入力の字のまま）のどれかが HARD_LIMIT_TARGET_CHARS 字を超えたら、数の上限と同じく deny。
// 値の根拠（この PC で hook 全体を一時のコピーで起動して単独で測った。案件・対話、apply_patch、src/ の下に a/ を重ねた深いパス。試験は tests/hook-gate.test.mjs）:
// - 上限が無い時の 1 件: 4,009 字 0.9 秒、8,009 字 1.7 秒、16,009 字 5.1 秒、22,009 字（apply_patch）9.0〜10.4 秒、30,009 字（Write）10.3 秒。
// - 1,021〜1,024 字の深いパス（約 510 段。1 件を調べるのに約 45 ms）: 1 件 0.7 秒、30 件 2.7 秒、50 件 5.0 秒、80〜120 件 6.86〜6.88 秒（判定は予算の内に終わって通し、
//   記録の補助は締め切りで打ち切る。締め切りを越えるのは調べている 1 件の分だけ）、200 件と 1,000 件 6.05 秒（予算の deny）。どれも 8 秒（HOOK_GUARD_MS）の内。
// - 比べた 4,089 字（約 2,040 段。1 件で約 0.2 秒）: 15〜30 件 6.95〜7.2 秒で通し、40 件と 1,000 件 6.05 秒（予算の deny）。締め切りを越える分が 1 件の時間だけ大きく、
//   負荷の下では 8 秒に近づくので採らなかった。
// - 普段のパスは数十〜200 字。Windows は長いパスを有効にしない限り 260 字（MAX_PATH）まで、macOS のパスの上限（PATH_MAX）は 1,024 バイト。
//   1,024 字を超えるパスは普段の開発では使わない（止めすぎにならない）。
// ハーネス本体では見ない（場所を調べる処理が走らない。3 万字のパスの Write も今どおり通す）。
export const HARD_LIMIT_TARGET_CHARS = 1024;
// 書き込み先の数とパスの字数を見るツール（edit-records.mjs の EDIT_TOOL と同じ。ツール名は toolCallOf で小文字にしてある）。
export const TARGET_LIMIT_TOOL = /edit|write|create|patch|replace|insert|delete|notebook/;
export const targetLimitReason = (count) => `書き込み先が多すぎて判定できない。分けて実行する（編集の書き込み先が重複を除いて ${count} 件で、硬い上限 ${HARD_LIMIT_TARGETS} 件を超えました）。`;
export const targetLengthReason = (length) => `書き込み先のパスが長すぎて判定できない。短いパスで実行する（編集の書き込み先のパスが ${length} 字で、硬い上限 ${HARD_LIMIT_TARGET_CHARS} 字を超えました）。`;
// 硬い上限で止める時の理由（止めないなら null）。元の長さと広げた後の長さの両方で比べ、案件の編集のツールでは書き込み先の数とパスの字数も比べる。
// 判定（policyJudgment）と、子へ渡す前の main の側（policyWithinBudget。大きな入力を子へ渡さず、結果も待たない）の両方で使う。
// 広げた長さは上限を超えた時点で数えるのをやめるので、時間は上限で抑えられる。targets は toolCallOf の書き込み先（重複を除いたもの）。root が無ければ書き込み先を見ない。
// 数とパスの字数の両方を超えた時は、数の理由を返す。字数を超えた書き込み先が複数ある時は、最初のものの字数を書く。
export function hardLimitDenial(tool, args, command, { root = null, targets = [] } = {}) {
  const length = judgedLength(tool, args, command);
  if (length > HARD_LIMIT_CHARS) return hardLimitReason(length);
  if (judgedExpandedLength(tool, args, command) > HARD_LIMIT_CHARS) return hardLimitReason(length, true);
  if (!root || !targets.length || !TARGET_LIMIT_TOOL.test(tool)) return null;
  const long = targets.find((target) => target.length > HARD_LIMIT_TARGET_CHARS);
  if ((targets.length <= HARD_LIMIT_TARGETS && long === undefined) || !existsSync(join(root, "product.config.json"))) return null;
  return targets.length > HARD_LIMIT_TARGETS ? targetLimitReason(targets.length) : targetLengthReason(long.length);
}
export const deadlineReason = (deadline) => `長すぎて判定できない。分けて実行する（大きさの上限の外の入力で、今の細かい判定が ${deadline / 1000} 秒の内に終わりませんでした）。`;

export function commandFromInput(input) {
  const args = input.toolArgs ?? input.tool_input ?? {};
  if (typeof args === "string") {
    try { return commandFromInput({ toolArgs: JSON.parse(args) }); } catch { return args; }
  }
  return [args.command, args.cmd, args.script].filter(Boolean).join("\n");
}
// ツール名からシェルが分かる時だけ決める。分からない端末ツール（VS Codeの run_in_terminal など）は、bash・PowerShell・cmd のすべてで判定し、どれかで止まれば止める。
export const shellOf = (tool) => /powershell|pwsh/i.test(tool) ? "powershell" : /(?:^|[_\-.])cmd(?:$|[_\-.])/i.test(tool) ? "cmd" : /^(?:bash|sh|zsh)$|(?:^|[_\-.])bash(?:$|[_\-.])/i.test(tool) ? "bash" : null;
export const ALL_SHELLS = ["bash", "powershell", "cmd"];

// 関門（tools/lib/command-gate.mjs）。大きさの検査と、読み切れない書き方の承認。
// 案件（product.config.json がある）だけ管理ファイル・凍結のパス・最上位への写しの組を当てる。凍結のパス（承認済みの審判）は、書き込みの語がある時だけ読む。
// 読めない承認があれば、今の productShellDenial と同じく docs/product/requirements/ と docs/product/tests/ の全体を凍結とみなす。
// cmdEntry: cmd.exe を通る入口の見分け（tools/lib/cmd-entry.mjs）。既定は、この process の環境で実際に調べる 1 組（process の中で 1 つ。
// 入口の PC かを調べるのは、字と入口の名前の両方に当たる入力の時だけで、hook の 1 回の起動で 1 回）。Windows でない OS では何も調べない。
export async function commandGate(root, command, shells, unattended, cmdEntry = defaultCmdEntry()) {
  if (!await isProduct(root)) return gateOfShells(command, { shells, unattended, cmdEntry });
  const first = gateOfShells(command, { shells, product: { frozen: [] }, unattended, cmdEntry });
  if (first.action === "deny" || !shells.some((shell) => writesFiles(command, { shell }))) return first;
  const { paths, unreadable } = await frozenVerdictArtifacts(root).catch(() => ({ paths: [], unreadable: ["不明"] }));
  const frozen = [...paths, ...(unreadable.length ? ["docs/product/requirements/", "docs/product/tests/"] : [])];
  return frozen.length ? gateOfShells(command, { shells, product: { frozen }, unattended, cmdEntry }) : first;
}

// ---- apply_patch の本文（コマンドとして読まない）----
// GitHub Copilot CLI の apply_patch は、パッチの本文を JSON でない 1 つの文字列で渡す（toolCallOf はそれを command の欄にする）。
// 本文はファイルに書く中身で、シェルが実行する文字列ではない（Write の content と同じ）。道具が apply_patch で、本文（patch・input・command の欄のうち
// 書き込み先を読む欄。JSON でない文字列の引数は command の欄）が前後の空白を除いて「*** Begin Patch」で始まる時は、本文をコマンドにしない
// （関門・細かい判定・硬い上限の文字の長さにかけない）。書き込み先の読み取りと判定（守る場所・loop の保護・承認前の製品の編集・書き込み先の数とパスの上限）は変えない。
// 「*** Begin Patch」で始まらない文字列と、シェル・SQL の道具の名前にも当たる道具は、今までどおりコマンドとして判定する。cmd・script の欄も今までどおり。
const PATCH_TOOL = /apply_patch/;
const PATCH_BEGIN = "*** Begin Patch";
const PATCH_FIELDS = ["patch", "input", "command"];
function patchBodyOf(tool, args) {
  if (!PATCH_TOOL.test(tool) || SHELL_TOOL.test(tool) || sqlTool(tool)) return null;
  // 本文は、patch・input・command の順で最初に値のある欄（書き込み先は 3 つの欄の全部から読む。toolCallOf）。
  const field = PATCH_FIELDS.find((name) => args[name] !== undefined && args[name] !== null);
  const body = field ? args[field] : null;
  return typeof body === "string" && body.trim().startsWith(PATCH_BEGIN) ? { field, body } : null;
}
// 書き込み先を読み切れないパッチ（本文をコマンドとして読まない代わりに締める所）。次のどれかなら、対話では ask、無人では deny:
// - 書き込み先（*** Add File: ・*** Update File: ・*** Delete File: ・*** Move to: の行）を 1 件も読めない。
// - 行頭が *** の行が、決まった形（PATCH_LINE）に厳密に合わない（小文字、File: の後に空白なし、パスの前後の余分な空白、後ろに字の続く Begin Patch など）。
//   パッチの中身の行は行頭が + ・- ・空白なので、行頭が *** の行は見出しの位置にしか無い。
// - 行頭に空白・制御の字・書式の字（PATCH_LEADING。全角の空白・NBSP・BOM・ゼロ幅の字・NUL など）があり、それを除くと *** で始まって、見出しらしい行
//   （PATCH_HEADING_LIKE。大文字と小文字・空白の数を区別しない）か、一覧に無い見出しの形の行（PATCH_UNKNOWN_HEADING。*** と空白の後ろに英字の語と :）。
//   行頭に空白のある見出しを受け付けるパッチの道具があるため。Update の文脈の行（空白で始まる）の Markdown の ***（強調・水平線）は当たらない。
//   限界: 文脈の行に見出しと同じ文（「 *** Add File: x」「 *** Note: x」）を含むパッチ（パッチの書き方を説明する文書の編集など）は ask になる（止めすぎの側）。
// - 改行（LF・CRLF）でない行の区切りの字（PATCH_ODD_BREAK。単独の CR・VT・FF・U+001C〜U+001E・U+0085・U+2028・U+2029）のすぐ後ろ（上の字を除く）が *** で始まる、
//   または見出しの行の中にその字がある（その字で行を分けるパッチの道具では、ここで読めない見出しになる）。
// - *** End Patch の行の後ろに、空でない行がある（パッチの後ろに別の文字列・コマンド・2 つ目のパッチが続く形）。
// - patch・input・command の欄のうち 2 つ以上に、空でない文字列がある（どの欄が使われるかを読み切れない。toolCallOf）。
// 行末の CR（CRLF の本文）は 1 つだけ除いて比べる。
const PATCH_LINE = /^\*\*\* (?:Begin Patch|End Patch|End of File|(?:(?:Add|Update|Delete) File|Move to): \S(?:.*\S)?)$/;
const PATCH_END = "*** End Patch";
const PATCH_HEADING_LIKE = /^\*\*\*\s*(?:begin\s*patch|end\s*patch|end\s*of\s*file|(?:add|update|delete)\s*file|move\s*to)/i;
const PATCH_UNKNOWN_HEADING = /^\*\*\*\s+[A-Za-z][A-Za-z ]*:/;
const PATCH_LEADING = /^[\s\p{Cc}\p{Cf}]+/u;
const PATCH_ODD_BREAK = /[\r\x0B\x0C\x1C-\x1E\x85\p{Zl}\p{Zp}]/u;
const PATCH_TARGET = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;
function patchUnreadable(body, targets) {
  if (!targets) return true;
  let ended = false;
  for (const raw of body.trim().split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (PATCH_ODD_BREAK.test(line)) {
      if (line.startsWith("***")) return true;
      const pieces = line.split(PATCH_ODD_BREAK);
      for (let index = 1; index < pieces.length; index += 1) if (pieces[index].replace(PATCH_LEADING, "").startsWith("***")) return true;
    }
    if (ended) { if (line.trim()) return true; continue; }
    if (line.startsWith("***")) {
      if (!PATCH_LINE.test(line)) return true;
      if (line === PATCH_END) ended = true;
      continue;
    }
    const stripped = line.replace(PATCH_LEADING, "");
    if (stripped.length !== line.length && stripped.startsWith("***") && (PATCH_HEADING_LIKE.test(stripped) || PATCH_UNKNOWN_HEADING.test(stripped))) return true;
    // 中身の行は + ・- ・空白・@@ で始まるか、空の行。ほかの字で始まる行（見出しの後ろに書いたコマンドなど）は、パッチの行として読めない。
    if (line && !PATCH_CONTENT.test(line)) return true;
  }
  return false;
}
const PATCH_CONTENT = /^(?:[+\- ]|@@)/;
export const patchUnreadableReason = (unattended) => `パッチの書き込み先を読み切れない（*** で始まる行が決まった形でない、パッチの行として読めない行がある、*** End Patch の後ろに行が続く、本文の欄が 2 つ以上ある、または書き込み先の行が 1 件も無い）ため、${unattended ? "無人の実行では止めます" : "承認を求めます"}。見出しの行を行頭から決まった形（*** Add File: パス・*** Update File: パス・*** Delete File: パス・*** Move to: パス）で書き直せば自動で判定できます。`;

// 裏で動かしたシェルの出力を読む・一覧するだけの道具（GitHub Copilot CLI。Windows では read_powershell・list_powershell、ほかの OS では read_bash・list_bash）。
// コマンドを持たないので、下の 2 つを両方満たす時だけ、「コマンドの無いシェルの道具」として断らない（コマンドも書き込み先も無い呼び出しとして、後ろの判定を通る）。
// - 道具の名前が、入力に書かれた字のまま（大文字と小文字を含めて）一覧のどれかと正確に同じ。名前の一部が同じだけの道具・MCP の道具・止める道具（stop_）・書き込む道具（write_）は含めない。
// - 判定で読む引数の欄（コマンド・SQL・書き込み先・パッチの本文。JUDGED_FIELDS と TARGET_LISTS）が 1 つも無い。値が空や null でも、欄があれば今までどおり判定する。
// 前提: この道具が受ける引数は shellId と delay だけ（GitHub Copilot CLI 1.0.121 の配布物の定義）。一覧する道具は引数なし（実機の呼び出しの記録）。道具の引数が変わったら、この条件を見直す。
const SHELL_OUTPUT_TOOLS = new Set(["read_powershell", "list_powershell", "read_bash", "list_bash"]);
const shellOutputRead = (name, args) => SHELL_OUTPUT_TOOLS.has(name) && ![...JUDGED_FIELDS, ...TARGET_LISTS].some((field) => field in args);
// 裏で動かしたシェルへ字を書き込む・シェルを止める道具（同じ CLI）。受ける引数は shellId・input・delay で、実際に動く字は input の側にある（判定する欄ではない）。
// 名前が入力に書かれた字のまま一覧のどれかと正確に同じなら、コマンドの欄に何があっても、コマンドの無いシェルの道具として断る（添えたコマンドだけを判定して通さない）。
const SHELL_INPUT_TOOLS = new Set(["write_powershell", "write_bash", "stop_powershell", "stop_bash"]);
const NO_SHELL_COMMAND = "シェルのコマンドが空、または文字列ではありません。";

// ツールの呼び出しの形（ツール名・引数・コマンド・編集の対象）。形が壊れていれば { malformed: 理由 }。
// 時間の予算を過ぎた時の main の側でも使う（正規表現は行頭に固定した 1 回の走査で、長さに比例する）。
// patchUnreadable: apply_patch の本文（コマンドにしない形）で、書き込み先を読み切れない時だけ true。
export function toolCallOf(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { malformed: MALFORMED };
  let args = input.toolArgs ?? input.tool_input;
  const tool = String(input.toolName ?? input.tool_name ?? "").toLowerCase();
  if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { command: args }; } }
  if (!tool || !args || typeof args !== "object" || Array.isArray(args)) return { malformed: MALFORMED };
  const name = input.toolName ?? input.tool_name;
  if (SHELL_INPUT_TOOLS.has(name)) return { malformed: NO_SHELL_COMMAND };
  if (/bash|powershell|terminal|execute/.test(tool) && !shellOutputRead(name, args) && ![args.command, args.cmd, args.script, args.query, args.sql, args.statement].some((value) => typeof value === "string" && value.trim())) return { malformed: NO_SHELL_COMMAND };
  // apply_patch の本文が command の欄（JSON でない文字列の引数を含む）にある時は、その欄をコマンドに数えない。
  const patch = patchBodyOf(tool, args);
  // patch・input・command の欄のうち 2 つ以上に空でない文字列がある時は、どの欄が使われるかを読み切れない（本文でない欄は、今までどおりコマンドとしても判定する）。
  const several = PATCH_FIELDS.filter((name) => typeof args[name] === "string" && args[name].trim()).length > 1;
  const unreadable = Boolean(patch) && (several || patchUnreadable(patch.body, [...patch.body.matchAll(PATCH_TARGET)].length));
  const command = commandFromInput({ toolArgs: patch?.field === "command" ? { ...args, command: undefined } : args });
  const targets = [args.file_path, args.filePath, args.path, args.filename, args.fileName, args.notebook_path, args.notebookPath].filter((value) => typeof value === "string");
  for (const collection of [args.replacements, args.edits, args.files]) {
    if (Array.isArray(collection)) for (const item of collection) {
      if (typeof item === "string") targets.push(item);
      else if (item && typeof item === "object") targets.push(...[item.file_path, item.filePath, item.path].filter(value => typeof value === "string"));
    }
  }
  // apply_patch の書き込み先は、patch・input・command の欄の全部から読む（道具がどの欄を使っても、守る場所への書き込みを見落とさない）。
  if (PATCH_TOOL.test(tool)) for (const name of PATCH_FIELDS) {
    if (args[name] !== undefined && args[name] !== null) for (const match of String(args[name]).matchAll(PATCH_TARGET)) targets.push(match[1]);
  }
  // 書き込み先は重複を除き、最初に出た順に並べる（管理ファイルの判定は先頭から調べるので、止める理由は除く前と同じ。書き込み先の数の上限もこの数で見る）。
  return { tool, args, command, targets: [...new Set(targets)], patchUnreadable: unreadable };
}

// 要件の承認の前の製品の編集の確認の理由（止めないなら null）。編集ツール（EDIT_TOOL）で、書き込み先の 1 つでも製品の変更なら工程を読む。
// 読み取りに失敗した時は判定しない（null。hook 全体が落ちて全ツールが止まるのを避けるため。安全側ではない）。
// 工程の部品（project-phase.mjs）は製品の変更の時だけ、この try の中で読み込む（静的に読み込むと、部品が壊れた時に
// hook-policy.mjs を読み込む hook の全部の動作（開始時・依頼ごと・policy）が読み込みの失敗で落ちるため）。
// drive の子（driveSession: HARNESS_DRIVE_ID と HARNESS_SESSION_ID がどちらも空でない）では判定しない（null）。
// drive は起動の前提の検査で、その作業記録の要件の承認の受領証（product-intent）を本線で確かめてから子を起こすので、境目のコマンドが既に止めている。
// また drive の worktree は work/ の記録を commit する前に切るので、未 commit の受領証が worktree の中で見えず、案件全体を見ると自分のまとまりでも止まる。
// loop（HARNESS_LOOP_ID だけ）は起動の前提の検査で受領証を確かめていないので、今のまま案件全体を見て止める。
export async function editApprovalCheck(root, tool, targets, input, unattended, { driveSession = false } = {}) {
  try {
    if (driveSession) return null;
    if (!(await productChangeNames(root, tool, targets, input)).length) return null;
    const { editApprovalPending, editApprovalReason } = await import("./project-phase.mjs");
    const { pending, units } = await editApprovalPending(root);
    return pending ? editApprovalReason(units, { unattended }) : null;
  } catch {
    return null;
  }
}

// 判定の全体（0〜4）。配備の記録は書かない（none と決まって配備を照合した時は deployment に照合した結果を入れて返す）。
// input: hook の入力（JSON）。env: HARNESS_LOOP_ID・HARNESS_DRIVE_ID・HARNESS_SESSION_ID を読む（既定は process.env）。
// deadline: 上限の外で細かい判定を待つ時間（ミリ秒）。null なら worker を使わず同じ process で走らせる（試験で多くの入力を比べる時だけ。判定の関数は同じ）。
// 返す値: { action: 'deny' | 'ask' | 'none', reason, tool, targets, command, warnings, timedOut, hardLimit, deployment }。hardLimit は硬い上限で止めた時だけ true。tool が null の時は入力の形が壊れている（記録の補助も残さない）。
// 判定の全体を、書き込み先の場所の覚え（edit-records.mjs の withPlaceMemo）の中で走らせる。同じ書き込み先の実体の場所は 1 回の判定で 1 度だけ調べる
// （管理ファイルの判定・loop の保護・hardlink の確認・要件の承認の前の確認・重なりの確認・同じ process で走るシェルの書込みの判定が使い回す）。
// cmdEntry: cmd.exe を通る入口の見分け（commandGate の注記。既定は実際に調べる 1 組。試験で差し替える時だけ渡す）。
export async function policyJudgment(root, input, { env = process.env, deadline = DETAILED_DEADLINE_MS, cmdEntry = defaultCmdEntry() } = {}) {
  return withPlaceMemo(() => judgment(root, input, { env, deadline, cmdEntry }));
}
// 自律ループの保護対象（書かれた文字列と、実体の場所に直した根からの相対の名前の両方に当てる）。
const LOOP_PROTECTED = /(?:^|[\\/])(?:AGENTS\.md|harness\.config\.json|platform\.config\.json|tools[\\/](?:agent-hook\.mjs|lib[\\/])|harness[\\/](?:evals|schemas|workloads\.json|router\.json)|\.claude[\\/]settings|\.github[\\/]hooks)/i;
async function judgment(root, input, { env, deadline, cmdEntry }) {
  const warnings = [];
  const done = (action, reason, rest = {}) => ({ action, reason: reason ?? null, tool: null, targets: [], command: "", warnings, timedOut: false, hardLimit: false, deployment: [], ...rest });
  const call = toolCallOf(input);
  if (call.malformed) return done("deny", call.malformed);
  const { tool, args, command, targets } = call;
  const shells = shellOf(tool) ? [shellOf(tool)] : ALL_SHELLS;
  const result = (action, reason, rest = {}) => done(action, reason, { tool, targets, command, ...rest });

  // 0. 硬い上限。超えたら関門も細かい判定も走らせず、対話でも無人でも deny。
  // 元の長さと、判定の中で広げた後の長さ（NFKC と小文字）の両方で比べる。広げた長さは上限を超えた時点で数えるのをやめる。
  // 案件の編集のツールでは、書き込み先の数（重複を除く）と書き込み先 1 件ごとのパスの字数も比べる。
  const over = hardLimitDenial(tool, args, command, { root, targets });
  if (over) return result("deny", over, { hardLimit: true });

  // 1. 関門。無人（HARNESS_LOOP_ID か HARNESS_DRIVE_ID が空でない）では読み切れない書き方も deny。
  const unattended = Boolean(env.HARNESS_LOOP_ID || env.HARNESS_DRIVE_ID);
  let violation = null, gate = null;
  if (command) {
    try { gate = await commandGate(root, command, shells, unattended, cmdEntry); }
    catch (error) {
      // 判定できない時: 開発中プロジェクトでは止め、ハーネス本体では警告して続ける（細かい判定と同じ扱い）。
      if (await isProduct(root).catch(() => true)) violation = "コマンドを判定できないため止めました: " + error.message;
      else warnings.push("hookの関門で内部エラー（ハーネス本体のため続行）: " + error.message);
    }
  }
  const oversize = Boolean(gate?.oversize);

  // 2. 細かい判定。上限の内側は同じ process で、上限の外は締め切り付きの worker で、同じ関数を通す。上限の外で関門が deny なら省く。
  let detailed = { violation: null, shellDenial: null, shellLinked: null, deployment: [], warnings: [] };
  if (!violation && !(oversize && gate.action === "deny")) {
    const request = { command, shells, tool, args, cwd: typeof input.cwd === "string" ? input.cwd : root, input, env: { HARNESS_LOOP_ID: env.HARNESS_LOOP_ID ?? "", HARNESS_DRIVE_ID: env.HARNESS_DRIVE_ID ?? "" }, gateSilent: gate?.action === "none" };
    detailed = oversize && deadline ? await detailedWithin(root, request, deadline) : await detailedJudgment(root, request);
    if (detailed.timedOut) return result("deny", deadlineReason(deadline), { timedOut: true });
    if (detailed.error) {
      if (await isProduct(root).catch(() => true)) violation = "コマンドを判定できないため止めました: " + detailed.error;
      else warnings.push("hookの判定で内部エラー（ハーネス本体のため続行）: " + detailed.error);
      detailed = { violation: null, shellDenial: null, shellLinked: null, deployment: [], warnings: [] };
    }
    warnings.push(...detailed.warnings);
    violation ??= detailed.violation;
  }
  if (violation) return result("deny", violation);

  // 3. 管理ファイルの直接編集と、自律ループの保護対象。
  // 保護対象は、書かれた文字列と、実体の場所に直した根からの相対の名前（edit-records.mjs の editTargetNames。8.3 形式の短い名前・
  // NTFS のストリームの指定・./ を挟んだ書き方・リンクを直した後の名前）の両方に当てる。案件でない根（ハーネス本体）でも同じ。
  // 書かれた文字列を先に見る（場所を調べずに決まる。今までと同じ理由と速さ）。場所を調べるのは自律ループで編集のツールの時だけ。
  const protectedTool = /edit|write|create|apply_patch|replace|insert|delete/.test(tool);
  const protectedEdit = protectedTool && targets.some((target) => LOOP_PROTECTED.test(target));
  if (protectedEdit && env.HARNESS_LOOP_ID) return result("deny", PROTECTED_LOOP_REASON);
  let denial = null;
  // 判定の部品が失敗した時: 開発中プロジェクトでは安全側に止める。ハーネス本体の保守中は、書きかけのコードで全ツールが止まらないよう警告して続行する。
  const uncertain = async (error) => {
    const product = await isProduct(root).catch(() => true);
    if (!product) warnings.push("hookの内部エラー（ハーネス本体のため続行）: " + error.message);
    return product ? "編集対象を確認できないため止めました: " + error.message : null;
  };
  if (protectedTool && env.HARNESS_LOOP_ID && targets.length) {
    try {
      const { names, unresolved } = editTargetNames(root, targets, input);
      if (names.some((name) => LOOP_PROTECTED.test(name))) return result("deny", PROTECTED_LOOP_REASON);
      // リンクの行き先を辿りきれない書き込み先は、保護対象でないことを確かめられないので止める。
      if (unresolved) return result("deny", PROTECTED_LOOP_UNRESOLVED_REASON);
    } catch (error) { denial = await uncertain(error); }
  }
  // 開発中プロジェクトでは安全装置・管理記録の直接編集だけを拒否する。編集前の届け出は不要。
  if (!denial) {
    try { denial = await productEditDenial(root, tool, targets, input); }
    catch (error) { denial = await uncertain(error); }
  }
  // シェルから安全装置・管理記録へ書き込む操作（productShellDenial）。細かい判定の中で調べてある。
  if (!denial && SHELL_TOOL.test(tool)) denial = detailed.shellDenial;
  if (denial) return result("deny", denial);
  if (gate?.action === "deny") return result("deny", gate.reason);
  // 4. 要件の承認の前の製品の編集。対話では ask、無人では deny。届け出は求めない。drive の子（作業記録の ID がある）では判定しない（editApprovalCheck の注記）。
  // 保護パス・凍結・関門の deny の後に置く（それらの deny が先に効く）。関門の ask より前に置く（無人の deny を ask で弱めない）。
  // 書き込み先を先に分け、製品の変更（案件の中で docs/・work/ の外）がある時だけ工程を読む（普段の編集・案件でない時は読まない）。
  const driveSession = Boolean(env.HARNESS_DRIVE_ID && env.HARNESS_SESSION_ID);
  const pendingEdit = await editApprovalCheck(root, tool, targets, input, unattended, { driveSession });
  // 別の会話が未コミットで編集中のファイルとの重なり（overlapCheck）。保護パス・凍結・案件の外・関門の deny の後で見る。
  // 要件の承認の前の確認と両方に当たった時は、重なりの理由を先にして両方を出す（どちらも対話は ask、無人は deny）。
  const overlap = await overlapCheck(root, tool, targets, input, { unattended });
  // 書き込み先を読み切れない apply_patch（toolCallOf の patchUnreadable）。読めた書き込み先の守る場所・loop の保護の deny の後で、対話は ask、無人は deny。
  const unreadablePatch = call.patchUnreadable ? patchUnreadableReason(unattended) : null;
  // 別の名前から同じ中身を指すファイル（hardlink。実在の通常のファイルで名前が 2 つ以上ある）への書き込み。実体の場所に直しても、書き換わる場所
  // （ほかの名前）が守る場所かを判定できないので、対話は ask、無人は deny。編集のツールの書き込み先（hardlinkedTarget）と、シェルの書込み先
  // （細かい判定の shellLinked）を見る。案件だけ（管理ファイルの判定と同じ範囲）。守る場所・凍結・案件の外・関門の deny の後で見る。
  let linked = detailed.shellLinked ?? null;
  if (!linked) {
    try { linked = await hardlinkedTarget(root, tool, targets, input); }
    catch (error) {
      const reason = await uncertain(error);
      if (reason) return result("deny", reason);
    }
  }
  const hardlink = linked ? hardlinkReason(linked, unattended) : null;
  if (overlap || pendingEdit || unreadablePatch || hardlink) return result(unattended ? "deny" : "ask", [overlap, pendingEdit, unreadablePatch, hardlink].filter(Boolean).join("\n"));
  if (gate?.action === "ask") return result("ask", gate.reason);
  // 配備の記録は、全部の判定（大きさ・細かい判定・関門・管理ファイル・loop の保護対象）の後で、最終が通す時だけ書く（finishDecision）。
  return result("none", null, { deployment: detailed.deployment });
}

// 判定が none と決まった後に、照合した配備の記録を書く。書けなければ止める。時間の予算の外（打ち切らない所）で呼ぶ。
export async function finishDecision(root, decision) {
  const { deployment = [], ...rest } = decision;
  if (rest.action !== "none" || !deployment.length) return rest;
  const recorded = await recordDeployments(root, deployment, rest.command);
  return recorded.deny ? { ...rest, action: "deny", reason: recorded.deny } : rest;
}

// 判定の全体と配備の記録を、同じ process で続けて走らせる（試験で多くの入力を比べる時。hook は policyWithinBudget を使う）。返す値は policyJudgment と同じ（deployment を除く）。
export async function policyDecision(root, input, options = {}) {
  return finishDecision(root, await policyJudgment(root, input, options));
}

// ---- 時間の予算（判定全体に時間の予算を置き、超えたら deny にする）----
// 形: 判定の全体（policyJudgment。関門・細かい判定・管理ファイルの判定のすべて）を子プロセス（tools/lib/hook-judge.mjs）で走らせ、main は時計だけを持つ。
// 予算を過ぎたら子を kill し、子の終わりを待たずに（unref・stdio を閉じる）deny を返す。
// 理由: 単一スレッドの同期の走査は途中で止められない。走査の中で時刻を確かめて抜ける形（a）は、確かめを入れ忘れたループ・正規表現の後戻り・
// 今後足す判定が 1 つでも残れば保証にならない。別の処理で走らせて時間で打ち切る形（b）なら、判定の中身がどう遅くても main の時計は止まらない。
// worker_threads で走らせると、判定が同期の native 呼び出し（答えないパイプの package.json の readFileSync、spawnSync で眠る子）で止まった時に、
// V8 の TerminateExecution は native の待ちを中断できず、process.exit が worker のスレッドの終わりを待って hook の process が終わらない
// （答えないパイプへ cd して npm run deploy で、deny は 6 秒で出るが終わらない。20 秒後に答えるパイプで 20.6 秒）。
// 子プロセスは OS が止める（Windows は TerminateProcess、POSIX は SIGKILL）ので、判定の中身がどの呼び出しで止まっても main は待たずに終わる。
// 子の起動（node の起動とモジュールの読み込み）の分だけ普段の hook の時間が増える（git status・npm run build・Edit の中央値で測った）。
// 値: hook の起動から 6 秒。host の時間切れ 10 秒より 4 秒短い。上限のすぐ内側の最も重い形（tests/hook-gate.test.mjs。関門の上限の外の走査と
// 細かい判定の締め切り DETAILED_DEADLINE_MS の 2.5 秒）は単独で 4 秒以内に終わるので、予算はそれより大きく、予算を過ぎてから deny を書いて
// process が終わるまで（子の kill と process.exit）を足しても、host の 10 秒に余裕がある。
export const POLICY_BUDGET_MS = 6000;
// 記録の補助（tools/agent-hook.mjs の trackBaseline・trackEdits・trackCommand。予算の外で main が走らせる）の締め切り。hook の起動からこの時間を
// 過ぎたら記録の補助を始めず、Git の締め切り・lock の待ち・書き込み先ごとのループもこの時刻で打ち切る（tools/lib/edit-records.mjs）。
// 値: 予算（6 秒）の後に 1 秒。時間の試験の上限（tests/hook-gate.test.mjs の HOOK_GUARD_MS の 8 秒）より 1 秒、host の時間切れ 10 秒より 3 秒短い。
// 締め切りの後に残るのは、書きかけの小さな記録の書き込みと process の終わりだけ。hook の時計（performance.now()）は node の起動の後に始まるので、
// host から見た時間はこれに起動の分が足される（この PC で単独 0.1〜0.3 秒、負荷の下で 0.5 秒前後。締め切りまで待たせた写しの hook 全体で 7.65〜7.99 秒を
// 7.5 秒の締め切りで測った）。そのため試験の 8 秒の内に収まるよう 1 秒の余裕を残した。
export const RECORD_DEADLINE_MS = 7000;
export const budgetReason = (budget = POLICY_BUDGET_MS) => `判定が時間の予算（${budget / 1000} 秒）の内に終わらなかった。分けて実行する。`;

// 予算を過ぎた時の判定（main の側。判定の lib を通さず、ファイルの有無と入力の形だけで決める）。
// - 案件（product.config.json がある）・無人（HARNESS_LOOP_ID か HARNESS_DRIVE_ID）・判定する文字列（コマンドか SQL）がある時: deny。
// - ハーネス本体の対話で、コマンドも SQL も無いツール（Write・Edit など）: 警告して続ける。ハーネスの保守で書きかけの判定のコードが遅くなっても、
//   編集のツールでそれを直せるようにするため（今の内部エラーの扱いと同じ）。関門を組み込む前の hook はこの組（ハーネス本体・対話・コマンドも SQL も無い）で
//   止める判定を持たない（productEditDenial は案件だけ、自律ループの保護は無人だけ、commandViolation はコマンドか SQL がある時だけ）ので、緩くならない。
export function budgetFallback(root, input, env, budget = POLICY_BUDGET_MS) {
  const call = toolCallOf(input);
  const base = { reason: null, tool: null, targets: [], command: "", warnings: [], timedOut: false, hardLimit: false, budgetExceeded: true };
  if (call.malformed) return { ...base, action: "deny", reason: budgetReason(budget) };
  const decision = { ...base, tool: call.tool, targets: call.targets, command: call.command };
  const judged = judgedTexts(call.tool, call.args, call.command).some((value) => typeof value === "string" && value.trim());
  const product = existsSync(join(root, "product.config.json"));
  // 書き込み先を読み切れない apply_patch は、コマンドが無くても続けない（判定の側では対話で ask。予算を過ぎた時は確かめられないので止める）。
  if (product || env.HARNESS_LOOP_ID || env.HARNESS_DRIVE_ID || judged || call.patchUnreadable) return { ...decision, action: "deny", reason: budgetReason(budget) };
  return { ...decision, action: "none", warnings: [`hookの判定が時間の予算（${budget / 1000} 秒）の内に終わりませんでした（ハーネス本体の対話で、コマンドの無いツールのため続行）。`] };
}

// 子へ渡す入力。判定（toolCallOf と細かい判定）が読むツールの引数の欄だけを残し、Write の content・Edit の old_string・new_string など
// 判定に使わない大きな欄を除く（子への受け渡しの時間を入力の大きさに比例させないため）。判定で読む引数の欄を足す時は JUDGED_FIELDS にも足す
// （tests/hook-gate.test.mjs で、子の判定と同じ process の判定 policyDecision が同じになることを確かめる）。上の階の欄（cwd など）はそのまま渡す。
const JUDGED_FIELDS = ["command", "cmd", "script", "query", "sql", "statement", "file_path", "filePath", "path", "filename", "fileName", "notebook_path", "notebookPath", "patch", "input"];
const TARGET_LISTS = ["replacements", "edits", "files"];
const TARGET_FIELDS = ["file_path", "filePath", "path"];
const pick = (value, fields) => Object.fromEntries(fields.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]));
export function judgedInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const key = input.toolArgs !== undefined && input.toolArgs !== null ? "toolArgs" : "tool_input";
  let args = input[key];
  // 文字列の引数は toolCallOf と同じく JSON として読む。読めない時（文字列をコマンドとみなす）や形の壊れた時はそのまま渡す。
  if (typeof args === "string") { try { args = JSON.parse(args); } catch { return input; } }
  if (!args || typeof args !== "object" || Array.isArray(args)) return input;
  const slim = pick(args, JUDGED_FIELDS);
  for (const field of TARGET_LISTS) {
    if (Array.isArray(args[field])) slim[field] = args[field].map((item) => item && typeof item === "object" ? pick(item, TARGET_FIELDS) : item);
  }
  const { toolArgs, tool_input, ...rest } = input;
  return { ...rest, [key]: slim };
}

// 子の stderr は、結果を返さずに終わった時の理由に添えるため、頭の少しだけ残す。
const JUDGE_STDERR_CHARS = 2000;
// 子の結果の 1 行の大きさの上限（字）。子はツールの名前・コマンド・対象を返さない（main が入力から求める）ので、結果は判定・理由・警告・配備の照合だけで小さい。
// 改行の無いまま上限を超えたら、読めない出力として内部エラーにする（改行を出さずに流し続ける子を待たない）。
export const JUDGE_OUTPUT_CHARS = 1_000_000;
const ACTIONS = new Set(["deny", "ask", "none"]);
// 子の 1 行が判定の結果の形か（action が deny・ask・none のオブジェクトで、警告と配備の照合が配列）。違えば内部エラー。
const judgedShape = (message) => Boolean(message) && typeof message === "object" && !Array.isArray(message) && ACTIONS.has(message.action) &&
  (message.reason === null || typeof message.reason === "string") && Array.isArray(message.warnings) && message.warnings.every((warning) => typeof warning === "string") &&
  (message.deployment === undefined || Array.isArray(message.deployment));
// 使わない子を止める（待たない）。
function releaseJudge(child) {
  if (!child || typeof child.kill !== "function") return;
  try { child.kill("SIGKILL"); } catch { /* 既に終わっている */ }
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
  child.unref();
}
// 結果を受けた普段の経路で、kill した子の終わりを短い上限つきで待つ（hook が終わった直後に子が残らないように。子の作業フォルダーは案件の外だが、
// 残った子が試験や利用者の次の操作と重ならないようにする）。予算を過ぎた経路では待たない。
export const JUDGE_EXIT_WAIT_MS = 250;
function judgeExited(child, limit = JUDGE_EXIT_WAIT_MS) {
  if (!child || typeof child.once !== "function" || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(done, limit);
    child.once("exit", () => { clearTimeout(timer); done(); });
  });
}
// 子へ渡す入力の cwd を絶対パスにする（子の作業フォルダーは案件の外なので、相対の cwd を main の作業フォルダーで読んだ時と同じ場所にする）。
function judgeRequestInput(input) {
  const slim = judgedInput(input);
  if (!slim || typeof slim !== "object" || Array.isArray(slim) || typeof slim.cwd !== "string" || isAbsolute(slim.cwd)) return slim;
  return { ...slim, cwd: resolve(slim.cwd) };
}

// hook の入口。判定の全体を子プロセスで走らせ、hook の起動（performance.now() の 0）から budget を過ぎたら子を kill して budgetFallback を返す。
// judge: 先に起こした子（tools/agent-hook.mjs がモジュールを読む前に startJudge で起こす）。無ければここで起こす。
// 硬い上限は子へ渡す前に main で見る（上限を超える大きな入力を子へ渡さない。判定の 0 と同じ関数と理由）。
// 子は 1 行の JSON で結果を返す（ツールの名前・コマンド・対象は返さず、main が入力から toolCallOf で求める）。結果の行が来ないまま子の stdout が閉じた時、
// 起動に失敗した時、読めない・形の違う・大きすぎる出力の時は、今の内部エラーと同じ扱い（案件では deny、ハーネス本体では警告して続ける）。
// 結果を受けた時も子を kill する（子の中の細かい判定の worker が native の待ちで止まり、子の終わりが遅れる時があるため）。
// none と決まった時だけ、main の側で配備の記録を書く（予算を過ぎた時は書かない）。返す値は policyDecision と同じ形と、予算を過ぎた時の budgetExceeded: true。
export async function policyWithinBudget(root, input, { env = process.env, budget = POLICY_BUDGET_MS, now = () => performance.now(), judge = null } = {}) {
  // 子へ渡す env: 無人の印と、編集の確認で drive の子を見分ける作業記録の ID（HARNESS_SESSION_ID）だけ。
  const unattendedEnv = { HARNESS_LOOP_ID: env.HARNESS_LOOP_ID ?? "", HARNESS_DRIVE_ID: env.HARNESS_DRIVE_ID ?? "", HARNESS_SESSION_ID: env.HARNESS_SESSION_ID ?? "" };
  const call = toolCallOf(input);
  const shape = call.malformed ? { tool: null, targets: [], command: "" } : { tool: call.tool, targets: call.targets, command: call.command };
  const over = call.malformed ? null : hardLimitDenial(call.tool, call.args, call.command, { root, targets: call.targets });
  if (over) {
    releaseJudge(judge);
    return { action: "deny", reason: over, ...shape, warnings: [], timedOut: false, hardLimit: true };
  }
  let judged = null;
  const outcome = await new Promise((resolve) => {
    let settled = false, child = null, pending = "", errors = "";
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 子の終わりを待たない（kill して stdio を閉じ、event loop に残さない）。
      releaseJudge(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ budgetExceeded: true }), Math.max(0, budget - now()));
    try {
      const started = judge ?? startJudge();
      if (started.failure) return finish({ error: started.failure.message });
      child = judged = started;
      child.on("error", (error) => finish({ error: error?.message ?? String(error) }));
      // 先に起こした子が、依頼を書く前に起動に失敗した・終わった時（その時の error・close はもう過ぎている）。
      const failed = child.startFailures?.[0];
      if (failed || child.exitCode !== null || child.signalCode !== null) return finish({ error: failed?.message ?? `判定の子プロセスが依頼の前に終わりました（終了コード ${child.exitCode ?? child.signalCode}）` });
      child.stdin.on("error", () => { /* 子が先に終わった時の書き込みの失敗。結果は close で決める */ });
      child.stdout.setEncoding("utf8");
      // 改行は新しい塊の中だけで探す（貯めた出力の全体を探し直さない）。
      child.stdout.on("data", (chunk) => {
        const end = chunk.indexOf("\n");
        if (end < 0) {
          pending += chunk;
          if (pending.length > JUDGE_OUTPUT_CHARS) finish({ error: `判定の子プロセスの出力が ${JUDGE_OUTPUT_CHARS} 字を超えても 1 行になりませんでした` });
          return;
        }
        const line = pending + chunk.slice(0, end);
        if (line.length > JUDGE_OUTPUT_CHARS) return finish({ error: `判定の子プロセスの出力が ${JUDGE_OUTPUT_CHARS} 字を超えました` });
        let message;
        try { message = JSON.parse(line); } catch { return finish({ error: "判定の子プロセスの出力を読めません" }); }
        if (message && typeof message === "object" && !Array.isArray(message) && typeof message.judgeError === "string") return finish({ error: message.judgeError });
        if (!judgedShape(message)) return finish({ error: "判定の子プロセスの結果の形が違います" });
        finish({ decision: { ...message, ...shape } });
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { if (errors.length < JUDGE_STDERR_CHARS) errors += chunk; });
      child.on("close", (code, signal) => {
        const detail = errors.trim().split("\n").find((line) => line.trim())?.trim().slice(0, 300);
        finish({ error: `判定の子プロセスが結果を返さずに終わりました（終了コード ${code ?? signal}）${detail ? `: ${detail}` : ""}` });
      });
      child.stdin.end(JSON.stringify({ root, input: judgeRequestInput(input), env: unattendedEnv }));
    } catch (error) { finish({ error: error?.message ?? String(error) }); }
  });
  if (outcome.budgetExceeded) return budgetFallback(root, input, unattendedEnv, budget);
  // 予算の内に終わった経路（結果・内部エラー）では、kill した子の終わりを短く待つ。
  await judgeExited(judged);
  if (outcome.error) {
    const fallback = budgetFallback(root, input, unattendedEnv, budget);
    if (existsSync(join(root, "product.config.json")) || fallback.tool === null) return { ...fallback, budgetExceeded: false, action: "deny", reason: "コマンドを判定できないため止めました: " + outcome.error };
    return { ...fallback, budgetExceeded: false, action: "none", warnings: ["hookの判定で内部エラー（ハーネス本体のため続行）: " + outcome.error] };
  }
  return finishDecision(root, outcome.decision);
}

// ---- 会話の持ち主----
// hook の各事件で、会話の持ち主の台帳（work-claims.mjs）を更新する補助と、別の会話の未コミットの編集との重なりの確認。
// 案件（product.config.json がある）だけで動く（setup していない案件・ハーネス本体では台帳を書かない。編集の追跡と同じ範囲）。
// どれも例外を投げない（失敗した時は何もしない。hook の今の出力を変えない）。
const productRoot = (root) => existsSync(join(root, "product.config.json"));
const foldName = process.platform === "win32" ? (value) => value.toLowerCase() : (value) => value;
// 作業記録の ID（work/sessions/ のファイル名から .md を除いた物）として受け付ける形。パスの区切りと . / .. は受け付けない。
const SESSION_NAME = /^(?!\.{1,2}$)[^\\/:*?"<>|\0\r\n]{1,200}$/;
// 重なりの確認の git の上限。開始時の文の git の 1 回の上限（work-state.mjs の GIT_CALL_TIMEOUT）と同じ水準。
const OVERLAP_GIT_MS = 2500;
const STATE_LABEL = { responding: "応答中", idle: "応答を終えた", stale: "止まっている" };

function sessionNames(root) {
  try {
    return readdirSync(join(root, "work", "sessions")).filter((name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md")
      .map((name) => name.slice(0, -3)).filter((name) => SESSION_NAME.test(name));
  } catch { return []; }
}
function sessionFields(root, name) {
  if (!SESSION_NAME.test(String(name ?? ""))) return {};
  try { return parseFrontmatter(readFileSync(join(root, "work", "sessions", `${name}.md`), "utf8")); } catch { return {}; }
}
function sessionModified(root, name) {
  try { return statSync(join(root, "work", "sessions", `${name}.md`)).mtimeMs; } catch { return -1; }
}
// その作業記録が、会話の id が同じ会話（provider は問わない。Copilot の 2 か所の hook）に既に結ばれているか。
function ownedBySameConversation(root, workSession, id) {
  const ledger = readClaims(root);
  const owner = ledger.sessions[workSession]?.owner;
  return Boolean(owner && ledger.conversations[owner]?.id === id);
}
async function bindHook(root, conversation, workSession, via, now) {
  if (ownedBySameConversation(root, workSession, conversation.id)) {
    // 記録の書き込みを確かめた時（via: hook）は、結び付けは変えずに最後に記録を書いた会話だけ残す（別の会話の予定の確定が奪わないように）。
    if (via === "hook") await markRecorded(root, { ...conversation, workSession, now });
    return { workSession, bound: false };
  }
  await bindConversation(root, { ...conversation, workSession, via, now });
  return { workSession, bound: true };
}

// 会話の状態を更新する（state: "responding" | "idle"）。会話の ID が無い・案件でない時は何もしない。
export async function touchHookConversation(root, input, state, { now } = {}) {
  try {
    const conversation = conversationFromHookInput(input);
    if (!conversation || !productRoot(root)) return null;
    return await touchConversation(root, { ...conversation, state, now });
  } catch { return null; }
}

// 依頼の文に、進行中の作業記録の ID（ファイル名から .md を除いた物）がそのまま含まれていれば、その会話をその作業記録に結ぶ（via: "prompt"）。
// ID の前後が英数字・_・- に続く時（別の ID の一部）は数えない。部分一致・題名では結ばない。当たる進行中の作業記録が 1 つでない時は結ばない
// （長い ID に含まれる短い ID は、長い方が当たっていれば数えない）。git は起動しない。
export function promptSessionIds(text, names) {
  const source = String(text ?? "");
  const edge = /[A-Za-z0-9_-]/;
  const occurs = (name) => {
    for (let at = source.indexOf(name); at >= 0; at = source.indexOf(name, at + 1)) {
      const before = source[at - 1], after = source[at + name.length];
      if (!(before && edge.test(before)) && !(after && edge.test(after))) return true;
    }
    return false;
  };
  const found = names.filter((name) => name && occurs(name));
  return found.filter((name) => !found.some((other) => other !== name && other.includes(name)));
}
export async function bindFromPrompt(root, input, prompt, { now } = {}) {
  try {
    const conversation = conversationFromHookInput(input);
    if (!conversation || !productRoot(root) || !String(prompt ?? "").trim()) return null;
    const active = promptSessionIds(prompt, sessionNames(root)).filter((name) => sessionFields(root, name).status === "active");
    if (active.length !== 1) return null;
    return await bindHook(root, conversation, active[0], "prompt", now);
  } catch { return null; }
}

// ---- 結ぶ予定（環境に会話の ID が無い provider（Copilot など）と、CLI 自身は結ばない intake create）----
// 予定は環境の会話の ID の有無に依らず残す。CLI が環境から結んだ後の確定は、同じ会話の結び付けなので何もしない（bindHook）。
// PreToolUse で、実行しようとするコマンドが記録の CLI（session start・checkpoint・close・claim、intake create）なら、
// その会話の「結ぶ予定」（種類・ID・時刻）を .harness/runtime/claims/pending/ に残す。次の hook の事件（同じ会話の PreToolUse・Stop・依頼）で、
// 作業記録が予定の後に更新された（--id があればそのファイル、start・intake create なら予定の後に新しく作られた作業記録が 1 つだけ）のを確かめてから結ぶ（via: "hook"）。
// claim も成功のたびに作業記録へ「引継ぎ」の塊を足すので、他と同じく更新時刻だけで確かめる（失敗した claim では結ばない）。
// 確かめられない時は結ばない。Stop・依頼の事件では予定を消す（応答が終わり、コマンドは終わっている）。PreToolUse では PLAN_TTL_MS まで残す
// （並べて呼んだツールの PreToolUse が、コマンドの実行より先に来ることがあるため）。
const PLAN_TTL_MS = 10 * 60 * 1000;
const PLAN_EXISTING_LIMIT = 5000;
const planFile = (root, id) => join(root, ".harness", "runtime", "claims", "pending", `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.json`);
const RECORD_CLI = /(?:^|[\s;&|(])node(?:\.exe)?\s+(?:\.[\\/])?tools[\\/]harness\.mjs\s+(?:session\s+(start|checkpoint|close|claim)|intake\s+(create))(?=\s|$)([^\n;&|]*)/;
// コマンドから結ぶ予定の形を読む。当たらなければ null。--id の要る操作で --id が無い・形が違う時も null。
export function bindingPlanOf(command) {
  const match = RECORD_CLI.exec(String(command ?? ""));
  if (!match) return null;
  const verb = match[1] ?? "intake-create";
  if (verb === "start" || verb === "intake-create") return { kind: "new", verb };
  const id = /(?:^|\s)--id(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/.exec(match[3] ?? "");
  const value = id ? (id[1] ?? id[2] ?? id[3]).trim() : "";
  return value && SESSION_NAME.test(value) ? { kind: "session", verb, id: value } : null;
}
export async function noteBindingPlan(root, input, command, { now } = {}) {
  try {
    const conversation = conversationFromHookInput(input);
    const plan = bindingPlanOf(command);
    if (!conversation || !plan || !productRoot(root)) return null;
    const at = new Date(now ?? Date.now()).toISOString();
    const content = { schemaVersion: 1, ...plan, at, ...(plan.kind === "new" ? { existing: sessionNames(root).slice(0, PLAN_EXISTING_LIMIT) } : {}) };
    await atomicWrite(planFile(root, conversation.id), `${JSON.stringify(content)}\n`);
    return content;
  } catch { return null; }
}
// 予定の後に書かれた作業記録の ID（確かめられなければ null）。
function plannedTarget(root, plan, atMs) {
  const written = (name) => sessionModified(root, name) >= atMs - 50;
  const names = sessionNames(root);
  if (plan.kind === "session") {
    if (typeof plan.id !== "string" || !SESSION_NAME.test(plan.id)) return null;
    // CLI と同じく、完全一致が無ければ前方一致が 1 つだけの時に当てる。
    const matches = names.includes(plan.id) ? [plan.id] : names.filter((name) => name.startsWith(plan.id));
    if (matches.length !== 1) return null;
    return written(matches[0]) ? matches[0] : null;
  }
  if (plan.kind === "new") {
    const before = new Set(Array.isArray(plan.existing) ? plan.existing : []);
    const created = names.filter((name) => !before.has(name) && written(name));
    return created.length === 1 ? created[0] : null;
  }
  return null;
}
// 予定の後の書き込みが、別の会話（会話の id が違う）の記録だった時に真。台帳で作業記録に最後に記録を書いた会話がほかの会話で、
// その記録が予定の後で、作業記録のファイルがその記録より後に変わっていない時（この会話の記録の CLI は失敗し、別の会話の記録だけが書いた）。
// 確かめられない（台帳に最後の記録が無い）時は今のまま（予定の後の書き込みで結ぶ）。
function writtenByOther(root, target, conversation, atMs) {
  const last = lastRecordOf(readClaims(root), target);
  if (!last || last.id === conversation.id) return false;
  const recordedMs = Date.parse(last.at);
  return Number.isFinite(recordedMs) && recordedMs >= atMs - 50 && sessionModified(root, target) <= recordedMs + 5;
}
// event: "policy" | "stop" | "route"。戻り値は結んだ時 { workSession, bound }、それ以外は null。
export async function confirmBindingPlan(root, input, { event = "policy", now } = {}) {
  try {
    const conversation = conversationFromHookInput(input);
    if (!conversation || !productRoot(root)) return null;
    const file = planFile(root, conversation.id);
    let plan;
    try { plan = JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
    const drop = () => { try { unlinkSync(file); } catch { /* 既に消えている */ } };
    const atMs = Date.parse(plan?.at ?? "");
    const target = Number.isFinite(atMs) && plan && typeof plan === "object" ? plannedTarget(root, plan, atMs) : null;
    if (!target) {
      if (event !== "policy" || !Number.isFinite(atMs) || new Date(now ?? Date.now()).getTime() - atMs > PLAN_TTL_MS) drop();
      return null;
    }
    drop();
    if (writtenByOther(root, target, conversation, atMs)) return null;
    return await bindHook(root, conversation, target, "hook", now);
  } catch { return null; }
}

// ---- 別の会話の未コミットの編集との重なり（決めること 4）----
// 編集ツールの書き込み先のうち製品の変更（案件の中で docs/・work/ の外。productChangeNames）が、台帳で別の会話の未コミットの一覧にあり、
// 今も git の作業ツリーで変更がある時、理由の文を返す（止めないなら null）。台帳は 1 回だけ読み、書き込み先は集合で引く（dirtyIndexOfOthers）。
// 台帳に当たらない編集では git を起動しない。当たった時だけ git status を 1 回呼ぶ。
// git が時間内に終わらない（上限 OVERLAP_GIT_MS）時は、「今も未コミット」を確かめられないまま台帳に当たっているので、止める側に倒す
// （対話は ask、無人は deny。理由の文に確かめられなかったことを書く）。黙って通すと、負荷の高い時に限って別の会話の編集を上書きしうるため。
// git が無い・git の管理外・git が失敗した時は止めない（git を読めない案件では台帳の未コミットの一覧が減らず、確かめようが無いため。今のまま）。
// 同じ会話（id が同じ。provider は問わない）は数えない。
// options.runGit(argv, { timeout }) で git の呼び出しを差し替えられる（試験用。戻り値は spawnSync の形 { error, status, signal, stdout }）。
const defaultOverlapGit = (argv, { timeout }) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(key)));
  return spawnSync("git", argv, { encoding: "utf8", env, timeout, windowsHide: true, shell: false });
};
// 戻り値: { dirty: 変更のある相対パス（畳んだ形）の配列 } か { timedOut: true } か null（git を読めない）。
function gitDirtyPaths(root, names, runGit = defaultOverlapGit) {
  let result;
  try { result = runGit(["--no-optional-locks", "-C", root, "status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--", ...names], { timeout: OVERLAP_GIT_MS }); }
  catch { return null; }
  if (/ETIMEDOUT/.test(String(result?.error?.code ?? result?.error ?? "")) || (result?.signal && result?.status === null)) return { timedOut: true };
  if (!result || result.error || result.status !== 0) return null;
  return { dirty: String(result.stdout ?? "").split("\0").filter((token) => token.length >= 4).map((token) => foldName(token.slice(3))) };
}
function overlapReason(root, hits, { unconfirmed = false } = {}) {
  const names = [...new Set(hits.map((hit) => hit.name))];
  const shown = names.slice(0, 3).join("、") + (names.length > 3 ? ` ほか${names.length - 3}件` : "");
  const other = hits[0].other;
  const owners = new Set(hits.map((hit) => hit.other.key));
  const title = other.workSession ? (String(sessionFields(root, other.workSession).title ?? "").trim() || other.workSession) : null;
  const who = other.workSession ? `作業記録「${title}」（${other.workSession}）を持つ会話` : "作業記録を持たない会話";
  const more = owners.size > 1 ? `（ほか${owners.size - 1}つの会話）` : "";
  const take = other.workSession ? `node tools/harness.mjs session claim --id ${other.workSession} で引き継ぐ` : "相手の会話で作業記録に記録してから引き継ぐ";
  return [
    `別の会話が未コミットで編集中のファイルです（${shown}）。相手: ${who}・${STATE_LABEL[other.state] ?? "状態不明"}・最後に見えた ${seenLabel(other.lastSeen)}${more}。`,
    ...(unconfirmed ? [`git が ${OVERLAP_GIT_MS / 1000} 秒以内に終わらず、今も未コミットかを確かめられませんでした（台帳では未コミット）。`] : []),
    `取りうる手: 相手の会話で続ける／${take}／作業記録ごとに worktree を分ける。`,
  ].join("\n");
}
export async function overlapCheck(root, tool, targets, input, { now, runGit } = {}) {
  try {
    const names = await productChangeNames(root, tool, targets, input);
    if (!names.length) return null;
    const othersOf = dirtyIndexOfOthers(readClaims(root), conversationFromHookInput(input) ?? {}, now);
    const hits = [];
    for (const name of new Set(names)) for (const other of othersOf(name)) hits.push({ name, other });
    if (!hits.length) return null;
    const status = gitDirtyPaths(root, [...new Set(hits.map((hit) => hit.name))], runGit);
    if (!status) return null;
    if (status.timedOut) return overlapReason(root, hits, { unconfirmed: true });
    const exact = new Set(status.dirty);
    const live = hits.filter((hit) => {
      const name = foldName(hit.name);
      return exact.has(name) || status.dirty.some((path) => path.endsWith(`/${name}`));
    });
    return live.length ? overlapReason(root, live) : null;
  } catch { return null; }
}
