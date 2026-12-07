// 製品文書の形（front matter の doc_format）を読む。ハーネスのほかのモジュールに依存しない末端のモジュール（node の組み込みだけを読む）。
// 形 2: 依頼ごとの設計書。形 3: 製品に 1 組の要件の正本（まとまりの文書と共有の正本）。
// どちらでもない（front matter が無い・doc_format が無い・2 と 3 以外）は null。
import { open } from 'node:fs/promises';

// hook（終了時の点検の要否・要件の正本の組の指紋）がファイルの形を確かめる時の上限。
// 1 つの文書から読む先頭のバイト数（front matter の doc_format を見つけられる量。front matter がこれより長い文書は形 3 と数えない）と、
// 形を確かめるために読む文書の数。
export const FORMAT_HEAD_BYTES = 4 * 1024;
export const FORMAT_READ_LIMIT = 2000;
// 形を確かめる時に同時に開くファイルの数（1 件ずつ開くと開く待ちが積み重なる。Windows で 1 件 1 ミリ秒前後）。
export const FORMAT_READ_BATCH = 32;
// stop の hook の起動からの持ち時間（hook の timeout は Claude Code・Copilot とも 10 秒）。終了時に組の指紋を取り直す時間と、
// 終了時の点検（requirements-stop.mjs）の締め切りは、どちらもこの残りの内に収める。
export const STOP_HOOK_BUDGET_MS = 8000;

function normalize(text) {
  return String(text ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

// front matter（先頭の --- から次の --- まで）の中身。無ければ null。BOM と CRLF は受け付ける。
export function frontMatterBlock(text) {
  const normalized = normalize(text);
  if (!normalized.startsWith('---\n')) return null;
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return null;
  return normalized.slice(4, end + 1);
}

// front matter の 1 つの欄の値（引用符を外す）。無ければ null。
export function frontMatterValue(text, key) {
  const block = frontMatterBlock(text);
  if (block === null) return null;
  const escaped = String(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`^${escaped}:[ \\t]*(.*?)[ \\t]*$`, 'm'));
  if (!match) return null;
  const value = match[1].replace(/^(["'])(.*)\1$/, '$2');
  return value;
}

// doc_format がちょうど 2 か 3 の時だけ、その数を返す。それ以外は null。
export function documentFormat(text) {
  const block = frontMatterBlock(text);
  if (block === null) return null;
  const match = block.match(/^doc_format:[ \t]*(["']?)([23])\1[ \t]*$/m);
  return match ? Number(match[2]) : null;
}

export function isFormat3Document(text) {
  return documentFormat(text) === 3;
}

// ファイルが形 3 の文書か。先頭の FORMAT_HEAD_BYTES だけを読む（大きな文書を全部読まない）。読めない物は false。
export async function isFormat3File(path) {
  let handle;
  try {
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(FORMAT_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, FORMAT_HEAD_BYTES, 0);
    return isFormat3Document(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch { return false; }
  finally { await handle?.close().catch(() => {}); }
}
