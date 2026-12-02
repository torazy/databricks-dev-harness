import { reader, digest } from './delivery-assurance.mjs';

// Bounded repo-local reads only. A digest is neither approval nor a review verdict.
export async function hashArtifacts(root, paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 64 ||
      paths.some(p => typeof p !== 'string') || new Set(paths.map(p => p.toLowerCase())).size !== paths.length) {
    throw new Error('Specify 1..64 unique relative artifact paths.');
  }
  const read = await reader(root);
  const artifacts = [];
  for (const path of paths) artifacts.push({ path, sha256: digest(await read(path)) });
  // A fresh reader must not reuse the first pass cache when checking for drift.
  const reread = await reader(root);
  for (const ref of artifacts) {
    if (digest(await reread(ref.path)) !== ref.sha256) throw new Error('Artifact changed during hash capture.');
  }
  return { artifacts, executionAuthorized: false, certifiesReview: false };
}
