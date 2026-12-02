#!/usr/bin/env node
import { resolve } from 'node:path';
import { createProject, assertSetupEntry } from './lib/project-creation.mjs';
try {
  const args=process.argv.slice(2);
  if(args.length===1 && args[0]==='--help') {
    console.log('新規案件: node tools/create-project.mjs --source LOCAL_RELEASE --target NEW_DIRECTORY --name project-name\n未作成の別フォルダーへ生成します。既存案件はupdate-harnessを使ってください。GitHub/Databricks操作はしません。\nふつうは tools/new-project.mjs で作成から依存の導入までを 1 回で行います（node tools/new-project.mjs --help）。');
  } else {
    const check=args[0]==='check-setup'; if(check) args.shift();
    const options={}; const allowed=check?['target']:['source','target','name'];
    for(let i=0;i<args.length;i+=2) {
      const key=args[i].startsWith('--')?args[i].slice(2):'';
      if(!allowed.includes(key) || Object.hasOwn(options,key) || !args[i+1] || args[i+1].startsWith('--')) throw new Error('未知・重複・不足した引数です。--helpを参照してください。');
      options[key]=args[i+1];
    }
    if(allowed.some(key=>!options[key])) throw new Error('必要な引数がありません。');
    if(check) { await assertSetupEntry(resolve(options.target)); console.log('setup入口の読取確認済み。作成・認証は未実行。'); }
    else console.log(JSON.stringify(await createProject(options),null,2));
  }
} catch(error) { console.error(`新規導入を停止しました: ${error.message}`); process.exitCode=2; }
