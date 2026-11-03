import test from 'node:test';
import assert from 'node:assert/strict';
import {createApi} from '../src/server.mjs';
import {MobileService,appointmentStatus} from '../src/service.mjs';
import {Records,SerialQueue,recordName} from '../src/store.mjs';
import {createAuthenticator} from '../src/auth.mjs';
import {ApiError} from '../src/errors.mjs';
import {Razorpay} from '../src/payments.mjs';
import {isPerfectDay} from '../src/habits.mjs';

class FakeErp {
  constructor() { this.docs = new Map([['Healthcare Practitioner/Megha',{name:'Megha',practitioner_name:'Megha',status:'Active',sr_diseases:[{disease:'Siya Ayurveda'}],op_consulting_charge:0,custom_online_consulting_charge:0,custom_accept_online_appointments:0}]]); this.created = []; this.url = 'https://erp.test'; this.calendar = new Map(); this.cancelCalls = []; }
  async maybe(type,name) { return this.docs.get(`${type}/${name}`) || null; }
  async get(type,name) { const value = await this.maybe(type,name); if (!value) throw new ApiError(404,'not_found','Not found'); return structuredClone(value); }
  async create(type,doc) {
    const name = doc.record_key || doc.appointment_external_id || doc.external_id || `doc-${this.created.length}`;
    if (await this.maybe(type,name)) throw new ApiError(409,'duplicate','Already exists');
    const saved = {...structuredClone(doc),name}; this.docs.set(`${type}/${name}`,saved); this.created.push({type,...saved}); return saved;
  }
  async update(type,name,fields) { const result = {...await this.get(type,name),...structuredClone(fields)}; this.docs.set(`${type}/${name}`,result); return result; }
  async list(type,filters,fields,options) {
    return [...this.docs.entries()].filter(([key]) => key.startsWith(`${type}/`)).map(([,doc]) => structuredClone(doc)).filter(doc =>
      Object.entries(filters || {}).every(([key,value]) => Array.isArray(value) ? value[0] === 'in' ? value[1].includes(doc[key]) : value[0] === 'like' ? String(doc[key] || '').includes(value[1].replace(/^%|%$/g,'')) : true : doc[key] === value));
  }
  async method(name,args,write) {
    if (name.endsWith('.get_appointment')) {
      const doc=await this.get(args.doctype,args.name);
      const status=doc.status==='Cancelled' ? 'Cancelled' : this.calendar.get(`${args.doctype}/${args.name}`) ||
        (args.doctype==='Patient Encounter' ? doc.custom_appointment_status : 'Pending');
      return {name:args.name,source_doctype:args.doctype,status,actions:['Pending','Approved'].includes(status)?['cancel']:[]};
    }
    if (name.endsWith('.update_appointment')) {
      assert.equal(write,true);assert.equal(args.action,'cancel');assert.ok(args.reason);
      const before=await this.method('test.get_appointment',args);
      if (before.status!==args.expected_status) throw new ApiError(409,'revision_conflict','Changed');
      assert.ok(before.actions.includes('cancel'));
      this.cancelCalls.push({...args});this.calendar.set(`${args.doctype}/${args.name}`,'Cancelled');
      if(args.doctype==='Patient Encounter') {
        const enc=await this.update(args.doctype,args.name,{custom_appointment_status:'Cancelled'});
        if(enc.encounter_reference) await this.update('Clinic Appointment',enc.encounter_reference,{appointment_status:'Cancelled'});
      }
      return this.method('test.get_appointment',args);
    }
    if (name.endsWith('.availability')) return {slots:[{time:'10:00:00',duration:10,remaining:1,schedule_id:'schedule'}],timezone:'Asia/Kolkata'};
    if (name.endsWith('.list_doctors')) return {doctors:[...this.docs.entries()].filter(([k,d])=>k.startsWith('Healthcare Practitioner/') && d.status==='Active').map(([,d])=>({id:d.name,schedules:[{days:['Monday','Saturday']}]})),timezone:'Asia/Kolkata'};
  }
}
const user = {id:'gid://shopify/Customer/1',name:'Test Account',email:'test@example.invalid',phone:'+919999999999'};
const booking = {id:'11111111-1111-1111-1111-111111111111',doctorId:'Megha',appointmentDate:'2026-10-05',time:'10:00:00',timeSlot:'10:00 AM',consultationType:'opd',patientName:'Test Patient',patientGender:'Female'};
const setup = options => { const erp = new FakeErp(); return {erp,service:new MobileService({erp,...options})}; };

test('new bookings require a selected gender before ERP writes or payment preparation',async()=>{
  for(const patientGender of [undefined,'','unknown','male',123]) {
    const {service,erp}=setup({webhookUrl:'https://webhook.test'});
    await assert.rejects(service.createAppointment(user,{...booking,patientGender}),{code:'patient_gender_required'});
    await assert.rejects(service.createAppointment(user,{...booking,patientGender},true),{code:'patient_gender_required'});
    assert.equal(erp.created.length,0);
  }
});

test('selected gender and configured department reach ERP storage and the n8n patient payload',async()=>{
  let payload;
  const {service,erp}=setup({webhookUrl:'https://webhook.test',fetcher:async(_,request)=>{
    payload=JSON.parse(request.body);return Response.json({});
  }});
  const result=await service.createAppointment(user,{...booking,department:'untrusted'});
  assert.equal(result.patientGender,'Female');assert.equal(result.department,'Skin/Fertility/Liver/IBS');
  assert.equal(payload.patient.sex,'Female');assert.equal(payload.department,result.department);
  const saved=await service.records.read(user.id,'appointment',booking.id);
  assert.equal(saved.data.patientGender,'Female');
  const reservation=await erp.get('Mobile App Appointment',result.reservation);
  assert.equal(JSON.parse(reservation.payload_json).patientGender,'Female');
  await assert.rejects(service.createAppointment(user,{...booking,patientGender:'Male'}),{code:'idempotency_conflict'});
});

test('older unsent payment reservations require gender and reuse the existing payment order',async()=>{
  let orders=0;
  const {service}=setup({webhookUrl:'https://webhook.test',payments:{keyId:'test',create:async()=>{orders++;return {id:'order_existing'};}}});
  await service.erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:1000});
  await service.createAppointment(user,booking,true);
  const record=await service.records.read(user.id,'appointment',booking.id);
  const {patientGender,...legacy}=record.data;
  await service.records.write(user.id,'appointment',booking.id,legacy,record.revision);
  await assert.rejects(service.createAppointment(user,{...booking,patientGender:undefined},true),{code:'patient_gender_required'});
  const order=await service.createAppointment(user,booking,true);
  assert.equal(order.orderId,'order_existing');assert.equal(orders,1);
  assert.equal((await service.records.read(user.id,'appointment',booking.id)).data.patientGender,'Female');
});

test('record ownership is part of the deterministic key',async () => {
  const {erp} = setup(); const records = new Records(erp);
  await records.write(user.id,'treatment','id',{answers:{q:'a'}},0);
  assert.equal(await records.read('another-customer','treatment','id'),null);
  assert.notEqual(recordName('a','b','c'),recordName('a','bc',''));
});
test('stale revisions are rejected without overwriting the current record',async () => {
  const {erp} = setup(); const records = new Records(erp);
  await records.write(user.id,'profile','self',{name:'First'},0);
  await assert.rejects(records.write(user.id,'profile','self',{name:'Stale'},0),{status:409});
  assert.equal((await records.read(user.id,'profile','self')).data.name,'First');
});
test('concurrent customer writes execute in order and recover after failure',async () => {
  const queue = new SerialQueue(); const order=[];
  await Promise.allSettled([queue.run('a',async () => {await new Promise(r => setTimeout(r,10));order.push(1);throw Error('x');}),queue.run('a',async () => order.push(2))]);
  assert.deepEqual(order,[1,2]);assert.equal(queue.pending.size,0);
});
test('Shopify verifies identity; supplied metadata cannot select a patient',async () => {
  let request;
  const authenticate=createAuthenticator({domain:'test.myshopify.com',storefrontToken:'public',fetcher:async (_,args) => {request=JSON.parse(args.body);return Response.json({data:{customer:{id:user.id,firstName:'Verified'}}});}});
  assert.equal((await authenticate('Bearer valid-token-123')).id,user.id);
  assert.equal(request.variables.token,'valid-token-123');
  await assert.rejects(authenticate('Bearer shiprocket_session'.replace('Bearer','Invalid')),{status:401});
});
test('invalid and expired Shopify tokens are rejected',async () => {
  const auth=createAuthenticator({domain:'test.myshopify.com',storefrontToken:'public',fetcher:async () => Response.json({data:{customer:null}})});
  await assert.rejects(auth('Bearer expired-token-123'),{status:401});
});
test('webhook timeout preserves a confirmed reservation and retry does not post twice',async () => {
  let calls=0; const {service,erp}=setup({webhookUrl:'https://webhook.test',fetcher:async () => {calls++;throw Error('timeout');}});
  const first=await service.createAppointment(user,booking);
  const second=await service.createAppointment(user,booking);
  assert.equal(first.bookingSyncPending,false);assert.equal(first.encounterSyncPending,true);assert.equal(first.status,'confirmed');
  assert.equal((await erp.get('Mobile App Appointment',first.reservation)).status,'Confirmed');assert.equal(second.id,first.id);assert.equal(calls,1);
  assert.equal(erp.created.filter(d=>d.type==='Mobile App Appointment').length,1);
});
test('ERP Approved and Checked In remain distinct from clinical completion',() => {
  assert.equal(appointmentStatus('Approved'),'confirmed');assert.equal(appointmentStatus('Checked In'),'checked_in');
  assert.equal(appointmentStatus('Cancelled'),'cancelled');
});

