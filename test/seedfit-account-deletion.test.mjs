import test from 'node:test';
import assert from 'node:assert/strict';
import {createAccountDeletion} from '../src/account-deletion.mjs';
import {createApi} from '../src/server.mjs';
import {SerialQueue} from '../src/store.mjs';
import {createTenants} from '../src/tenants.mjs';
import {AppSessions} from '../src/app-sessions.mjs';
import {ApiError} from '../src/errors.mjs';

const id = 'gid://shopify/Customer/41';
function fixture({orders=0, token='test-token', mode='success'}={}) {
  const records = new Map();
  const store = {
    async read(account,kind,key) { return records.get(JSON.stringify([account,kind,key])); },
    async write(account,kind,key,data,revision) {
      const name = JSON.stringify([account,kind,key]);
      assert.equal(records.get(name)?.revision ?? 0,revision);
      const saved = {data, revision:revision+1};
      records.set(name,saved);
      return saved;
    }
  };
  let exists = true, attempts = 0;
  const deletion = createAccountDeletion({domain:'seed-example.myshopify.com', adminToken:token, records:store,
    fetcher:async(url, options) => {
      assert.equal(new URL(url).hostname,'seed-example.myshopify.com');
      assert.equal(options.headers['X-Shopify-Access-Token'],'test-token');
      const {query,variables} = JSON.parse(options.body);
      assert.deepEqual(variables,{id});
      if (query.startsWith('query')) return Response.json({data:{customer:exists ? {id,numberOfOrders:String(orders)} : null}});
      attempts++;
      if (mode==='permission') return Response.json({errors:[{message:'Access denied'}]});
      if (mode==='restricted') return Response.json({data:{customerDelete:{deletedCustomerId:null,userErrors:[{message:'Restricted'}]}}});
      if (mode==='wrong-id') return Response.json({data:{customerDelete:{deletedCustomerId:id+'0',userErrors:[]}}});
      exists=false;
      if (mode==='lost-response') throw new Error('Connection dropped after mutation');
      return Response.json({data:{customerDelete:{deletedCustomerId:id,userErrors:[]}}});
    }});
  return {deletion, store, attempts:()=>attempts, exists:()=>exists};
}

for(const mode of ['success','lost-response']) {
  test('deletion and safe retry: '+mode,async()=>{
    const f=fixture({mode});
    if(mode==='lost-response') await assert.rejects(f.deletion.remove(id),/Connection dropped/);
    assert.deepEqual(await f.deletion.remove(id),{status:'deleted',deletedCustomerId:id});
    assert.deepEqual(await f.deletion.remove(id),{status:'deleted',deletedCustomerId:id});
    assert.equal(f.attempts(),1);
    await assert.rejects(f.deletion.assertActive(id),{code:'account_unavailable'});
    await f.deletion.assertActive(id+'2');
  });
}
test('orders, restrictions, missing permissions and mismatched receipts never signal success',async()=>{
  for(const [options,code] of [[{orders:1},'customer_has_orders'],[{mode:'restricted'},'deletion_restricted'],
      [{mode:'wrong-id'},'deletion_unconfirmed'],[{mode:'permission'},'deletion_unconfirmed'],[{token:''},'deletion_unavailable']]) {
    const f=fixture(options);
    await assert.rejects(f.deletion.remove(id),{code});
    assert.ok(f.exists());
    await f.deletion.assertActive(id);
    if(options.orders || options.token==='') assert.equal(f.attempts(),0);
  }
});
test('only the authenticated Seedfit identity can confirm deletion, and old sessions lose access',async t=>{
  const f=fixture();
  const service={queue:new SerialQueue(),profile:async()=>({ok:true})};
  const sessions = new AppSessions({records:f.store,queue:service.queue,appId:'seedfit'});
  const deviceOne = await sessions.issue({id});
  const deviceTwo = await sessions.issue({id});
  const tenants=app=>({service, sessions:app==='seedfit'?sessions:undefined, deletion:app==='seedfit'?f.deletion:undefined,
    authenticate:async header=>{
      if(header!=='Bearer valid-'+app) throw new ApiError(401,'unauthenticated','Sign in again');
      return {id};
    }});
  const server=createApi({tenants,logError:()=>{}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const call=(app,path,token,body)=>fetch('http://127.0.0.1:'+server.address().port+path+'?app='+app,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    ...(body?{body:JSON.stringify(body)}:{})});
  const payload={confirm:true,expectedAccountId:id};
  const route='/v1/account/delete';
  assert.equal((await call('siya-ayurveda',route,'valid-siya-ayurveda',payload)).status,404);
  assert.equal((await call('seedfit',route,'valid-siya-ayurveda',payload)).status,401);
  assert.equal((await call('seedfit',route,'valid-seedfit',{...payload,confirm:false})).status,409);
  assert.equal((await call('seedfit',route,'valid-seedfit',{...payload,expectedAccountId:id+'0'})).status,409);
  assert.equal(f.attempts(),0);
  assert.deepEqual(await (await call('seedfit',route,deviceOne.token,payload)).json(),{status:'deleted',deletedCustomerId:id});
  assert.equal((await call('seedfit','/v1/profile',deviceTwo.token)).status,403);
  assert.equal((await call('seedfit',route,deviceOne.token,payload)).status,200);
  assert.equal(f.attempts(),1);
  assert.equal((await call('seedfit','/v1/profile','valid-seedfit')).status,403);
  assert.equal((await call('siya-ayurveda','/v1/profile','valid-siya-ayurveda')).status,200);
});

test('copied Siya store settings cannot enable Seedfit deletion',async()=>{
  const sharedDomain='same-shop.myshopify.com';
  const tenants=createTenants({env:{SHOPIFY_DOMAIN:sharedDomain, SEEDFIT_SHOPIFY_DOMAIN:sharedDomain,
    SEEDFIT_SHOPIFY_STOREFRONT_TOKEN:'public', SEEDFIT_SHOPIFY_ADMIN_TOKEN:'admin'},
    erp:{maybe:async()=>null}, fetcher:async()=>assert.fail('must never contact the shared store')});
  await assert.rejects(tenants('seedfit').deletion.remove(id),{code:'deletion_unavailable'});
});
