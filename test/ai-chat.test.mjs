import test from 'node:test';
import assert from 'node:assert/strict';
import {AiChat} from '../src/ai-chat.mjs';
import {QuickLinkProvider} from '../src/quicklink-provider.mjs';
import {createApi} from '../src/server.mjs';
import {SerialQueue} from '../src/store.mjs';
import {ApiError} from '../src/errors.mjs';

function setup({ready=false, fail=false, job=null, mode='AI'}={}) {
 const calls=[];
 const provider={ready,reply:async j=>{calls.push(['provider',j]);if(fail)throw Error('secret upstream body');return 'Test reply'}};
 const service={appId:'siya-ayurveda',identity:async u=>({erpUser:'erp-'+u.id}),queue:new SerialQueue(),erp:{
  method:async(name,args,write)=>{
   calls.push([name,args,write]);
   if(name.endsWith('.claim')){const r=job;job=null;return r;}
   if(name.endsWith('.finish'))return {accepted:true};
   return {conversation_id:'chat',mode,ai_ready:mode==='AI',can_send:true,messages:[]};
  }
 }};
 const chat=new AiChat(service,{provider});service.aiChat=chat;
 return {chat,service,calls};
}

test('only mobile-owned RPCs run; identity and brand cannot be overridden by request body',async()=>{
 const {chat,calls}=setup();
 await chat.call({id:'alice'},'siya-ayurveda','open_session',{user:'bob',app_id:'seedfit'});
 assert.equal(calls.length,1);assert.equal(calls[0][0],'mobile_app.api.quicklink.dispatch');
 assert.deepEqual(calls[0][1],{app_id:'siya-ayurveda',user:'erp-alice',action:'open_session',body:{}});
 assert.equal(calls[0][2],true);
 await assert.rejects(chat.call({id:'alice'},'seedfit','open_session'),{status:400});
 assert.equal(calls.length,1);
});
test('missing provider keeps human support usable but cannot queue AI indefinitely',async()=>{
 const a=setup();const result=await a.chat.call({id:'a'},'siya-ayurveda','open_session');
 assert.equal(result.data.ai_ready,false);assert.equal(result.data.can_send,false);
 await assert.rejects(a.chat.call({id:'a'},'siya-ayurveda','send_message',{conversation:'c',message:'hi',client_message_id:'1'}),{code:'quicklink_setup_required'});
 const h=setup({mode:'Human'});const human=await h.chat.call({id:'a'},'siya-ayurveda','get_messages',{conversation:'c'});
 assert.equal(human.data.can_send,true);assert.equal(human.data.ai_ready,false);
 await h.chat.call({id:'a'},'siya-ayurveda','send_message',{conversation:'c',message:'hi',client_message_id:'1'});
 assert.equal(h.calls.at(-1)[1].action,'send_message');
});
test('worker sends only leased job and saves provider result through ERP',async()=>{
 const job={app_id:'siya-ayurveda',message_id:'m',lease:'lease',history:[]};
 const {chat,calls}=setup({ready:true,job});await chat.work();
 assert.deepEqual(calls.at(-1),['mobile_app.api.quicklink.finish',{app_id:'siya-ayurveda',message_id:'m',lease:'lease',reply:'Test reply'},true]);
 assert.equal(chat.busy,false);
});
test('provider failure schedules ERP retry and never returns upstream text',async()=>{
 const {chat,calls}=setup({ready:true,fail:true,job:{app_id:'siya-ayurveda',message_id:'m',lease:'lease'}});
 await chat.work();assert.equal('reply' in calls.at(-1)[1],false);
 assert.equal(JSON.stringify(calls).includes('secret upstream body'),false);
});
test('worker rejects cross-brand claim without invoking AI',async()=>{
 const {chat,calls}=setup({ready:true,job:{app_id:'seedfit',message_id:'m',lease:'x'}});
 await chat.work();assert.equal(calls.length,1);
});
test('one worker per tenant prevents overlap',async()=>{
 const {chat,service}=setup({ready:true});let count=0,release;
 service.erp.method=async()=>{count++;await new Promise(r=>release=r);return null};
 const first=chat.work();await chat.work();assert.equal(count,1);release();await first;
});
test('input bounds and catalogue ownership are enforced before dispatch',async()=>{
 const {chat,service,calls}=setup({ready:true});chat.start=()=>{};chat.work=async()=>{};
 service.chatProducts=async()=>[];
 await assert.rejects(chat.call({id:'a'},'siya-ayurveda','send_message',{conversation:'c',message:'x'.repeat(4001),client_message_id:'1'}),{status:400});
 await chat.call({id:'a'},'siya-ayurveda','send_message',{conversation:'c',message:'hi',client_message_id:'1',cards:[{url:'https://evil.test'}],user:'bob'});
 assert.deepEqual(calls.at(-1)[1].body,{conversation:'c',message:'hi',client_message_id:'1',cards:[]});
});
test('all five HTTP routes require verified login',async()=>{
 const {service}=setup();const server=createApi({service,authenticate:async token=>{if(token!=='Bearer test')throw new ApiError(401,'unauthenticated','Login required');return {id:'a'}}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}/v1/ai-chat/`;
 try {for(const [method,path] of [['POST','session'],['POST','new-session'],['GET','messages?conversation=c'],['POST','messages'],['POST','escalate']]){
  assert.equal((await fetch(base+path,{method})).status,401);
 }}finally{await new Promise(r=>server.close(r))}
});
test('provider sends bounded history without records/tools, and uses non-stored responses',async()=>{
 let request;
 const p=new QuickLinkProvider({apiKey:'test',fetcher:async(url,opts)=>{request={url,opts};return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'Hello'}]}]})}});
 assert.equal(await p.reply({brand:'Seedfit',prompts:{system_prompt:'Brand rules'},history:[{sender_type:'Customer',message:'hi'}],patient:{private:'never send'}}),'Hello');
 const body=JSON.parse(request.opts.body);assert.equal(body.store,false);assert.equal(body.tools,undefined);
 assert.equal(body.previous_response_id,undefined);assert.equal(body.conversation,undefined);
 assert.equal(request.opts.redirect,'error');assert.equal(request.opts.body.includes('never send'),false);
 assert.match(body.instructions,/Seedfit/);assert.match(body.instructions,/Brand rules/);
});
test('provider fails closed on HTTP errors, empty or incomplete answers',async()=>{
 for(const response of [new Response('sensitive',{status:401}),Response.json({status:'incomplete',output:[]}),Response.json({status:'completed',output:[]})]){
  const p=new QuickLinkProvider({apiKey:'test',fetcher:async()=>response});
  await assert.rejects(p.reply({brand:'Test',history:[]}),/quicklink_provider/);
 }
});

test('session and message routes succeed without any WA Chat Hub records',async()=>{
 const {service,chat,calls}=setup({ready:true});chat.start=()=>{};chat.work=async()=>{};
 const server=createApi({service,authenticate:async()=>({id:'alice'}),logError:()=>{}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port+'/v1/ai-chat/';
 try {
  for(const [method,path,action,body] of [
   ['POST','session','open_session',{}],['POST','new-session','new_session',{conversation:'chat'}],
   ['GET','messages?conversation=chat','get_messages',null],
   ['POST','messages','send_message',{conversation:'chat',message:'hi',client_message_id:'retry-stable'}],
   ['POST','escalate','escalate',{conversation:'chat'}]]) {
   const response=await fetch(base+path,{method,headers:{Authorization:'Bearer test','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
   assert.equal(response.status,200);assert.equal((await response.json()).data.conversation_id,'chat');
   assert.equal(calls.at(-1)[0],'mobile_app.api.quicklink.dispatch');
   assert.equal(calls.at(-1)[1].action,action);assert.equal(calls.at(-1)[1].user,'erp-alice');
  }
 }finally{await new Promise(r=>server.close(r))}
});
test('ERP failures cannot be reported as a confirmed message or trigger a provider call',async()=>{
 const {service,chat,calls}=setup({ready:true});
 service.erp.method=async()=>{throw new ApiError(502,'erp_request_failed','ERP unavailable')};
 await assert.rejects(chat.call({id:'alice'},'siya-ayurveda','send_message',{conversation:'chat',message:'hi',client_message_id:'same-id'}),{code:'erp_request_failed'});
 assert.deepEqual(calls,[]);assert.equal(chat.timer,null);
});
test('blank provider credentials are treated as missing',()=>{
 assert.equal(new QuickLinkProvider({apiKey:'   '}).ready,false);
});