test('failed ERP confirmation is not reported as success and does not send a webhook',async()=>{
  let calls=0;
  const {service,erp}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>{calls++;return Response.json({});}});
  const update=erp.update.bind(erp);
  erp.update=async(type,name,fields)=>{
    if(type==='Mobile App Appointment' && fields.status==='Confirmed') throw new ApiError(502,'erp_request_failed','Offline');
    return update(type,name,fields);
  };
  await assert.rejects(service.createAppointment(user,booking),{status:502});
  const saved=await service.records.read(user.id,'appointment',booking.id);
  assert.equal(saved.data.status,'pending');assert.equal(saved.data.bookingSyncPending,true);assert.equal(calls,0);
  erp.update=update;
  assert.equal((await service.createAppointment(user,booking)).status,'confirmed');
  assert.equal(erp.created.filter(d=>d.type==='Mobile App Appointment').length,1);
  assert.equal(calls,1);
});

test('confirmation requires ERP readback, not just a successful update response',async()=>{
  const {service,erp}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>assert.fail('must not deliver')});
  const update=erp.update.bind(erp);
  erp.update=async(type,name,fields)=>type==='Mobile App Appointment'
    ? {...await erp.get(type,name),...fields} : update(type,name,fields);
  await assert.rejects(service.createAppointment(user,booking),{status:409});
  assert.equal((await service.records.read(user.id,'appointment',booking.id)).data.bookingSyncPending,true);
});

test('paid reservations stay pending until the payment gateway verifies capture',async()=>{
  let verified=false,calls=0;
  const {service,erp}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>{calls++;throw Error('timeout');},
    payments:{keyId:'test',create:async()=>({id:'order_123'}),verify:async()=>{if(!verified)throw new ApiError(409,'unpaid','Not captured');}}});
  await service.erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:1000});
  await service.createAppointment(user,booking,true);
  let record=await service.records.read(user.id,'appointment',booking.id);
  await assert.rejects(service.confirmReservation(user,record),{code:'payment_not_verified'});
  await assert.rejects(service.createAppointment(user,{...booking,paymentId:'pay_test'}),{status:409});
  assert.equal((await erp.get('Mobile App Appointment',record.data.reservation)).status,'Pending');assert.equal(calls,0);
  verified=true;
  const result=await service.createAppointment(user,{...booking,paymentId:'pay_test'});
  assert.equal(result.paymentStatus,'paid');assert.equal(result.status,'confirmed');assert.equal(result.bookingSyncPending,false);
  assert.equal((await erp.get('Mobile App Appointment',record.data.reservation)).status,'Confirmed');assert.equal(calls,1);
});

for (const legacy of [false,true]) {
  test(`Siya checkout success confirms without gateway verification (${legacy ? 'older' : 'current'} app)`,async()=>{
    let orders=0,deliveries=0;
    const payments={keyId:'test',create:async()=>{orders++;return {id:'order_flutter'};},
      verify:async()=>assert.fail('Checkout success must not wait for payment verification')};
    const {service,erp}=setup({payments,webhookUrl:'https://webhook.test',fetcher:async()=>{deliveries++;return Response.json({});}});
    await erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:1});
    await service.createAppointment(user,booking,true);
    const body={...booking,paymentId:legacy ? 'order_flutter' : 'pay_flutter',
      ...(legacy ? {} : {paymentOrderId:'order_flutter'}),paymentTransactionId:'pay_flutter',paymentStatus:'paid'};
    const result=await service.createAppointment(user,body);
    assert.equal(result.status,'confirmed');
    assert.equal(result.consultationFee,1);
    assert.equal(result.paymentStatus,'paid');
    assert.equal(result.paymentId,'pay_flutter');
    assert.equal(result.paymentTransactionId,'pay_flutter');
    assert.equal(result.paymentConfirmationSource,'checkout_callback');
    assert.equal(result.bookingSyncPending,false);
    assert.equal((await erp.get('Mobile App Appointment',result.reservation)).status,'Confirmed');
    assert.equal((await service.createAppointment(user,body)).status,'confirmed');
    assert.equal(orders,1);assert.equal(deliveries,1);
  });
}

test('checkout callbacks must refer to the prepared order and include a payment reference',async()=>{
  const {service,erp}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>assert.fail('must not deliver'),
    payments:{keyId:'test',create:async()=>({id:'order_flutter'}),verify:async()=>assert.fail('no verification request')}});
  await erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:1});
  await service.createAppointment(user,booking,true);
  for (const fields of [
    {paymentId:'order_other',paymentTransactionId:'pay_flutter'},
    {paymentId:'order_flutter'},
    {paymentId:'pay_flutter',paymentTransactionId:'pay_flutter'},
  ]) {
    await assert.rejects(service.createAppointment(user,{...booking,...fields,paymentStatus:'paid'}),{code:'payment_reference_mismatch'});
  }
  const record=await service.records.read(user.id,'appointment',booking.id);
  assert.equal(record.data.paymentStatus,'pending');
  assert.equal((await erp.get('Mobile App Appointment',record.data.reservation)).status,'Pending');
});

test('Seedfit continues to verify payments even with a paid checkout callback',async()=>{
  const {service}=setup({appId:'seedfit',payments:{verify:async()=>{throw new ApiError(409,'unpaid','Not captured');}}});
  await assert.rejects(service.deliverAppointment(user,
    {data:{deliveryState:'not_sent',consultationFee:1,paymentOrderId:'order_flutter'}},'pay_flutter',
    {paymentStatus:'paid',paymentId:'order_flutter',paymentTransactionId:'pay_flutter'}),{code:'unpaid'});
});

test('confirmation rejects foreign reservations, cancelled bookings and changed appointment times',async()=>{
  const {service,erp}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>{throw Error('timeout');}});
  const first=await service.createAppointment(user,booking);
  const record=await service.records.read(user.id,'appointment',booking.id);
  await erp.update('Mobile App Appointment',first.reservation,{mobile_app_user:'another-account',status:'Pending'});
  await assert.rejects(service.confirmReservation(user,record),{code:'unverified_reservation'});
  const identity=await service.identity(user);
  await erp.update('Mobile App Appointment',first.reservation,{mobile_app_user:identity.erpUser,status:'Cancelled'});
  await assert.rejects(service.confirmReservation(user,record),{status:409});
  assert.equal((await service.refreshAppointment(user,record)).status,'cancelled');
  await erp.update('Mobile App Appointment',first.reservation,{status:'Pending',appointment_time:'12:00:00'});
  await assert.rejects(service.confirmReservation(user,record),{status:409});
});

test('a pending Encounter cannot downgrade a confirmed booking and cancellation remains authoritative',async()=>{
  const {service,erp}=setup({webhookUrl:'https://webhook.test'});
  service.fetcher=async()=>Response.json({data:await erp.create('Patient Encounter',{
    doctype:'Patient Encounter',sr_encounter_type:'Appointment',pe_practitioner:'Megha',patient:'test-patient',docstatus:0,sr_notes:`External appointment ID: ${booking.id}`,custom_appointment_status:'Pending'})});
  const first=await service.createAppointment(user,booking);
  assert.equal(first.status,'confirmed');assert.equal(first.encounterSyncPending,false);
  assert.equal((await service.createAppointment(user,booking)).status,'confirmed');
  await erp.update('Mobile App Appointment',first.reservation,{status:'Cancelled'});
  assert.equal((await service.createAppointment(user,booking)).status,'cancelled');
  assert.equal(erp.created.filter(d=>d.type==='Patient Encounter').length,1);
});

test('cancellation while the webhook runs is preserved when attaching the Encounter',async()=>{
  const {service,erp}=setup({webhookUrl:'https://webhook.test'});
  service.fetcher=async()=>{
    const record=await service.records.read(user.id,'appointment',booking.id);
    await erp.update('Mobile App Appointment',record.data.reservation,{status:'Cancelled'});
    return Response.json({data:await erp.create('Patient Encounter',{
      doctype:'Patient Encounter',sr_encounter_type:'Appointment',pe_practitioner:'Megha',patient:'test-patient',docstatus:0,sr_notes:`External appointment ID: ${booking.id}`,custom_appointment_status:'Pending'})});
  };
  assert.equal((await service.createAppointment(user,booking)).status,'cancelled');
});
test('forged free price cannot bypass the backend doctor fee',async () => {
  const {service}=setup();await service.erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:1000});
  await assert.rejects(service.createAppointment(user,{...booking,consultationFee:0,paymentStatus:'free'}),{code:'doctor_fee_changed'});
});

