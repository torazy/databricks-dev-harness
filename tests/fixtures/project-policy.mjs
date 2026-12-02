// Minimal, explicit installed-policy inputs for test-owned temporary projects.
import { mkdir, writeFile, access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
export async function policyFixture(root) {
  for(const [path,text] of Object.entries({
    'AGENTS.md':'# Synthetic operating policy\n',
    'harness.config.json':'{"schemaVersion":1}\n',
    'tools/agent-hook.mjs':'// Synthetic hook\n',
    'tools/harness.mjs':'// Synthetic CLI\n',
  })) {
    try { await access(join(root,path)); continue; } catch(error) { if(error.code!=='ENOENT') throw error; }
    await mkdir(dirname(join(root,path)),{recursive:true}); await writeFile(join(root,path),text);
  }
}
