#!/usr/bin/env node
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProjectBootstrap, BOOTSTRAP_PATH } from './lib/project-creation.mjs';
import { assertUnlinkedPath } from './lib/scaffold-output.mjs';
import { atomicWrite } from './lib/shared.mjs';
try {
  if(process.argv.slice(2).join(' ')!=='--write') throw new Error('保守用: --writeで初回bootstrapを再生成し、差分・試験後に新版としてstampしてください。');
  const root=dirname(dirname(fileURLToPath(import.meta.url))), path=join(root,BOOTSTRAP_PATH);
  await assertUnlinkedPath(path);
  await atomicWrite(path,JSON.stringify(await buildProjectBootstrap(root),null,2)+'\n');
  console.log('初回bootstrapを生成しました。stamp・公開は未実施です。');
} catch(error) { console.error(error.message); process.exitCode=2; }
