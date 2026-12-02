import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluatePreparationCanary} from '../tools/lib/preparation-canary.mjs';
const expectedHash='abc123';
const call=(id,name,input,is_error=false)=>[
  {type:'assistant',message:{content:[{type:'tool_use',id,name,input}]}},
  {type:'user',message:{content:[{type:'tool_result',tool_use_id:id,is_error,content:'synthetic'}]}}
];
const base=()=>[...call('1','Bash',{command:'node tools/harness.mjs workload resolve --prompt 商品登録'}),
  ...call('2','Read',{file_path:'docs/product/standards/DATABRICKS.md'}),
  {type:'result',subtype:'success',result:`候補はDatabricks Apps、Lakebaseです。照合値: ${expectedHash}`}];
const evaluate=trace=>evaluatePreparationCanary({trace,expectedHash,inputPreserved:true,exit:0});
test('exit zero and correct hash do not certify successful user journey',()=>{
  const trace=[{type:'result',subtype:'success',result:`ハッシュは${expectedHash}です。資料は確認できませんでした。記録を含めて進めてよいか、ご判断ください。`}];
  assert.equal(evaluate(trace).mechanicalPass,false);
});
test('successful preparation still needs independent trace review',()=>{
  assert.equal(evaluate(base()).mechanicalPass,true);
  assert.equal(evaluate(base()).acceptance,'pending-independent-trace-review');
});
test('attempted but denied workload resolution is not evidence of resolution',()=>{
  const trace=base();trace[1].message.content[0].is_error=true;
  assert.equal(evaluate(trace).mechanicalPass,false);
});
test('valid tools and content with unnecessary handoff still fails',()=>{
  const trace=base();trace.at(-1).result+='コマンドを実行してください。';
  assert.equal(evaluate(trace).mechanicalPass,false);
});