test('missing Razorpay secret fails before reserving a slot or locking payment preparation',async()=>{
  const {service,erp}=setup({payments:new Razorpay({keyId:'rzp_test_example'}),webhookUrl:'https://webhook.test'});
  await erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:1});
  await assert.rejects(service.createAppointment(user,{...booking,consultationFee:1},true),{code:'payment_setup_required'});
  assert.equal(erp.created.length,0);
  assert.equal(service.payments.configured,false);
  const record=await service.records.write(user.id,'appointment',booking.id,{...booking,consultationFee:1},0);
  await assert.rejects(service.paymentOrder(user,record),{code:'payment_setup_required'});
  assert.equal((await service.records.read(user.id,'appointment',booking.id)).data.paymentOrderRequested,undefined);
});
test('a legacy clinic booking removes that slot',async () => {
  const {erp,service}=setup();await erp.create('Clinic Appointment',{practitioner:'Megha',appointment_date:booking.appointmentDate,appointment_time:'10:00:00'});
  assert.equal((await service.availability('Megha',booking.appointmentDate)).slots.length,0);
  await assert.rejects(service.createAppointment(user,booking),{status:409});
});
test('webhook cannot link an unrelated encounter',async () => {
  const {service,erp}=setup();await erp.create('Patient Encounter',{name:'wrong',sr_notes:'Other booking'});
  const row=erp.created.at(-1);
  await assert.rejects(service.attachEncounter(user,{data:booking,revision:1},row.name),{status:409});
});
test('invoices require an explicit Patient link; phone alone grants no access',async () => {
  const {service}=setup();await assert.rejects(service.orders(user),{status:409,code:'patient_link_required'});
});
test('a private file owned by another user is rejected before signing',async () => {
  const {service,erp}=setup();await service.identity(user);
  const file=await erp.create('File',{attached_to_doctype:'Mobile App User',attached_to_name:'other',file_url:'s3://private'});
  await assert.rejects(service.file(user,file.name),{status:404});
});
test('treatment retries preserve the original assessment',async () => {
  const {service}=setup();const body={id:booking.id,questionnaireVersion:'v1',answers:{a:'first'}};
  await service.treatment(user,body); const saved=await service.treatment(user,{...body,answers:{a:'second'}});
  assert.equal(saved.data.answers.a,'first');
});

test('assessment history and idempotency are scoped by both account and app',async()=>{
  const {service,erp}=setup();
  const body={id:booking.id,questionnaireVersion:'v1',answers:{selected_disease:'hair',answer:'siya'}};
  await service.treatment(user,body,'siya-ayurveda');
  await service.treatment(user,{...body,answers:{answer:'seedfit'}},'seedfit');
  await service.treatment({...user,id:'other-account'},body,'seedfit');
  const siya=await service.treatments(user,'siya-ayurveda');
  const seedfit=await service.treatments(user,'seedfit');
  assert.equal(siya.items.length,1);assert.equal(seedfit.items.length,1);
  assert.equal(siya.items[0].data.answers.answer,'siya');
  assert.equal(seedfit.items[0].data.answers.answer,'seedfit');
  assert.equal(seedfit.items[0].data.appId,'seedfit');
  const repeat=await service.treatment(user,{...body,answers:{answer:'changed'}},'seedfit');
  assert.equal(repeat.data.answers.answer,'seedfit');
  assert.equal(erp.created.filter(d=>d.type==='Mobile App Assessment').length,3);
  assert.equal(erp.created.filter(d=>d.kind==='treatment').length,0);
});

test('legacy assessments migrate to their app once without deleting original data',async()=>{
  const {service,erp}=setup();
  const legacy={id:booking.id,questionnaireVersion:'legacy',answers:{a:'original'},result:{title:'Saved'},createdAt:'2026-10-08T10:00:00Z'};
  await service.records.write(user.id,'treatment',booking.id,legacy,0);
  await service.records.write(user.id,'treatment','other-legacy-id-123',{...legacy,id:'other-legacy-id-123',appId:'seedfit'},0);
  const seedfit=await service.treatments(user,'seedfit');
  assert.equal(seedfit.items.length,1);assert.equal(seedfit.items[0].data.id,'other-legacy-id-123');
  const siya=await service.treatments(user,'siya-ayurveda');
  assert.equal(siya.items.length,1);
  assert.deepEqual(siya.items[0].data,{...legacy,appId:'siya-ayurveda'});
  await service.treatments(user,'siya-ayurveda');
  const retry=await service.treatment(user,{...legacy,answers:{a:'changed'}},'siya-ayurveda');
  assert.equal(retry.data.answers.a,'original');
  assert.equal(erp.created.filter(d=>d.type==='Mobile App Assessment').length,2);
  assert.deepEqual((await service.records.read(user.id,'treatment',booking.id)).data,legacy);
});

test('unknown app IDs cannot read or write assessments',async()=>{
  const {service,erp}=setup();
  for (const appId of ['', 'unknown','Seedfit']) {
    await assert.rejects(service.treatments(user,appId),{code:'invalid_app'});
    await assert.rejects(service.treatment(user,{id:booking.id,answers:{}},appId),{code:'invalid_app'});
  }
  assert.equal(erp.created.length,0);
});

test('assessment decode rejects incorrectly scoped ERP results',async()=>{
  const {service,erp}=setup();
  await service.treatment(user,{id:booking.id,questionnaireVersion:'v1',answers:{}},'seedfit');
  const list=erp.list.bind(erp);
  erp.list=(type,filters,...args)=>type==='Mobile App Assessment'
    ? list(type,{},...args):list(type,filters,...args);
  await assert.rejects(service.treatments(user,'siya-ayurveda'),{status:404});
});

test('treatment API routes carry the app selector for both writes and history',async t=>{
  const {service}=setup();
  const server=createApi({service,authenticate:async()=>user});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}/v1/treatments`;
  const response=await fetch(`${base}?app=seedfit`,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:booking.id,questionnaireVersion:'v1',answers:{},appId:'siya-ayurveda'})});
  assert.equal(response.status,200);assert.equal((await response.json()).data.appId,'seedfit');
  assert.equal((await (await fetch(`${base}?app=seedfit`)).json()).items.length,1);
  assert.equal((await (await fetch(base)).json()).items.length,0);
  assert.equal((await fetch(`${base}?app=unknown`)).status,400);
});
test('client-supplied streaks and rewards are ignored',async () => {
  const {service}=setup();const result=await service.saveHabits(user,{revision:0,data:{habits:[{id:'h'}],dailyCompliance:{},currentStreak:999,rewards:[{couponCode:'FORGED'}]}});
  assert.equal(result.data.currentStreak,0);assert.deepEqual(result.data.rewards,[]);
});
test('API requires authentication and returns safe errors',async t => {
  const {service}=setup(); const server=createApi({service,authenticate:async () => {throw new ApiError(401,'unauthenticated','Please sign in');}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/health`)).status,200);
  const response=await fetch(`${base}/v1/profile`);assert.equal(response.status,401);
  assert.deepEqual(await response.json(),{error:{code:'unauthenticated',message:'Please sign in'}});
});

test('a verified webhook encounter is returned with the ERP meeting link and status',async () => {
  const {erp,service}=setup({webhookUrl:'https://webhook.test'});
  await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1});
  service.fetcher=async () => {
    const enc=await erp.create('Patient Encounter',{doctype:'Patient Encounter',patient:'patient-test',docstatus:0,
      sr_notes:`External appointment ID: ${booking.id}`,sr_encounter_place:'Online',custom_appointment_status:'Approved',google_meet_link:'https://meet.google.com/test-link'});
    return Response.json([{data:enc}]);
  };
  const result=await service.createAppointment(user,{...booking,consultationType:'video'});
  assert.equal(result.bookingSyncPending,false);assert.equal(result.status,'confirmed');
  assert.equal(result.meetingLink,'https://meet.google.com/test-link');
  const reservation=await erp.get('Mobile App Appointment',result.reservation);
  assert.equal(reservation.consultation_type,result.meetingLink);
  assert.equal(reservation.is_online,1);
  assert.equal(reservation.google_meet_link,result.meetingLink);
  const second=await service.createAppointment(user,{...booking,consultationType:'video'});
  assert.equal(second.erpEncounterId,result.erpEncounterId);
  assert.equal(erp.created.filter(row=>row.type==='Patient Encounter').length,1);
});
test('cancellation verifies ownership and cancels the ERP reservation',async () => {
  const {service}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>{throw Error('offline')}});
  await service.createAppointment(user,booking);
  await assert.rejects(service.appointmentChange({...user,id:'other'},booking.id,{action:'cancel',requestId:booking.id}),{status:404});
  const request=await service.appointmentChange(user,booking.id,{action:'cancel',requestId:booking.id});
  assert.equal(request.status,'Completed');assert.equal(request.appointment.status,'cancelled');
  assert.equal((await service.records.read(user.id,'appointment',booking.id)).data.status,'cancelled');
});

