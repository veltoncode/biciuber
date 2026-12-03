import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { transformWithEsbuild } from 'vite';
const transform = (source, options) => transformWithEsbuild(source, options.loader === 'ts' ? 'fixture.ts' : 'fixture.js', options);
import { classifyRideEvent, mapLimited, sendWithRetry } from '../supabase/functions/send-ride-push/delivery.js';
const ride = '33333333-3333-4333-8333-333333333333';
const event = { type: 'INSERT', schema: 'public', table: 'rides', record: { id: ride, status: 'REQUESTED' } };

test('webhook rejects wrong table, missing old row and invalid id', () => {
  for (const value of [null, {...event, table:'drivers'}, {...event, type:'UPDATE'}, {...event, record:{id:'bad'}}]) assert.throws(() => classifyRideEvent(value));
  assert.equal(classifyRideEvent(event), 'NEW_RIDE');
  assert.equal(classifyRideEvent({...event,type:'UPDATE',old_record:{id:ride,status:'REQUESTED'}}), null);
  assert.equal(classifyRideEvent({...event,type:'UPDATE',old_record:{id:ride,status:'REQUESTED'},record:{id:ride,status:'ACCEPTED'}}), 'RIDE_ACCEPTED');
});
test('delivery limits concurrency while retaining results', async () => {
  let running=0, peak=0;
  const result=await mapLimited(Array.from({length:30},(_,i)=>i),async i=>{
    running++; peak=Math.max(peak,running);
    await new Promise(resolve=>setTimeout(resolve,1)); running--; return i;
  },3);
  assert.equal(peak,3); assert.equal(result.length,30); assert.equal(result[29],29);
});
test('transient failures retry, expired subscriptions do not', async () => {
  let calls=0;
  await sendWithRetry(async()=>{ if (++calls<3) throw {statusCode:503}; },async()=>{});
  assert.equal(calls,3);
  calls=0;
  await assert.rejects(sendWithRetry(async()=>{calls++;throw {statusCode:410};},async()=>{}));
  assert.equal(calls,1);
});

