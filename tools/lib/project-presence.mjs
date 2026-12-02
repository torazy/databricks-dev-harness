import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
async function present(root,path){
  try {await lstat(join(root,path));return true;}
  catch(error){if(error.code==='ENOENT')return false;throw error;}
}
// Once migrated, deleting only the index cannot downgrade any gate to legacy.
export async function indexedProject(root){
  return await present(root,'product.config.json') || await present(root,'work/project.json') || await present(root,'work/project-state') || await present(root,'.harness/runtime/project-index-required.json');
}
// 配布される試験が、案件の持ち物（README.md・package.json・.gitignore・work/ など）を検査するかを決める。
// product.config.json は setup で初めてでき、.harness/project-generation.json は create-project が必ず書く（開発元には無い）。
// project-creation.mjs の GENERATION_MARKER と同じ名前（重い import を避けて写しを持つ。食い違いは試験で防ぐ）。
export const PROJECT_MARKERS = ['product.config.json', '.harness/project-generation.json'];
export async function isHarnessSource(root){
  for(const marker of PROJECT_MARKERS) if(await present(root,marker)) return false;
  return true;
}
