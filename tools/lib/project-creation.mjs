import { lstat, mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { assertUnlinkedPath } from './scaffold-output.mjs';
import { atomicWrite, sha256 } from './shared.mjs';
import { readCreationSource } from './distribution.mjs';

export const BOOTSTRAP_PATH = 'harness/project-bootstrap.json';
export const GENERATION_MARKER = '.harness/project-generation.json';
const inputs = ['.gitignore','package.json','package-lock.json', ...['DATABRICKS','FRONTEND','QUALITY','SECURITY'].map(n=>`docs/product/standards/${n}.md`)];
const expected = [...inputs,'README.md','docs/product/README.md'].sort();
const MAX_FILE = 1024 * 1024;
async function info(path) { try { return await lstat(path); } catch(e) { if(e.code==='ENOENT') return null; throw e; } }
async function boundedRead(path, limit=MAX_FILE) {
  await assertUnlinkedPath(path);
  const before = await lstat(path);
  if (!before.isFile() || before.nlink!==1 || before.size>limit) throw new Error('Input must be a bounded regular unlinked file.');
  const handle = await open(path,'r');
  try {
    const stat = await handle.stat();
    if (stat.ino!==before.ino || stat.dev!==before.dev || stat.size!==before.size) throw new Error('Input changed while reading.');
    const buffer = Buffer.alloc(limit+1); let size=0;
    while(size<buffer.length) { const part=await handle.read(buffer,size,buffer.length-size,size); if(!part.bytesRead) break; size+=part.bytesRead; }
    if(size>limit) throw new Error('Input limit exceeded.');
    return new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,size));
  } finally { await handle.close(); }
}

export async function buildProjectBootstrap(root) {
  if (await info(join(root,'product.config.json'))) throw new Error('Prepare bootstrap in the harness source, not a product.');
  const files={};
  for(const path of inputs) files[path]=(await boundedRead(join(root,path))).replaceAll('\r\n','\n');
  files['README.md']='# 開発案件\n\nClaude CodeまたはGitHub Copilotでこのフォルダーを作業対象にし、やりたいことを日本語で伝えてください。要件・設計はdocs/product、全体計画・タスク・証拠はworkに残します。\n\n導入手順はdocs/harness/operations/NEW_PROJECT.md、日常利用はdocs/USAGE.md、更新はdocs/harness/operations/SAFE_LOCAL_UPDATE.mdを参照してください。\n';
  files['docs/product/README.md']='# 案件の要件・設計\n\nまだ製品要件・設計は確定していません。要件、全体設計、機能、画面、データ、API、環境、運用を意味別の正本として保存します。ハーネス自体の設計はdocs/harnessで管理します。\n\n## 文書の名前\n\n- 形 3 の要件の組（新しい製品・機能の依頼）では、設計の文書を ID ごとに `<役割>/<ID>-<題>.md`（例: `functions/FN-01-売上の訂正.md`、`ui/UI-02-訂正の入力.md`）、テスト仕様を要求ごとに `tests/REQ-NN-<題>-テスト仕様.md` にします。依頼のたびには作らず、同じ機能を変える依頼は同じ文書を書き換えます。\n- 形 2 の要件の機能ごとの文書は `<役割>/<機能名>-<種類>.md`（例: `ui/売上訂正-画面設計.md`）、製品に1つの文書は `<種類>.md`（例: `architecture/全体設計.md`）にします。\n- 機能名は日本語の業務名にし、日時・ID・英字の略称を付けません。\n- `intake/` の日時付きのフォルダーは道具の依頼記録で、設計書ではありません。\n';
  return {schemaVersion:1, files};
}
export function validateProjectBootstrap(value) {
  if(!value || value.schemaVersion!==1 || Object.keys(value).sort().join(',')!=='files,schemaVersion' || !value.files || Array.isArray(value.files) || JSON.stringify(Object.keys(value.files).sort())!==JSON.stringify(expected)) throw new Error('Invalid project bootstrap schema or exact path set.');
  for(const text of Object.values(value.files)) if(typeof text!=='string' || Buffer.byteLength(text)>MAX_FILE) throw new Error('Invalid project bootstrap content.');
  return value.files;
}