const source=(await readFile(new URL('../supabase/functions/send-ride-push/index.ts',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'');
const {code}=await transform(source,{loader:'ts',format:'esm'});
async function edge({secret='test', databaseError=false, sendError=null, currentStatus='REQUESTED', language='pt-BR'}={}) {
  let handler, sent=0, deliveryState='claimed', message;
  const sub={id:'subscription',device_id:'device',language,user_type:'DRIVER',endpoint:'https://fcm.googleapis.com/fcm/send/test',p256dh:'key',auth:'auth'};
  const queries=[];
  const db={
    from(table){
      const q={}; let single=false;
      for (const method of ['select','eq','in','not','delete','update','maybeSingle']) q[method]=(...args)=>{queries.push([table,method,...args]);if(method==='maybeSingle')single=true;return q;};
      q.then=(resolve,reject)=>Promise.resolve({ data:table==='drivers'?[{id:'driver'}]:table==='rides'?(single?{id:ride,status:currentStatus,expires_at:new Date(Date.now()+300000).toISOString()}:[]):[sub], error:databaseError?{code:'DB_ERROR'}:null }).then(resolve,reject);
      return q;
    },
    async rpc(name,args){
      if(name==='is_ride_push_webhook_authorized')return {data:secret!==null&&args.p_authorization==='Bearer test',error:null};
      if(name==='claim_push_delivery')return {data:deliveryState,error:null};
      if(name==='finish_push_delivery'&&args.p_success)deliveryState='sent';
      return {error:null};
    }
  };
  vm.runInNewContext(code,{
    serve:fn=>handler=fn, createClient:()=>db,
    webPush:{setVapidDetails(){},async sendNotification(_sub,payload){sent++;message=JSON.parse(payload);if(sendError)throw sendError;}},
    classifyRideEvent,mapLimited,sendWithRetry:(send)=>sendWithRetry(send,async()=>{}),
    Deno:{env:{get:key=>key==='WEBHOOK_SECRET'?secret:'configured'}}, Response, console:{error(){}}
  });
  const request=(payload=event,headers={authorization:'Bearer test'})=>handler(new Request('https://edge.test',{method:'POST',headers,body:JSON.stringify(payload)}));
  return { request,get sent(){return sent;},get message(){return message;},queries };
}
test('edge denies missing secret and malformed payload',async()=>{
  assert.equal((await (await edge({secret:null})).request()).status,401);
  assert.equal((await (await edge()).request({...event,schema:'private'})).status,400);
});
test('edge reports database/send failures and expired endpoints distinctly',async()=>{
  assert.equal((await (await edge({databaseError:true})).request()).status,503);
  const transient=await edge({sendError:{statusCode:503}});
  const failure=await transient.request();
  assert.equal(failure.status,503);assert.equal(transient.sent,3);assert.equal((await failure.json()).failed,1);
  const expired=await edge({sendError:{statusCode:410}});
  const result=await expired.request();assert.equal((await result.json()).expired,1);
  assert.ok(expired.queries.some(q=>q[0]==='push_devices'&&q[1]==='delete'));
});
test('unknown and inherited language names fall back safely',async()=>{
  const app=await edge({language:'__proto__'});
  assert.equal((await app.request()).status,200);assert.equal(app.sent,1);
});

test('authenticated config health check never sends notifications',async()=>{
  const app=await edge();const result=await app.request({type:'HEALTH_CHECK'});
  assert.equal(result.status,200);assert.equal((await result.json()).ready,true);assert.equal(app.sent,0);
});

test('edge ignores stale transitions',async()=>{
  const app=await edge({currentStatus:'ACCEPTED'});
  assert.equal((await app.request()).status,200);assert.equal(app.sent,0);
});

test('edge deduplicates acknowledged deliveries and sends correct route',async()=>{
  const app=await edge();assert.equal((await app.request()).status,200);
  assert.equal(app.sent,1);assert.equal(app.message.data.url,'/motorista');
  assert.ok(app.queries.some(q=>q[0]==='drivers'&&q[1]==='eq'&&q[2]==='status'&&q[3]==='approved'));
  const result=await app.request();assert.equal((await result.json()).skipped,1);assert.equal(app.sent,1);
});

test('notification click routes to the app and rejects external links',async()=>{
  const listeners={};const opened=[];const navigated=[];
  const existing={url:'https://bici.test/',async navigate(url){navigated.push(url);},async focus(){}};
  vm.runInNewContext(await readFile(new URL('../public/sw.js',import.meta.url),'utf8'),{
    self:{location:{origin:'https://bici.test'},addEventListener:(type,fn)=>listeners[type]=fn},URL,
    clients:{matchAll:async()=>[existing],openWindow:async url=>opened.push(url)}
  });
  async function click(url){let task;listeners.notificationclick({notification:{data:{url},close(){}},waitUntil:p=>task=p});await task;}
  await click('/motorista');assert.equal(navigated[0],'https://bici.test/motorista');
  await click('https://evil.test/app');assert.equal(navigated.length,1);assert.equal(opened.length,0);
});

test('concurrent browser enrollment retains device ownership and ride-specific bindings',async()=>{
  const input=(await readFile(new URL('../src/services/pushNotifications.js',import.meta.url),'utf8'))
    .replace(/^import .*;\n/gm,'').replace('import.meta.env.VITE_VAPID_PUBLIC_KEY','"test"');
  const {code}=await transform(input,{loader:'js',format:'cjs'});
  const calls=[];const storage=new Map();let inFlight=0,peak=0;
  const sub={endpoint:'https://fcm.googleapis.com/fcm/send/browser',getKey:()=>new Uint8Array(16).buffer};
  const module={exports:{}};
  vm.runInNewContext(code,{
    module,exports:module.exports,console,
    window:{PushManager:{},atob:s=>Buffer.from(s,'base64').toString('binary')},
    navigator:{userAgent:'test',serviceWorker:{ready:Promise.resolve({pushManager:{getSubscription:async()=>sub}})}},
    localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},
    btoa:s=>Buffer.from(s,'binary').toString('base64'),Uint8Array,
    getStoredDriverSession:()=>({id:'driver',sessionToken:'session'}),
    supabase:{async rpc(name,args){
      inFlight++;peak=Math.max(peak,inFlight);calls.push(args);
      await new Promise(resolve=>setTimeout(resolve,1));inFlight--;
      return {data:'device-capability',error:null};
    }}
  });
  const api=module.exports;
  await Promise.all([api.registerDriverPushSubscription('driver'),api.registerDriverPushSubscription('driver')]);
  assert.equal(peak,1);assert.equal(calls[0].p_device_token,null);assert.equal(calls[1].p_device_token,'device-capability');
  await api.registerPassengerPushSubscription('ride-one','token-one');
  await api.registerPassengerPushSubscription('ride-two','token-two');
  assert.equal(calls[2].p_passenger_ride_id,'ride-one');assert.equal(calls[3].p_passenger_ride_id,'ride-two');
  assert.equal(calls[3].p_device_token,'device-capability');
});
