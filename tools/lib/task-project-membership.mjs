// Limited index read: never call inspectProject() from taskRecords().
import { exists, pathInside } from './shared.mjs';
import { reader, digest } from './delivery-assurance.mjs';

export async function taskProjectMembership(root) {
  if (!await exists(pathInside(root,'work/project.json'))) return {ids:new Set(),revision:null};
  const bytes=await (await reader(root))('work/project.json');
  const index=JSON.parse(bytes.toString('utf8'));
  const {shape}=await import('./project-index.mjs');
  shape(index);
  if(index.schemaVersion!==1 || typeof index.projectId!=='string' || !index.projectId || !Array.isArray(index.taskLinks) || index.taskLinks.length>5000) throw new Error('Invalid project task membership.');
  const ids=new Set();
  for(const link of index.taskLinks){
    if(!link || typeof link.taskId!=='string' || !/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/.test(link.taskId) || ids.has(link.taskId) || !Array.isArray(link.designIds) || !link.designIds.length) throw new Error('Invalid or duplicate project task membership.');
    ids.add(link.taskId);
  }
  return {ids,revision:digest(bytes)};
}
