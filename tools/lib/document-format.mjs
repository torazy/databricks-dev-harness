// 製品文書の形（front matter の doc_format）を読む。依存の無い末端のモジュール。
// 形 2: 依頼ごとの設計書。形 3: 製品に 1 組の要件の正本（まとまりの文書と共有の正本）。
// どちらでもない（front matter が無い・doc_format が無い・2 と 3 以外）は null。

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