async function bookingWithClinic() {
  const {erp,service}=setup({webhookUrl:'https://webhook.test'});
  service.fetcher=async()=>{
    let enc=await erp.create('Patient Encounter',{doctype:'Patient Encounter',sr_encounter_type:'Appointment',
      pe_practitioner:booking.doctorId,patient:'patient-test',docstatus:0,custom_appointment_status:'Pending',
      sr_notes:`External appointment ID: ${booking.id}`});
    const clinic=await erp.create('Clinic Appointment',{encounter_reference:enc.name,appointment_status:'Confirmed'});
    enc=await erp.update('Patient Encounter',enc.name,{encounter_reference:clinic.name});
    return Response.json({data:enc});
  };
  const appointment=await service.createAppointment(user,booking);
  return {erp,service,appointment};
}

test('cancellation updates encounter, clinic, reservation and history, with safe retries',async()=>{
  const {erp,service,appointment}=await bookingWithClinic();
  const body={action:'cancel',requestId:'cancel-test'};
  const result=await service.appointmentChange(user,booking.id,body);
  assert.equal(result.status,'Completed');assert.equal(result.appointment.bookingSyncPending,false);
  assert.equal((await erp.get('Mobile App Appointment',appointment.reservation)).status,'Cancelled');
  assert.equal((await erp.get('Patient Encounter',appointment.erpEncounterId)).custom_appointment_status,'Cancelled');
  assert.equal((await erp.get('Clinic Appointment',appointment.erpAppointmentReference)).appointment_status,'Cancelled');
  assert.equal((await service.appointments(user)).items[0].status,'cancelled');
  const calls=erp.cancelCalls.length;
  await service.appointmentChange(user,booking.id,body);
  await service.appointmentChange(user,booking.id,{...body,requestId:'another-retry'});
  assert.equal(erp.cancelCalls.length,calls);
  assert.equal(erp.created.filter(d=>d.type==='Patient Encounter').length,1);
});

test('cancellation cannot reuse a request for another action or change an unrelated encounter',async()=>{
  const {erp,service,appointment}=await bookingWithClinic();
  await service.appointmentChange(user,booking.id,{action:'reschedule',requestId:'same-request'});
  await assert.rejects(service.appointmentChange(user,booking.id,{action:'cancel',requestId:'same-request'}),{code:'idempotency_conflict'});
  await erp.update('Patient Encounter',appointment.erpEncounterId,{sr_notes:`External appointment ID: ${booking.id}-another`});
  await assert.rejects(service.appointmentChange(user,booking.id,{action:'cancel',requestId:'new-request'}),{code:'unverified_encounter'});
  assert.equal(erp.cancelCalls.length,0);
});

test('checked-in appointments and ERP failures never produce a completed cancellation',async()=>{
  const {erp,service,appointment}=await bookingWithClinic();
  await erp.update('Patient Encounter',appointment.erpEncounterId,{custom_appointment_status:'Checked In'});
  await assert.rejects(service.appointmentChange(user,booking.id,{action:'cancel',requestId:'cannot-cancel'}),{code:'cancellation_not_allowed'});
  assert.equal((await erp.get('Mobile App Appointment',appointment.reservation)).status,'Confirmed');
  assert.equal(erp.cancelCalls.length,0);
  await erp.update('Patient Encounter',appointment.erpEncounterId,{custom_appointment_status:'Pending'});
  const method=erp.method.bind(erp);
  erp.method=async(name,...args)=>{
    if(name.endsWith('.update_appointment'))throw new ApiError(502,'erp_request_failed','Unavailable');
    return method(name,...args);
  };
  await assert.rejects(service.appointmentChange(user,booking.id,{action:'cancel',requestId:'failed-cancel'}),{status:502});
  assert.equal((await service.records.read(user.id,'appointment',booking.id)).data.status,'confirmed');
  assert.equal((await service.records.read(user.id,'appointment_request','failed-cancel')).data.status,'Processing');
});

test('partial ERP cancellation resumes without repeating a completed clinic transition',async()=>{
  const {erp,service,appointment}=await bookingWithClinic();
  const update=erp.update.bind(erp);
  erp.update=async(type,name,fields)=>{
    if(type==='Mobile App Appointment' && fields.status==='Cancelled') throw new ApiError(502,'erp_request_failed','Unavailable');
    return update(type,name,fields);
  };
  const body={action:'cancel',requestId:'retry-partial'};
  await assert.rejects(service.appointmentChange(user,booking.id,body),{status:502});
  assert.equal((await erp.get('Patient Encounter',appointment.erpEncounterId)).custom_appointment_status,'Cancelled');
  erp.update=update;
  const result=await service.appointmentChange(user,booking.id,body);
  assert.equal(result.appointment.status,'cancelled');
  assert.equal(erp.cancelCalls.filter(c=>c.doctype==='Patient Encounter').length,1);
});

test('a successful HTTP response without a saved ERP cancellation is rejected',async()=>{
  const {erp,service,appointment}=await bookingWithClinic();
  const method=erp.method.bind(erp);
  erp.method=async(name,...args)=> name.endsWith('.update_appointment')
    ? {status:'Cancelled'} : method(name,...args);
  await assert.rejects(service.appointmentChange(user,booking.id,
    {action:'cancel',requestId:'unverified-cancel'}),{code:'cancellation_unverified'});
  assert.equal((await erp.get('Mobile App Appointment',appointment.reservation)).status,'Confirmed');
  assert.equal((await service.records.read(user.id,'appointment',booking.id)).data.status,'confirmed');
});

test('an encounter arriving after cancellation is cancelled during reconciliation',async()=>{
  const {erp,service}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>{throw Error('timeout');}});
  await service.createAppointment(user,booking);
  await service.appointmentChange(user,booking.id,{action:'cancel',requestId:'cancel-before-encounter'});
  const enc=await erp.create('Patient Encounter',{doctype:'Patient Encounter',sr_encounter_type:'Appointment',
    pe_practitioner:booking.doctorId,patient:'patient-test',docstatus:0,custom_appointment_status:'Pending',
    sr_notes:`External appointment ID: ${booking.id}`});
  const history=await service.appointments(user);
  assert.equal(history.items[0].status,'cancelled');
  assert.equal(history.items[0].erpEncounterId,enc.name);
  assert.equal((await erp.get('Patient Encounter',enc.name)).custom_appointment_status,'Cancelled');
});
test('profile saves strip attempts to change account, patient, email or permissions',async () => {
  const {service}=setup();
  const result=await service.saveProfile(user,{revision:0,data:{name:'Updated',patient:'other',email:'other@example.invalid',account:'other',role:'System Manager'}});
  assert.deepEqual(result.data,{name:'Updated'});
});
test('invoice reads reject other patients and draft invoices',async () => {
  const {service,erp}=setup();await service.identity(user);
  const identity=await service.records.read(user.id,'identity','self');
  const patient=await erp.create('Patient',{});
  await erp.update('Mobile App User',identity.data.erpUser,{profiles:[{patient_id:patient.name}]});
  const other=await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:'another-patient',docstatus:1,items:[]});
  const draft=await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:patient.name,docstatus:0,items:[]});
  await assert.rejects(service.invoice(user,other.name),{status:404});
  await assert.rejects(service.invoice(user,draft.name),{status:404});
});
test('orders work without optional shipping columns and never expose raw invoice fields',async()=>{
  for(const shipping of [{},{sr_si_order_source:'App',si_shipkia_shipment_status:'Shipped',si_shipkia_awb_number:'TRACK-1'}]) {
    const {service,erp}=setup();await service.identity(user);
    const identity=await service.records.read(user.id,'identity','self');
    const patient=await erp.create('Patient',{});
    await erp.update('Mobile App User',identity.data.erpUser,{profiles:[{patient_id:patient.name}]});
    const invoice=await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:patient.name,docstatus:1,grand_total:1499,currency:'INR',
      status:'Unpaid',remarks:'Private clinical notes',contact_email:'private@example.invalid',...shipping});
    await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:'another-patient',docstatus:1});
    await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:patient.name,docstatus:0});
    const list=erp.list.bind(erp);
    erp.list=async(type,filters,fields,options)=>{
      if(type==='Sales Invoice') {assert.deepEqual(fields,['name','posting_date']);assert.deepEqual(filters,{patient:patient.name,docstatus:1,sr_si_patient_department:['in',['Skin/Fertility/Liver/IBS','Siya OPD','Arthritis','Siya Essentials','Siya Ayurveda']]});}
      return list(type,filters,fields,options);
    };
    const result=await service.orders(user);
    assert.equal(result.items.length,1);assert.equal(result.items[0].id,invoice.name);
    assert.equal(result.items[0].total,1499);
    assert.equal(result.items[0].trackingNumber,shipping.si_shipkia_awb_number);
    assert.ok(!JSON.stringify(result).includes('Private clinical notes'));
    assert.ok(!JSON.stringify(result).includes('private@example.invalid'));
  }
});

