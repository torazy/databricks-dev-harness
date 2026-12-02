import { reader, digest } from './delivery-assurance.mjs';
import { indexedProject } from './project-presence.mjs';
import { integrationClosure } from './integration-closure.mjs';
import { checkProjectStage } from './project-stages.mjs';

// Read-only claim checker: declared paths/results are checked, never executed.
export const FLOW_CHECKS = ['consumer-call', 'read', 'identity', 'authorization', 'status', 'no-fixture-fallback'];
export async function checkIntegration(root, path, { requireIntegrated = false, expectedRelease, expectedEnvironment } = {}) {
  const findings = [], add = message => findings.push({ code: 'INTEGRATION_INCOMPLETE', message });
  const read = await reader(root);
  const bytes = await read(path), c = JSON.parse(bytes.toString('utf8'));
  const observed=new Map([[path,digest(bytes)]]);
  const text = value => typeof value === 'string' && value.trim() && value.length < 4000;
  if (![1,2].includes(c.schemaVersion) || !['mock', 'integration'].includes(c.stage) || !text(c.session) || !text(c.producer?.actor) || !text(c.producer?.context) || !Array.isArray(c.features) || !c.features.length || c.features.length > 100) throw new Error('Invalid integration contract shape.');
  if (requireIntegrated && c.stage !== 'integration') add('mockの成功は統合完了の証拠ではありません。');
  const integrated = requireIntegrated || c.stage === 'integration';
  const evidence = async ref => {
    if (!ref || !text(ref.path) || !/^[a-f0-9]{64}$/.test(ref.sha256 || '')) { add('hash付き証拠が必要です。'); return; }
    try { const hash=digest(await read(ref.path));observed.set(ref.path,hash);if (hash !== ref.sha256) add('証拠が変更されています: ' + ref.path); }
    catch { add('証拠を読み取れません: ' + ref.path); }
  };
  const indexed=await indexedProject(root);let coverage=null;
  if(integrated&&indexed&&c.schemaVersion!==2)add('案件正本を持つ案件はv2のrelease母集合・環境閉包が必要です。');
  if(integrated&&c.schemaVersion===2){
    try {coverage=await integrationClosure(root,c,{expectedRelease,expectedEnvironment,requireIntegrated,evidence});}
    catch(error){add(error.message);}
  }
  const ids = new Set();
  for (const feature of c.features) {
    if (!text(feature.id) || ids.has(feature.id) || !['ui', 'api', 'job', 'analysis'].includes(feature.consumer) || typeof feature.writes !== 'boolean' || !Array.isArray(feature.checks)) throw new Error('Each distinct feature requires consumer, writes and checks.');
    ids.add(feature.id);
    const needed = [...FLOW_CHECKS, ...(feature.writes ? ['write', 'persisted-readback'] : [])];
    if (integrated && (!['local-persistent', 'databricks-dev'].includes(feature.backend))) add(feature.id + ': fixture/in-memoryを統合backendにできません。');
    if (new Set(feature.checks.map(r => r.id)).size !== feature.checks.length) throw new Error('Duplicate integration checks.');
    for (const id of needed) {
      const result = feature.checks.find(r => r.id === id);
      if (!result) { if (integrated) add(feature.id + ': ' + id + ' が未確認です。'); continue; }
      if (!['pass', 'fail', 'not-run', 'not-applicable'].includes(result.status) || !text(result.reason) || !Array.isArray(result.evidence)) throw new Error('Each flow check requires status, reason and evidence.');
      if (integrated && result.status !== 'pass' && !(result.status === 'not-applicable' && ['identity', 'authorization', 'status'].includes(id))) add(feature.id + ': ' + id + ' が合格していません。');
      if (integrated && !result.evidence.length) add(feature.id + ': ' + id + ' の観測/適用外の証拠がありません。');
      for (const ref of result.evidence) await evidence(ref);
    }
  }
  if (integrated) {
    const isolation = c.isolation;
    if (!isolation || !text(isolation.testTarget) || !text(isolation.previewTarget) || isolation.testTarget === isolation.previewTarget || !text(isolation.processOwnership) || !text(isolation.dataOwnership)) add('試験対象と閲覧中の対象を分け、process/DBの所有範囲を指定してください。');
    else await evidence(isolation.evidence);
    const { reviews, ...basis } = c, expectedHash = digest(JSON.stringify(basis));
    if (!Array.isArray(reviews) || !reviews.length) add('統合経路の独立確認がありません。');
    for (const r of reviews || []) {
      if (r.status !== 'pass' || r.independent !== true || !text(r.actor) || r.actor === c.producer.actor || !text(r.context) || r.context === c.producer.context || r.reviewedSha256 !== expectedHash || !Array.isArray(r.features) || r.features.length !== ids.size || new Set(r.features).size !== ids.size || r.features.some(id => !ids.has(id))) add('統合経路の独立reviewが不完全/古い状態です。');
      await evidence(r.evidence);
    }
  }
  // Cached bytes must not make an in-flight rewrite look like a stable check.
  if(integrated&&c.schemaVersion===2&&coverage){
    const closureRead=await reader(root);
    try{const final=await integrationClosure(root,c,{expectedRelease,expectedEnvironment,requireIntegrated,evidence:async ref=>{if(digest(await closureRead(ref.path))!==ref.sha256)add('証拠が失効しました。');}});if(JSON.stringify(final)!==JSON.stringify(coverage))add('検査中に案件の工程状態が変わりました。');}catch(error){add(error.message);}
  }
  const fresh=await reader(root);
  for(const [p,h]of observed){try{if(digest(await fresh(p))!==h)add('検査中に契約/証拠が変更されました: '+p);}catch{add('再読不能: '+p);}}
  if(integrated&&c.schemaVersion===2&&coverage){
    try {
      const stage=await checkProjectStage(root,'design');
      if(stage.status!=='current'||stage.snapshot!==coverage.scope.snapshot||JSON.stringify(stage.reviewRevisions)!==JSON.stringify(coverage.reviewRevisions))add('統合証拠の読取中に工程レビューが失効しました。');
    } catch {add('工程レビューを最終確認できません。');}
  }
  if(integrated&&!indexed&&await indexedProject(root))add('検査中に案件正本の導入状態が変わりました。');
  return { valid: !findings.length, stage: c.stage, session: c.session, contractHash: digest(bytes), findings, coverage, certifiesLiveExecution: false, identityAuthenticated: false };
}
