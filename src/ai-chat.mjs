import {requireValue,text} from './errors.mjs';
import {safeProductCard} from './chat-products.mjs';
import {QuickLinkProvider} from './quicklink-provider.mjs';

const rpc='mobile_app.api.quicklink.';
export class AiChat {
  constructor(service, options={}) {
    this.service=service;this.erp=service.erp;
    this.provider=options.provider || new QuickLinkProvider(options);
    this.busy=false;this.timer=null;
  }
  start() {
    if(this.timer || !this.provider.ready)return;
    this.timer=setInterval(()=>void this.work(),3000);this.timer.unref?.();
    void this.work();
  }
  stop() {clearInterval(this.timer);this.timer=null;}
  async work() {
    if(this.busy || !this.provider.ready)return;
    this.busy=true;
    try {
      const job=await this.erp.method(rpc+'claim',{app_id:this.service.appId},true);
      if(!job)return;
      requireValue(job.app_id===this.service.appId,'Unexpected chat brand',502);
      requireValue(typeof job.message_id==='string' && job.message_id && typeof job.lease==='string' && job.lease,'Invalid chat lease',502);
      let reply;
      try {reply=await this.provider.reply(job);} catch { /* Durable retry; no content in logs. */ }
      await this.erp.method(rpc+'finish',{app_id:this.service.appId,message_id:job.message_id,lease:job.lease,...(reply?{reply}:{})},true);
    } catch (error) {
      // An unconfirmed commit is recovered after the durable lease expires.
      console.error(JSON.stringify({event:'quicklink_worker_unavailable',app:this.service.appId,...error.erpDiagnostic}));
    } finally {this.busy=false;}
  }
  async call(user,appId,action,body={}) {
    requireValue(['siya-ayurveda','seedfit'].includes(appId) && appId===this.service.appId,'Unknown app ID',400,'invalid_app');
    requireValue(['open_session','new_session','get_messages','send_message','escalate'].includes(action),'Invalid chat action');
    const identity=await this.service.identity(user);
    const args={};
    if(action!=='open_session') {args.conversation=text(body.conversation,140);requireValue(args.conversation,'Conversation is required');}
    if(action==='get_messages' && body.after)args.after=text(body.after,140);
    if(action==='send_message') {
      if(!this.provider.ready) {
        const state=await this.erp.method(rpc+'dispatch',{app_id:appId,user:identity.erpUser,action:'get_messages',body:{conversation:args.conversation}},true);
        requireValue(state.mode==='Human' && state.can_send,'AI replies are unavailable. Please contact the care team.',503,'quicklink_setup_required');
      }
      args.message=text(body.message,4000);args.client_message_id=text(body.client_message_id,150);
      requireValue(args.message && args.client_message_id,'Message and message ID are required');
      args.cards=(await this.service.chatProducts?.(args.message,appId).catch(()=>[]) || [])
        .slice(0,3).map(c=>safeProductCard(c,appId)).filter(Boolean);
    }
    const data=await this.erp.method(rpc+'dispatch',{app_id:appId,user:identity.erpUser,action,body:args},true);
    requireValue(data && typeof data==='object' && !Array.isArray(data),'Unexpected QuickLink response',502);
    if(data.messages) {
      data.messages=data.messages.map(m=>({...m,cards:(m.sender_type==='AI'?m.cards || []:[]).map(c=>safeProductCard(c,appId)).filter(Boolean)}));
      data.ai_ready=Boolean(data.ai_ready && this.provider.ready);
      data.can_send=data.mode==='Human'?Boolean(data.can_send):Boolean(data.can_send && this.provider.ready);
    }
    this.start();
    if(action==='send_message')void this.work();
    return {data};
  }
}