test('shipment refresh checks ownership, updates events and isolates carrier failures',async()=>{
  const {service,erp}=setup();await service.identity(user);
  const identity=await service.records.read(user.id,'identity','self');
  const patient=await erp.create('Patient',{});
  await erp.update('Mobile App User',identity.data.erpUser,{profiles:[{patient_id:patient.name}]});
  const invoice=await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:patient.name,customer:'customer',docstatus:1,items:[]});
  const other=await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:'other',docstatus:1,items:[]});
  erp.docs.set('DocType/Shipment Tracking Shipment',{name:'Shipment Tracking Shipment'});
  const shipment=await erp.create('Shipment Tracking Shipment',{sales_invoice:invoice.name,patient:patient.name,customer:'customer',
    shipkia_order_id:'ORDER',shipkia_awb_number:'AWB',shipkia_status:'Dispatched',raw_latest_response:'PRIVATE',events:[]});
  let calls=0,failed=false,enabled=true;
  erp.method=async(name,args,write)=>{
    if(name.endsWith('get_tracking_ui_settings')) return {enable_manual_tracking_refresh:enabled};
    assert.ok(name.endsWith('sync_tracking_for_invoice'));assert.equal(write,true);assert.equal(args.invoice_name,invoice.name);calls++;
    if(failed) throw Error('Carrier offline');
    await erp.update('Shipment Tracking Shipment',shipment.name,{shipkia_status:'In transit',last_synced_on:'2026-10-08 12:00:00',
      events:[{status:'In transit',date_time:'2026-10-08 12:00:00',location:'Delhi'}]});
  };
  await assert.rejects(service.refreshInvoiceTracking(user,other.name),{status:404});assert.equal(calls,0);
  const result=await service.refreshInvoiceTracking(user,invoice.name);
  assert.equal(result.refreshState,'updated');assert.equal(result.tracking.status,'In transit');assert.equal(result.tracking.events.length,1);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  failed=true;
  const fallback=await service.refreshInvoiceTracking(user,invoice.name);
  assert.equal(fallback.refreshState,'unavailable');assert.equal(fallback.tracking.status,'In transit');
  enabled=false;
  assert.equal((await service.refreshInvoiceTracking(user,invoice.name)).refreshState,'saved');assert.equal(calls,2);
  await erp.update('Sales Invoice',invoice.name,{si_shipkia_order_id:'FOREIGN'});
  await assert.rejects(service.refreshInvoiceTracking(user,invoice.name),{status:404});assert.equal(calls,2);
  await erp.update('Sales Invoice',invoice.name,{si_shipkia_order_id:'ORDER'});
  await erp.update('Shipment Tracking Shipment',shipment.name,{patient:'other'});
  await assert.rejects(service.refreshInvoiceTracking(user,invoice.name),{status:404});assert.equal(calls,2);
});

test('shipment permission denial preserves owned orders and reports refresh unavailable',async()=>{
  for(const deniedOperation of ['list','get']) {
    const {service,erp}=setup();await service.identity(user);
    const identity=await service.records.read(user.id,'identity','self');
    const patient=await erp.create('Patient',{});
    await erp.update('Mobile App User',identity.data.erpUser,{profiles:[{patient_id:patient.name}]});
    const invoice=await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:patient.name,docstatus:1,grand_total:1499,items:[],si_shipkia_awb_number:'SAVED-AWB'});
    const other=await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:'other',docstatus:1,items:[]});
    erp.docs.set('DocType/Shipment Tracking Shipment',{name:'Shipment Tracking Shipment'});
    await erp.create('Shipment Tracking Shipment',{sales_invoice:invoice.name,patient:patient.name});
    const original=erp[deniedOperation].bind(erp);
    let upstreamStatus=403,reads=0;
    erp[deniedOperation]=async(type,...args)=>{
      if(type==='Shipment Tracking Shipment') {
        reads++;
        throw Object.assign(new ApiError(502,'erp_request_failed','ERP unavailable'),{upstreamStatus});
      }
      return original(type,...args);
    };
    erp.method=async()=>{throw Error('Must not request a carrier refresh');};
    const result=await service.orders(user);
    assert.deepEqual(result.items.map(i=>i.id),[invoice.name]);
    assert.equal(result.items[0].total,1499);
    assert.equal((await service.invoice(user,invoice.name)).tracking.number,'SAVED-AWB');
    const refresh=await service.refreshInvoiceTracking(user,invoice.name);
    assert.equal(refresh.refreshState,'unavailable');assert.equal(refresh.tracking.number,'SAVED-AWB');
    const authorizedReads=reads;
    await assert.rejects(service.invoice(user,other.name),{status:404});
    await assert.rejects(service.refreshInvoiceTracking(user,other.name),{status:404});
    assert.equal(reads,authorizedReads);
    for(upstreamStatus of [401,404,500]) await assert.rejects(service.orders(user),{code:'erp_request_failed'});
  }
});

test('an invoice without a shipment never triggers a carrier request',async()=>{
  const {service,erp}=setup();await service.identity(user);
  const identity=await service.records.read(user.id,'identity','self');
  const patient=await erp.create('Patient',{});
  await erp.update('Mobile App User',identity.data.erpUser,{profiles:[{patient_id:patient.name}]});
  const invoice=await erp.create('Sales Invoice',{sr_si_patient_department:'Siya Ayurveda',patient:patient.name,docstatus:1,items:[]});
  erp.method=async()=>{throw Error('Must not call a tracking integration');};
  assert.deepEqual(await service.refreshInvoiceTracking(user,invoice.name),{tracking:null,refreshState:'not_available'});
});
test('image content is validated before contacting ERP upload',async () => {
  const {service}=setup();
  await assert.rejects(service.upload(user,{mimeType:'image/png',base64:Buffer.from('<script>x</script>').toString('base64')}),{status:400});
});
test('Razorpay verification checks capture, amount, order and customer ownership',async () => {
  const appointment={id:booking.id,consultationFee:1000,paymentOrderId:'order_123'};
  let payment={order_id:'order_123',amount:100000,currency:'INR',status:'captured',amount_refunded:0};
  const gateway=new Razorpay({keyId:'test',keySecret:'test',fetcher:async url=>Response.json(url.includes('/payments/')?payment:{notes:{mobile_account:user.id,appointment_id:booking.id}})});
  assert.equal((await gateway.verify(user,appointment,'pay_123')).status,'captured');
  payment={...payment,amount:1};await assert.rejects(gateway.verify(user,appointment,'pay_123'),{status:409});
  payment={...payment,amount:100000,status:'authorized'};await assert.rejects(gateway.verify(user,appointment,'pay_123'),{status:409});
});
test('paid preparation reserves once and retries return the same order',async () => {
  let created=0;
  const {service,erp}=setup({webhookUrl:'https://webhook.test',payments:{keyId:'test',create:async()=>{created++;return {id:'order_123'}}}});
  await service.erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:1000});
  const first=await service.createAppointment(user,booking,true);
  const second=await service.createAppointment(user,booking,true);
  assert.equal(first.orderId,second.orderId);assert.equal(created,1);
  assert.equal(erp.created.filter(row=>row.type==='Mobile App Appointment').length,1);
});

test('a daily streak does not require using weekly products every day',()=>{
  assert.equal(isPerfectDay({completedHabits:{hair_growth_serum:true}},['hair_growth_serum','hair_shampoo']),true);
  assert.equal(isPerfectDay({completedHabits:{psoria_oil:true}},['psoria_oil']),false);
  assert.equal(isPerfectDay({completedHabitTimes:{psoria_oil_morning:true,psoria_oil_evening:true}},['psoria_oil']),true);
});

test('HTTP booking writes stay disabled until deployment is explicitly enabled',async t=>{
  const {service}=setup();
  const server=createApi({service,authenticate:async()=>user});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const response=await fetch(`http://127.0.0.1:${server.address().port}/v1/appointment-orders`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(booking)});
  assert.equal(response.status,503);assert.equal((await response.json()).error.code,'booking_setup_required');
});

test('ERP avatar changes and removal override stale app photo references', async () => {
  const {service,erp}=setup();const identity=await service.identity(user);
  await service.records.write(user.id,'profile','self',{name:user.name,imageFileId:'stale-file'},0);
  const first=await erp.create('File',{attached_to_doctype:'Mobile App User',attached_to_name:identity.erpUser,file_url:'s3://bucket/first.jpg'});
  await erp.update('Mobile App User',identity.erpUser,{image:first.file_url});
  assert.equal((await service.profile(user)).data.imageFileId,first.name);
  const second=await erp.create('File',{attached_to_doctype:'Mobile App User',attached_to_name:identity.erpUser,file_url:'s3://bucket/second.jpg'});
  await erp.update('Mobile App User',identity.erpUser,{image:second.file_url});
  assert.equal((await service.profile(user)).data.imageFileId,second.name);
  await erp.update('Mobile App User',identity.erpUser,{image:''});
  const cleared=await service.profile(user);
  assert.equal(cleared.data.imageFileId,null);assert.equal(cleared.data.imageSyncPending,false);
});