// Read-only preflight, also used before shell prerequisite installation.
export async function assertSetupEntry(root) {
  root=resolve(root); await assertUnlinkedPath(root);
  const marker=join(root,GENERATION_MARKER);
  if(await info(marker)) {
    const state=JSON.parse(await boundedRead(marker));
    if(state.schemaVersion!==1 || state.status!=='complete') throw new Error('生成が未完了です。既存出力を保持し、create-projectで別の未作成先へ再生成してください。');
  }
  const product=join(root,'product.config.json');
  if(await info(product)) { await boundedRead(product); return; }
  const work=join(root,'work');
  if(!(await info(work))) return;
  let count=0;
  async function visit(path,depth=0) {
    if(++count>10000 || depth>16) throw new Error('Initial work inventory limit exceeded.');
    await assertUnlinkedPath(path);
    const item=await lstat(path);
    if(!item.isDirectory()) throw new Error('初回setupに既存workがあります。履歴を保持し、create-projectで別の案件先へ生成してください。');
    for(const entry of await readdir(path,{withFileTypes:true})) {
      const child=join(path,entry.name); await assertUnlinkedPath(child);
      if(entry.isDirectory()) await visit(child,depth+1);
      else if(!entry.isFile() || !['README.md','.gitkeep'].includes(entry.name)) throw new Error('初回setupに既存workがあります。履歴を保持し、create-projectで別の案件先へ生成してください。');
    }
  }
  await visit(work);
}

// 案件名の規則（createProject と tools/new-project.mjs で共有する）。
export function isProjectName(name) {
  return /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name??'') && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name);
}

export async function createProject(options) {
  if(typeof options.source!=='string' || !options.source || typeof options.target!=='string' || !options.target || !isProjectName(options.name)) throw new Error('source、未作成のtarget、英小文字から始まり英小文字・数字で終わる1〜63文字のproject nameを指定してください。');
  const source=resolve(options.source), target=resolve(options.target);
  const a=source.toLowerCase(), b=target.toLowerCase();
  if(a===b || a.startsWith(b+sep) || b.startsWith(a+sep)) throw new Error('Source and target must not overlap.');
  await assertUnlinkedPath(target);
  if(await info(target)) throw new Error('Target already exists; nothing was overwritten.');
  if(!(await lstat(dirname(target))).isDirectory()) throw new Error('Target parent must exist.');
  const release=await readCreationSource(source);
  const raw=release.contents.get(BOOTSTRAP_PATH);
  if(!raw || raw.length>12*MAX_FILE) throw new Error('This release has no supported project bootstrap. Use a newer reviewed release.');
  const files=validateProjectBootstrap(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)));
  const payload=new Map(release.contents);
  for(const path of expected) {
    if([...payload.keys()].some(p=>p.toLowerCase()===path.toLowerCase())) throw new Error('Bootstrap collides with managed payload.');
    payload.set(path,Buffer.from(files[path]));
  }
  const pkg=JSON.parse(files['package.json']), lock=JSON.parse(files['package-lock.json']);
  if(!pkg || Array.isArray(pkg) || !lock || Array.isArray(lock) || !lock.packages?.['']) throw new Error('Invalid bootstrap package or lock.');
  pkg.name=options.name; lock.name=options.name; lock.packages[''].name=options.name;
  for(const [path,value] of [['package.json',pkg],['package-lock.json',lock]]) payload.set(path,Buffer.from(JSON.stringify(value,null,2)+'\n'));
  payload.set('harness/base-release.json',Buffer.from(JSON.stringify(release.manifest,null,2)+'\n'));
  const outputHashes=Object.fromEntries([...payload].map(([p,bytes])=>[p,sha256(bytes)]));
  const state={schemaVersion:1,status:'preparing',name:options.name,version:release.manifest.version,manifestSha256:release.manifestSha256,fileCount:payload.size,outputSha256:sha256(JSON.stringify(outputHashes))};
  const modes=new Map(release.manifest.managedFiles.map(f=>[f.path,f.executable]));
  // No source imports, shell commands, authentication or network requests.
  await assertUnlinkedPath(target); await mkdir(target);
  await mkdir(join(target,'.harness'));
  await writeFile(join(target,GENERATION_MARKER),JSON.stringify(state,null,2)+'\n',{flag:'wx'});
  try {
    for(const [path,bytes] of payload) {
      const destination=join(target,path); await assertUnlinkedPath(destination);
      await mkdir(dirname(destination),{recursive:true});
      await assertUnlinkedPath(destination);
      const executable=modes.get(path);
      await writeFile(destination,bytes,{flag:'wx',mode:executable?0o755:0o644});
    }
    for(const [path,bytes] of payload) {
      const destination=join(target,path); await assertUnlinkedPath(destination);
      const stat=await lstat(destination);
      if(!stat.isFile() || stat.nlink!==1 || stat.size!==bytes.length || sha256(await readFile(destination))!==sha256(bytes)) throw new Error('Generated bytes changed before completion.');
    }
    await boundedRead(join(target,GENERATION_MARKER));
    await atomicWrite(join(target,GENERATION_MARKER),JSON.stringify({...state,status:'complete'},null,2)+'\n');
  } catch(error) { throw new Error(`生成は未完了です。出力を削除せず保持しました: ${target}; ${error.message}`); }
  return {status:'ファイル生成完了・setup未実行',target,name:options.name,version:release.manifest.version,files:payload.size,next:`生成先を作業対象にして node tools/harness.mjs setup --project-name ${options.name} --skip-agent-skills を実行してください。認証・依存導入・配備は行っていません。`};
}
