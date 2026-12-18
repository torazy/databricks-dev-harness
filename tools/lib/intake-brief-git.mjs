// 骨子の段の依頼を作る時に、出どころの分からない組の文書を Git で分ける（作成の時の 1 回だけ読む。点検と hook の中では Git を読まない）。
// Git を読むモジュール（git-state.mjs）を hook の読み込みの連鎖に入れないため、intake-brief.mjs には置かず、
// 依頼を作る道具（tools/lib/intake.mjs の createIntake）だけがここを読み込んで、existingDocumentsAtCreate に渡す。
import { readTrackedPaths, readUncommittedPaths } from "./git-state.mjs";

const fold = (text) => String(text ?? "").normalize("NFC").toLowerCase();

/**
 * 作成の時に既にあった文書（documents。案件の根からの相対パス）を、Git で 3 つに分ける。
 * - uncommitted: 未追跡か HEAD から変わった文書（この会話で書いた物の手掛かり）。
 * - committed: 追跡済み（git ls-files で確かめた物）で、HEAD から変わっていない文書の数。
 * - ignored: 追跡済みでも未追跡・変更ありでもない文書（無視の対象。commit されたことが無いので、前からある正本とは確かめられない）。
 * Git が無い・管理外・commit が無い・読めない時は counted: false（数えず、印だけ）。
 * @param {string} root
 * @param {string[]} documents
 * @param {string[]} directories  見る置き場（案件の根からの相対パス）
 * @returns {{ counted: true, committed: number, uncommitted: string[], ignored: string[] } | { counted: false, reason: string }}
 */
export function uncommittedAtCreate(root, documents, directories) {
  try {
    const changed = readUncommittedPaths(root, directories);
    if (changed.reason) return { counted: false, reason: changed.reason };
    const tracked = readTrackedPaths(root, directories);
    if (tracked.reason) return { counted: false, reason: tracked.reason };
    const changedSet = new Set(changed.paths.map(fold));
    const trackedSet = new Set(tracked.paths.map(fold));
    const uncommitted = documents.filter((path) => changedSet.has(fold(path)));
    const ignored = documents.filter((path) => !changedSet.has(fold(path)) && !trackedSet.has(fold(path)));
    return { counted: true, committed: documents.length - uncommitted.length - ignored.length, uncommitted, ignored };
  } catch { return { counted: false, reason: "error" }; }
}