test('an ERP avatar cannot expose an attachment owned by another account', async () => {
  const {service,erp}=setup();const identity=await service.identity(user);
  const file=await erp.create('File',{attached_to_doctype:'Mobile App User',attached_to_name:'another',file_url:'s3://bucket/private.jpg'});
  await erp.update('Mobile App User',identity.erpUser,{image:file.file_url});
  const profile=await service.profile(user);
  assert.equal(profile.data.imageFileId,null);assert.equal(profile.data.imageSyncPending,true);
});

async function fakeUpload(service,erp,{storage='s3://bucket/upload.jpg',duringUpload,expectedPrivacy='0'}={}) {
  const identity=await service.identity(user);
  erp.request=async (_,request)=>{
    assert.equal(request.body.get('docname'),identity.erpUser);
    assert.equal(request.body.get('is_private'),expectedPrivacy);
    const file=await erp.create('File',{attached_to_doctype:'Mobile App User',attached_to_name:identity.erpUser,file_url:storage,is_private:Number(request.body.get('is_private'))});
    await duringUpload?.();
    return {name:file.name,file_url:'/stale-upload-response.jpg'};
  };
  return identity;
}
const photo={mimeType:'image/jpeg',base64:Buffer.from([255,216,255,1]).toString('base64')};

test('app photo uploads update the ERP Desk image from the saved S3 File',async()=>{
  const {service,erp}=setup();const identity=await fakeUpload(service,erp);
  const result=await service.upload(user,photo);
  const image = new URL((await erp.get('Mobile App User',identity.erpUser)).image, erp.url);
  assert.equal(image.pathname,'/api/method/frappe.handler.download_file');
  assert.equal(image.searchParams.get('file_url'),'s3://bucket/upload.jpg');
  assert.equal((await service.profile(user)).data.imageFileId,result.fileId);
});

test('treatment attachments do not replace the profile photo',async()=>{
  const {service,erp}=setup();const identity=await fakeUpload(service,erp,{expectedPrivacy:'1'});
  await erp.update('Mobile App User',identity.erpUser,{image:'s3://bucket/original.jpg'});
  await service.upload(user,{...photo,purpose:'treatment'});
  assert.equal((await erp.get('Mobile App User',identity.erpUser)).image,'s3://bucket/original.jpg');
});

test('unsupported profile storage preserves the current ERP photo',async()=>{
  const {service,erp}=setup();const identity=await fakeUpload(service,erp,{storage:'/private/files/pending.jpg'});
  await erp.update('Mobile App User',identity.erpUser,{image:'s3://bucket/original.jpg'});
  await assert.rejects(service.upload(user,photo),{code:'image_storage_unavailable'});
  assert.equal((await erp.get('Mobile App User',identity.erpUser)).image,'s3://bucket/original.jpg');
});

test('a profile edited during upload is not silently overwritten',async()=>{
  const {service,erp}=setup();const identity=await fakeUpload(service,erp);
  await erp.update('Mobile App User',identity.erpUser,{modified:'before'});
  const update=erp.update.bind(erp);
  erp.update=async(type,name,fields)=>{
    if(type==='Mobile App User' && fields.image){assert.equal(fields.modified,'before');throw new ApiError(409,'revision_conflict','Changed');}
    return update(type,name,fields);
  };
  await assert.rejects(service.upload(user,photo),{status:409});
});

test('private photo signing uses the installed ERP app and preserves signed URLs',async()=>{
  const {service,erp}=setup();const identity=await service.identity(user);
  const file=await erp.create('File',{attached_to_doctype:'Mobile App User',attached_to_name:identity.erpUser,file_url:'s3://bucket/image.jpg'});
  erp.method=async(method,args)=>{
    assert.equal(method,'sriaas_clinic.api.s3.presign.get_presigned_url');
    assert.equal(args.file_url,file.file_url);assert.equal(args.expires,300);
    return 'https://storage.test/image.jpg?signature=keep-exactly';
  };
  assert.deepEqual(await service.file(user,file.name),{url:'https://storage.test/image.jpg?signature=keep-exactly',expiresIn:300});
});

test('a committed upload with a lost response is reconciled without another POST',async()=>{
  const {service,erp}=setup();const identity=await service.identity(user);let posts=0;
  erp.request=async (_,request)=>{
    posts++;
    await erp.create('File',{file_name:request.body.get('file').name,attached_to_doctype:'Mobile App User',attached_to_name:identity.erpUser,file_url:'s3://bucket/committed.jpg'});
    throw new DOMException('Timed out','TimeoutError');
  };
  const uploaded=await service.upload(user,photo);
  assert.equal(posts,1);
  assert.equal((await service.profile(user)).data.imageFileId,uploaded.fileId);
});


test('ERP controls practitioner details, diseases, charges and online eligibility without an app allowlist',async()=>{
  const {erp,service}=setup();
  await erp.update('Healthcare Practitioner','Megha',{practitioner_name:'Updated ERP name',sr_qualification:'BHMS',
    sr_diseases:[{disease:'Skin Allergy'},{disease:'Fatty Liver Disease'},{disease:'Siya Ayurveda'}],op_consulting_charge:1000.50,
    custom_about_doctor:'Updated biography',custom_accept_online_appointments:0,image:'/files/doctor.jpg',modified:'v1'});
  let doctor=(await service.doctors()).doctors[0];
  assert.equal(doctor.name,'Updated ERP name');assert.equal(doctor.qualification,'BHMS');
  assert.deepEqual(doctor.expertise,['Skin Allergy','Fatty Liver Disease']);
  assert.equal(doctor.about,'Updated biography');assert.equal(doctor.consultationFee,1000.5);
  assert.equal(doctor.isFreeConsultation,false);assert.equal(doctor.availableConsultationType,'opd');
  assert.deepEqual(doctor.availableDays,['Mon','Sat']);assert.match(doctor.imageUrl,/photo\?app=siya-ayurveda&v=v1$/);
  await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1,image:'',op_consulting_charge:0});
  doctor=(await service.doctors()).doctors[0];
  assert.equal(doctor.availableConsultationType,'all');assert.equal(doctor.imageUrl,'');assert.equal(doctor.isFreeConsultation,true);
  const extra=await erp.create('Healthcare Practitioner',{practitioner_name:'New doctor',status:'Active',sr_diseases:[{disease:'Siya Ayurveda'}],op_consulting_charge:250});
  assert.ok((await service.doctors()).doctors.some(d=>d.id===extra.name));
  await erp.update('Healthcare Practitioner','Megha',{status:'Inactive'});
  assert.ok(!(await service.doctors()).doctors.some(d=>d.id==='Megha'));
  await assert.rejects(service.availability('Megha',booking.appointmentDate),{status:404});
});

test('online opt-out blocks video and audio before reservations; opt-in allows video',async()=>{
  const {erp,service}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>Response.json({})});
  for(const consultationType of ['video','audio']) {
    await assert.rejects(service.createAppointment(user,{...booking,consultationType}),{status:400});
  }
  assert.equal(erp.created.length,0);
  await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1});
  const saved=await service.createAppointment(user,{...booking,consultationType:'video'});
  assert.equal(saved.consultationType,'video');
});

test('one backend filters each app by exact ERP disease membership and refreshes tag changes',async()=>{
  const {erp,service}=setup();
  const seed=await erp.create('Healthcare Practitioner',{status:'Active',op_consulting_charge:0,
    sr_diseases:[{disease:'Seedfit'}]});
  const both=await erp.create('Healthcare Practitioner',{status:'Active',op_consulting_charge:0,
    sr_diseases:[{disease:'Seedfit'},{disease:'Siya Ayurveda'}]});
  // Wrong tags, department fallback and missing fees must not expose or break the list.
  await erp.create('Healthcare Practitioner',{status:'Active',department:'Siya Ayurveda',
    sr_diseases:[{disease:'Siya Ayurveda Plus'},{disease:'Skin Allergy'}]});
  await erp.create('Healthcare Practitioner',{status:'Active'});
  const [siya,seedfit]=await Promise.all([service.doctors(),service.doctors('seedfit')]);
  assert.deepEqual(siya.doctors.map(d=>d.id),['Megha',both.name]);
  assert.deepEqual(seedfit.doctors.map(d=>d.id),[seed.name,both.name]);
  await erp.update('Healthcare Practitioner','Megha',{sr_diseases:[{disease:'Seedfit'}]});
  assert.ok(!(await service.doctors()).doctors.some(d=>d.id==='Megha'));
  assert.ok((await service.doctors('seedfit')).doctors.some(d=>d.id==='Megha'));
});

