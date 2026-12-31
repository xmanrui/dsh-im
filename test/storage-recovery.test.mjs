import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore } from '../src/channels/feishu/state-store.mjs';
import { createLocalStorage } from '../src/channels/shared/document-storage.mjs';
import { storageGate, switchStorage, checkTarget } from '../plugin-src/host/storage-migration.mjs';
import { startStorage } from '../plugin-src/host/storage-rpc.mjs';

const key = 'dsh-feishu/state.json';
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'storage-p0-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = createLocalStorage(join(root,'a')), target = createLocalStorage(join(root,'b'));
  const gate = storageGate(source);
  await source.write(key, '{"sessions":{}}');
  await switchStorage({source,target,gate,activate:async()=>{}});
  return {target,gate};
}
test('stable marker survives normal writes and deletes without metadata PUT', async t => {
  const {target,gate} = await setup(t);
  const before = await target.migration.read('migration.json');
  await gate.storage.write(key, '{"sessions":{"a":"b"}}');
  await checkTarget(target);
  await gate.storage.delete(key);
  await checkTarget(target);
  assert.equal(await target.migration.read('migration.json'),before);
  assert.equal(JSON.parse(before).version,3);
});
test('v2 upgrades only after exact verification',async t=>{
  const {target}=await setup(t);
  const state=JSON.parse(await target.migration.read('migration.json'));
  const legacy=JSON.stringify({...state,version:2});
  await target.migration.write('migration.json',legacy);
  await target.write(key,'{"sessions":{"a":"b"}}');
  await assert.rejects(checkTarget(target),e=>e.file===key);
  assert.equal(await target.migration.read('migration.json'),legacy);
  await target.write(key,'{"sessions":{}}');
  await checkTarget(target);
  assert.equal(JSON.parse(await target.migration.read('migration.json')).version,3);
});
test('failed Feishu mark can retry alongside a session change',async()=>{
  let raw='{"sessions":{}}',fail=true;
  const storage={read:async()=>raw,write:async(_,text)=>{if(fail){fail=false;throw Error('offline');}raw=text;}};
  const state=await new StateStore('unused',{storage,key}).load();
  await Promise.all([assert.rejects(state.markSeen('x'),/offline/),state.setSession('chat','sid')]);
  assert.equal(state.hasSeen('x'),false);
  assert.deepEqual(JSON.parse(raw).seenMessageIds,[]);
  await Promise.all([state.markSeen('x'),state.markSeen('y')]);
  assert.deepEqual(JSON.parse(raw).seenMessageIds,['x','y']);
  assert.equal(JSON.parse(raw).sessions.chat,'sid');
});
test('management available before remote read; blocked startup fails closed', async()=>{
  let route,release;
  const blocked=new Promise(resolve=>{release=resolve;});
  const ctx={connection:{fetch:{register:r=>{route=r;}}}};
  const pending=startStorage(ctx,{rpcAuthority:'loopback'},{storageRuntime:{load:()=>blocked,detect:async()=>({ready:true})},storageEnv:{DSH_IM_STORAGE_CONFIG:JSON.stringify({provider:'cos',bucket:'demo',region:'local',endpoint:'http://localhost',prefix:'test'}),DSH_IM_STORAGE_ACCESS_KEY_ID:'fake',DSH_IM_STORAGE_SECRET_ACCESS_KEY:'fake'}});
  pending.catch(()=>{});
  await new Promise(resolve=>setImmediate(resolve));
  try {
    assert.ok(route);
    const response=await route.fetch(new Request('http://localhost'+route.path,{method:'POST',headers:{origin:'http://localhost',host:'localhost','content-type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:'1',method:'dsh-im/dsh-im-storage',payload:{method:'status',payload:{}}})}));
    assert.equal((await response.json()).result.value.phase,'initializing');
  } finally {release(null);}
  assert.equal(await pending,null);
});