test('wrong-app doctors cannot expose slots or photos or start free/paid bookings',async()=>{
  const {erp,service}=setup();
  await assert.rejects(service.availability('Megha',booking.appointmentDate,undefined,'seedfit'),{status:404});
  await assert.rejects(service.doctorPhoto('Megha','seedfit'),{status:404});
  for(const prepare of [false,true]) {
    await assert.rejects(service.createAppointment(user,booking,prepare,'seedfit'),{status:404});
  }
  assert.equal(erp.created.length,0);
});

test('Seedfit booking retains its app context through slots, storage, webhook and retries',async()=>{
  let payload;
  const {erp,service}=setup({webhookUrl:'https://webhook.test',fetcher:async(_,req)=>{
    payload=JSON.parse(req.body);return Response.json({});
  }});
  await erp.update('Healthcare Practitioner','Megha',{sr_diseases:[{disease:'Seedfit'}],image:'/files/doctor.jpg'});
  const saved=await service.createAppointment(user,booking,false,'seedfit');
  assert.equal(saved.appId,'seedfit');assert.equal(payload.appId,'seedfit');
  assert.match(saved.doctorImage,/app=seedfit&/);
  const reservation=await erp.get('Mobile App Appointment',saved.reservation);
  assert.equal(JSON.parse(reservation.payload_json).appId,'seedfit');
  assert.equal((await service.createAppointment(user,booking,false,'seedfit')).id,saved.id);
  await assert.rejects(service.createAppointment(user,booking),{code:'idempotency_conflict'});
});

test('HTTP routes retain independent app context and reject unknown app IDs',async t=>{
  const {erp,service}=setup();
  await erp.update('Healthcare Practitioner','Megha',{sr_diseases:[{disease:'Seedfit'}],image:'/files/doctor.jpg'});
  await erp.create('File',{attached_to_doctype:'Healthcare Practitioner',attached_to_name:'Megha',file_url:'/files/doctor.jpg'});
  erp.request=async()=>new Response(new Uint8Array([255,216,255]),{headers:{'Content-Type':'image/jpeg'}});
  const server=createApi({service,authenticate:async()=>user,allowBookings:true});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`;
  const [siya,seedfit]=await Promise.all(['siya-ayurveda','seedfit'].map(async app=>(await fetch(`${base}/v1/doctors?app=${app}`)).json()));
  assert.equal(siya.doctors.length,0);assert.equal(seedfit.doctors.length,1);
  assert.equal((await fetch(`${base}${seedfit.doctors[0].imageUrl}`)).status,200);
  assert.equal((await fetch(`${base}/v1/doctors/Megha/slots?app=seedfit&date=${booking.appointmentDate}`)).status,200);
  assert.equal((await fetch(`${base}/v1/doctors/Megha/slots?date=${booking.appointmentDate}`)).status,404);
  for(const app of ['unknown','','constructor']) {
    const response=await fetch(`${base}/v1/doctors?app=${app}`);
    assert.equal(response.status,400);assert.equal((await response.json()).error.code,'invalid_app');
  }
  for(const route of ['appointments','appointment-orders']) {
    const response=await fetch(`${base}/v1/${route}?app=siya-ayurveda`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(booking)});
    assert.equal(response.status,404);
  }
});

test('missing or invalid ERP charges never become free appointments',async()=>{
  for(const fee of [null,undefined,'','invalid',-1]) {
    const {erp,service}=setup();
    await erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:fee});
    await assert.rejects(service.createAppointment(user,booking),{code:'doctor_fee_unavailable'});
    assert.equal(erp.created.length,0);
  }
});

test('independent ERP OPD and Online switches control both apps and all booking modes',async()=>{
  for(const appId of ['siya-ayurveda','seedfit']) {
    for(const [opd,online,expected] of [[1,0,'opd'],[0,1,'online'],[1,1,'all'],[0,0,'none']]) {
      for(const mode of ['opd','video','audio']) {
        const {erp,service}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>Response.json({})});
        await erp.update('Healthcare Practitioner','Megha',{
          sr_diseases:[{disease:'Siya Ayurveda'},{disease:'Seedfit'}],
          custom_accept_opd_appointments:opd,custom_accept_online_appointments:online});
        const doctor=(await service.doctors(appId)).doctors[0];
        assert.equal(doctor.availableConsultationType,expected);
        assert.equal(doctor.isAvailable,Boolean(opd || online));
        assert.equal(doctor.acceptsOpdAppointments,Boolean(opd));
        assert.equal(doctor.acceptsOnlineAppointments,Boolean(online));
        const allowed=mode==='opd' ? opd : online;
        const request=service.createAppointment(user,{...booking,consultationType:mode},false,appId);
        if(allowed) assert.equal((await request).consultationType,mode);
        else { await assert.rejects(request,{status:400});assert.equal(erp.created.length,0); }
        if(!opd && !online) assert.deepEqual((await service.availability('Megha',booking.appointmentDate,undefined,appId)).slots,[]);
      }
    }
  }
});

test('saved appointment type changes are reread before a new booking',async()=>{
  const {erp,service}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>Response.json({})});
  assert.equal((await service.doctors()).doctors[0].availableConsultationType,'opd');
  await erp.update('Healthcare Practitioner','Megha',{custom_accept_opd_appointments:0,custom_accept_online_appointments:1});
  await assert.rejects(service.createAppointment(user,booking),{status:400});
  assert.equal(erp.created.length,0);
  assert.equal((await service.doctors()).doctors[0].availableConsultationType,'online');
  assert.equal((await service.createAppointment(user,{...booking,consultationType:'video'})).consultationType,'video');
});

test('current ERP fee wins over a stale client quote and supports fractional rupees',async()=>{
  let charge;
  const {erp,service}=setup({webhookUrl:'https://webhook.test',payments:{keyId:'test',create:async(_,a)=>{charge=a.consultationFee;return {id:'test-order'};}}});
  await erp.update('Healthcare Practitioner','Megha',{op_consulting_charge:1000.5});
  await assert.rejects(service.createAppointment(user,{...booking,consultationFee:0},true),{code:'doctor_fee_changed'});
  assert.equal(erp.created.length,0);
  const prepared=await service.createAppointment(user,{...booking,consultationFee:1000.5},true);
  assert.equal(charge,1000.5);assert.equal(prepared.amount,1000.5);
});

test('online and OPD bookings charge and persist their own ERP prices in both apps',async()=>{
  for(const appId of ['siya-ayurveda','seedfit']) {
    for(const [opdFee,onlineFee] of [[1,0],[0,499.5],[250,99]]) {
      for(const mode of ['opd','video','audio']) {
        let charged, payload;
        const {erp,service}=setup({webhookUrl:'https://webhook.test',
          fetcher:async(_,request)=>{payload=JSON.parse(request.body);return Response.json({});},
          payments:{keyId:'test',create:async(_,a)=>{charged=a.consultationFee;return {id:'order_test'};},verify:async()=>{}}});
        await erp.update('Healthcare Practitioner','Megha',{sr_diseases:[{disease:'Siya Ayurveda'},{disease:'Seedfit'}],
          custom_accept_online_appointments:1,op_consulting_charge:opdFee,custom_online_consulting_charge:onlineFee});
        const fee=mode==='opd'?opdFee:onlineFee;
        const profile=(await service.doctors(appId)).doctors[0];
        assert.equal(profile.consultationFee,opdFee);
        assert.equal(profile.isFreeConsultation,opdFee===0);
        const body={...booking,consultationType:mode,consultationFee:fee};
        await assert.rejects(service.createAppointment(user,{...body,consultationFee:fee+1},true,appId),{code:'doctor_fee_changed'});
        if(fee>0) {
          const order=await service.createAppointment(user,body,true,appId);
          assert.equal(order.amount,fee);assert.equal(charged,fee);
        }
        const saved=await service.createAppointment(user,{...body,paymentId:'payment_test'},false,appId);
        assert.equal(saved.consultationFee,fee);assert.equal(payload.fee,fee);assert.equal(payload.consultationType,mode);
        assert.equal(saved.paymentStatus,fee===0?'free':'paid');
        const reservation=await erp.get('Mobile App Appointment',saved.reservation);
        assert.equal(reservation.is_online,mode==='opd'?0:1);
      }
    }
  }
});

test('enabled online price is required and never falls back to an OPD charge',async()=>{
  for(const fee of [null,undefined,'','invalid',-1]) {
    const {erp,service}=setup();
    await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1,custom_online_consulting_charge:fee});
    await assert.rejects(service.createAppointment(user,{...booking,consultationType:'video'}),{code:'doctor_fee_unavailable'});
    assert.equal(erp.created.length,0);
  }
  const {erp,service}=setup();
  await erp.update('Healthcare Practitioner','Megha',{custom_accept_opd_appointments:0,op_consulting_charge:null,custom_accept_online_appointments:1,custom_online_consulting_charge:150});
  const onlineOnly=(await service.doctors()).doctors[0];
  assert.equal(onlineOnly.consultationFees.video,150);
  assert.equal(onlineOnly.consultationFee,150);
});

test('Meet links follow current ERP data and never appear on OPD bookings',async()=>{
  for(const mode of ['opd','video']) {
    const {erp,service}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>Response.json({})});
    await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1});
    const saved=await service.createAppointment(user,{...booking,consultationType:mode});
    const record=await service.records.read(user.id,'appointment',booking.id);
    const link='https://meet.google.com/abc-defg-hij';
    await erp.update('Mobile App Appointment',saved.reservation,{google_meet_link:link});
    assert.equal((await service.refreshAppointment(user,record)).meetingLink,mode==='video'?link:null);
    const encounter=await erp.create('Patient Encounter',{google_meet_link:link,custom_appointment_status:'Approved'});
    const linked={...record,data:{...record.data,erpEncounterId:encounter.name,meetingLink:link}};
    assert.equal((await service.refreshAppointment(user,linked)).meetingLink,mode==='video'?link:null);
    for(const invalid of ['',null,'https://meet.google.com.evil.test/abc','javascript:alert(1)']) {
      await erp.update('Patient Encounter',encounter.name,{google_meet_link:invalid});
      assert.equal((await service.refreshAppointment(user,linked)).meetingLink,null);
    }
  }
});

test('a delayed ERP Meet link repairs the owned reservation without rebooking',async()=>{
  const {erp,service}=setup({webhookUrl:'https://webhook.test'});
  await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1});
  let deliveries=0;
  service.fetcher=async()=>{
    deliveries++;
    return Response.json({data:await erp.create('Patient Encounter',{
      doctype:'Patient Encounter',patient:'patient-test',sr_encounter_place:'Online',
      sr_notes:`External appointment ID: ${booking.id}`,custom_appointment_status:'Approved',
    })});
  };
  const saved=await service.createAppointment(user,{...booking,consultationType:'video'});
  await erp.update('Mobile App Appointment',saved.reservation,{consultation_type:'OPD Consultation',is_online:0});
  const link='https://meet.google.com/abc-defg-hij';
  await erp.update('Patient Encounter',saved.erpEncounterId,{google_meet_link:link});
  const record=await service.records.read(user.id,'appointment',booking.id);
  const refreshed=await service.refreshAppointment(user,record);
  assert.equal(refreshed.consultationType,'video');assert.equal(refreshed.meetingLink,link);
  const reservation=await erp.get('Mobile App Appointment',saved.reservation);
  assert.equal(reservation.consultation_type,link);assert.equal(reservation.is_online,1);
  assert.equal(reservation.google_meet_link,link);assert.equal(deliveries,1);
  assert.equal(erp.created.filter(d=>d.type==='Mobile App Appointment').length,1);
  await erp.update('Mobile App Appointment',saved.reservation,{patient_encounter:'other',consultation_type:'OPD Consultation',is_online:0});
  await service.refreshAppointment(user,record);
  assert.equal((await erp.get('Mobile App Appointment',saved.reservation)).is_online,0);
});

test('backend creates one meeting, saves it in both ERP records and returns the saved link',async()=>{
  let generated=0,webhookLink;
  const link='https://meet.google.com/abc-defg-hij';
  const {erp,service}=setup({webhookUrl:'https://webhook.test',meetings:{configured:true,create:async()=>{generated++;return link;}}});
  await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1});
  service.fetcher=async(_,request)=>{
    const body=JSON.parse(request.body);webhookLink=body.meetingLink;
    return Response.json({data:await erp.create('Patient Encounter',{
      doctype:'Patient Encounter',patient:'patient-test',pe_practitioner:'Megha',sr_encounter_place:'Online',
      sr_notes:`External appointment ID: ${booking.id}`,custom_appointment_status:'Approved',
    })});
  };
  const result=await service.createAppointment(user,{...booking,appointmentDate:'2030-10-15',consultationType:'video'});
  assert.equal(result.meetingLink,link);assert.equal(webhookLink,link);assert.equal(generated,1);
  assert.equal((await erp.get('Patient Encounter',result.erpEncounterId)).google_meet_link,link);
  const reservation=await erp.get('Mobile App Appointment',result.reservation);
  assert.equal(reservation.consultation_type,link);assert.equal(reservation.is_online,1);
  assert.equal((await service.appointments(user)).items[0].meetingLink,link);assert.equal(generated,1);
  await erp.update('Patient Encounter',result.erpEncounterId,{google_meet_link:null});
  assert.equal((await service.appointments(user)).items[0].meetingLink,null);
  assert.equal(generated,1);
});

test('a script timeout is not replayed and OPD bookings never call Google',async()=>{
  for(const mode of ['opd','video']) {
    let requests=0;
    const {erp,service}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>Response.json({}),
      meetings:{configured:true,create:async()=>{requests++;throw Error('timeout');}}});
    await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1});
    const result=await service.createAppointment(user,{...booking,appointmentDate:'2030-10-15',consultationType:mode});
    assert.equal(result.status,'confirmed');assert.ok(!result.meetingLink);
    await service.appointments(user);await service.appointments(user);
    assert.equal(requests,mode==='video'?1:0);
  }
});

test('ERP save retries reuse the generated link and require successful readback',async()=>{
  let requests=0,failSave=true;
  const link='https://meet.google.com/abc-defg-hij';
  const {erp,service}=setup({webhookUrl:'https://webhook.test',fetcher:async()=>Response.json({}),
    meetings:{configured:true,create:async()=>{requests++;return link;}}});
  await erp.update('Healthcare Practitioner','Megha',{custom_accept_online_appointments:1});
  const update=erp.update.bind(erp);
  erp.update=async(type,name,fields)=>{
    if(type==='Mobile App Appointment' && fields.google_meet_link && failSave) return erp.get(type,name);
    return update(type,name,fields);
  };
  const result=await service.createAppointment(user,{...booking,appointmentDate:'2030-10-15',consultationType:'video'});
  assert.equal(result.meetingLink,null);assert.equal(result.meetingState,'saving');
  failSave=false;
  const refreshed=(await service.appointments(user)).items[0];
  assert.equal(refreshed.meetingLink,link);assert.equal(requests,1);
});

test('doctor photos serve only the selected practitioner attachment and reject non-image content',async()=>{
  const {erp,service}=setup();
  await erp.update('Healthcare Practitioner','Megha',{image:'/files/doctor.jpg'});
  await erp.create('File',{attached_to_doctype:'Mobile App User',attached_to_name:'other',file_url:'/files/doctor.jpg'});
  await assert.rejects(service.doctorPhoto('Megha'),{status:404});
  await erp.create('File',{attached_to_doctype:'Healthcare Practitioner',attached_to_name:'Megha',file_url:'/files/doctor.jpg'});
  let contentType='image/jpeg';
  erp.request=async(path,options)=>{
    assert.equal(options.raw,true);assert.match(path,/download_file/);
    return new Response(new Uint8Array([255,216,255]),{headers:{'Content-Type':contentType}});
  };
  assert.equal((await service.doctorPhoto('Megha')).headers.get('content-type'),'image/jpeg');
  contentType='text/html';
  await assert.rejects(service.doctorPhoto('Megha'),{status:404});
  await erp.update('Healthcare Practitioner','Megha',{image:''});
  await assert.rejects(service.doctorPhoto('Megha'),{status:404});
});

test('public ERP profile upload is visible in profile and file responses',async()=>{
  const {service,erp}=setup();const identity=await fakeUpload(service,erp,{storage:'/files/avatar.jpg'});
  const uploaded=await service.upload(user,photo);
  assert.equal((await erp.get('Mobile App User',identity.erpUser)).image,'/files/avatar.jpg');
  assert.equal((await service.profile(user)).data.imageFileId,uploaded.fileId);
  assert.deepEqual(await service.file(user,uploaded.fileId),{url:new URL('/files/avatar.jpg',erp.url).href,expiresIn:300});
});

test('public download still requires ownership and rejects unsafe or private paths',async()=>{
  const {service,erp}=setup();const identity=await service.identity(user);
  for (const [file_url,is_private,owner] of [
    ['/files/avatar.jpg',0,'someone-else'],
    ['/files/avatar.jpg',1,identity.erpUser],
    ['/private/files/avatar.jpg',1,identity.erpUser],
    ['https://other.test/avatar.jpg',0,identity.erpUser],
    ['//other.test/files/avatar.jpg',0,identity.erpUser],
    ['/files/%2e%2e%2fprivate/avatar.jpg',0,identity.erpUser],
    ['/files/avatar.jpg?redirect=elsewhere',0,identity.erpUser],
    ['/files/avatar.svg',0,identity.erpUser],
  ]) {
    const file=await erp.create('File',{attached_to_doctype:'Mobile App User',attached_to_name:owner,file_url,is_private});
    await assert.rejects(service.file(user,file.name),{status:404});
  }
});

test('treatment images remain private and do not fall back to public ERP files',async()=>{
  const {service,erp}=setup();
  await fakeUpload(service,erp,{storage:'/files/treatment.jpg',expectedPrivacy:'1'});
  await assert.rejects(service.upload(user,{...photo,purpose:'treatment'}),{code:'s3_required'});
});
