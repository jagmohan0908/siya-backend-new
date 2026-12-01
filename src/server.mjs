import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {apiRoute, httpMethod} from './diagnostics.mjs';
import {pathToFileURL} from 'node:url';
import {Erp} from './erp.mjs';
import {ApiError, requireValue} from './errors.mjs';
import {createTenants} from './tenants.mjs';
import {withErpReadScope} from './request-reads.mjs';

async function readRawBody(req) {
  requireValue((req.headers['content-type'] || '').startsWith('application/json'), 'Use application/json',415);
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; requireValue(size <= 12_000_000,'Request too large',413); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function readBody(req) {
  const raw = await readRawBody(req);
  try { return JSON.parse(raw.toString()); } catch { throw new ApiError(400,'invalid_json','Invalid JSON'); }
}

export function createApi({service: defaultService, authenticate: defaultAuthenticate, sessions: defaultSessions, tenants, origins = [], allowBookings: defaultBookings = false, logError = entry => console.error(JSON.stringify(entry))}) {
  const limits = new Map();
  const server = createServer((req,res) => withErpReadScope(async () => {
    const requestId = randomUUID(), started = Date.now();
    res.setHeader('X-Request-ID', requestId);
    res.setHeader('Cache-Control','no-store'); res.setHeader('X-Content-Type-Options','nosniff');
    try {
      const origin = req.headers.origin;
      if (origin) {
        requireValue(origins.includes(origin),'Origin not allowed',403);
        res.setHeader('Access-Control-Allow-Origin',origin); res.setHeader('Vary','Origin');
        res.setHeader('Access-Control-Allow-Headers','Authorization,Content-Type');
        res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT,OPTIONS');
      }
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      const now = Date.now();
      if (limits.size > 10000) for (const [key,value] of limits) if (value.until < now) limits.delete(key);
      const ip = req.socket.remoteAddress; let bucket = limits.get(ip);
      if (!bucket || bucket.until < now) { bucket = {count:0,until:now+60000}; limits.set(ip,bucket); }
      requireValue(++bucket.count <= 120,'Too many requests. Please try again shortly.',429);
      const url = new URL(req.url,'http://localhost');
      const appId = url.searchParams.get('app') ?? 'siya-ayurveda';
      requireValue(['siya-ayurveda','seedfit'].includes(appId),'Unknown app ID',400,'invalid_app');
      const tenant = url.pathname === '/health' ? null : tenants?.(appId);
      const service = tenant?.service ?? defaultService;
      const authenticate = tenant?.authenticate ?? defaultAuthenticate;
      const sessions = tenant?.sessions ?? defaultSessions;
      const allowBookings = tenant?.allowBookings ?? defaultBookings;
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      let result;
      if (req.method === 'GET' && url.pathname === '/health') result = {ok:true,version:1};
      else if (req.method === 'POST' && url.pathname === '/v1/shopify-order-created') {
        result = await service.checkoutTracking.receive(await readRawBody(req),req.headers);
        // Delivery diagnostics contain no order, account, contact, or payload data.
        console.info(JSON.stringify({event:'shopify_order_notification',app_id:appId,tracked:result.tracked}));
      }
      else if (req.method === 'POST' && url.pathname === '/v1/session') {
        requireValue(sessions, 'App sessions are not configured yet.',503,'session_setup_required');
        // Never turn a previous app session into a new absolute lifetime.
        requireValue(!sessions.isSession(req.headers.authorization), 'Use your app session directly',400,'invalid_session_exchange');
        await readBody(req);
        const user = await authenticate(req.headers.authorization);
        const identity = service.identity ? await service.queue.run(user.id, async () => {
          await tenant?.deletion?.assertActive(user.id);
          return service.identity(user);
        }) : null;
        result = await sessions.issue(user,identity?.erpUser);
      }
      else if (req.method === 'GET' && url.pathname === '/v1/doctors') result = await service.doctors(appId);
      else if (req.method === 'GET' && parts.length === 4 && parts[0] === 'v1' && parts[1] === 'doctors' && parts[3] === 'photo') result = await service.doctorPhoto(parts[2],appId);
      else if (req.method === 'GET' && url.pathname === '/v1/review-avatars') result = await service.reviewAvatars();
      else if (req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'doctors' && parts[3] === 'slots') {
        result = await service.availability(parts[2],url.searchParams.get('date') || '',undefined,appId);
      } else {
        const appSession = sessions?.isSession(req.headers.authorization);
        const user = appSession ? await sessions.use(req.headers.authorization) : await authenticate(req.headers.authorization);
        const body = ['POST','PUT'].includes(req.method) ? await readBody(req) : {};
        result = await service.queue.run(user.id,async () => {
          const route = `${req.method} ${url.pathname}`;
          if (route === 'POST /v1/account/delete') {
            requireValue(appId === 'seedfit' && tenant?.deletion, 'Endpoint not found', 404, 'not_found');
            requireValue(body?.confirm === true && body.expectedAccountId === user.id,
              'Confirm deletion for the signed-in account.', 409, 'confirmation_required');
            return tenant.deletion.remove(user.id);
          }
          if (route === 'POST /v1/session/logout') {
            requireValue(appSession, 'An app session is required',401,'unauthenticated');
            await sessions.use(req.headers.authorization,true);
            return {ok:true};
          }
          await tenant?.deletion?.assertActive(user.id);
          if (route === 'GET /v1/session') return {accountId:user.id};
          if (route === 'POST /v1/checkout-intents') return service.checkoutTracking.begin(user,body);
          if (route==='POST /v1/ai-chat/session') return service.aiChat.call(user,appId,'open_session',body);
          if (route==='POST /v1/ai-chat/new-session') return service.aiChat.call(user,appId,'new_session',body);
          if (route==='GET /v1/ai-chat/messages') return service.aiChat.call(user,appId,'get_messages',Object.fromEntries(url.searchParams));
          if (route==='POST /v1/ai-chat/messages') return service.aiChat.call(user,appId,'send_message',body);
          if (route==='POST /v1/ai-chat/escalate') return service.aiChat.call(user,appId,'escalate',body);
          if (parts[0]==='v1' && parts[1]==='support-tickets') {
            const query=Object.fromEntries(url.searchParams);
            if(parts.length===2 && req.method==='GET') return service.support.list(user,appId,query);
            if(parts.length===2 && req.method==='POST') return service.support.create(user,appId,body);
            if(parts.length===3 && req.method==='GET') return service.support.messages(user,appId,parts[2]);
            if(parts.length===3 && req.method==='PUT') return service.support.close(user,appId,parts[2],body);
            if(parts.length===4 && parts[3]==='messages' && req.method==='GET') return service.support.messages(user,appId,parts[2],query);
            if(parts.length===4 && parts[3]==='messages' && req.method==='POST') return service.support.send(user,appId,parts[2],body);
            if(parts.length===4 && parts[3]==='read' && req.method==='POST') return service.support.read(user,appId,parts[2],body);
          }
          if (route === 'GET /v1/profile') return service.profile(user);
          if (route === 'PUT /v1/profile') return service.saveProfile(user,body);
          if (route === 'GET /v1/appointments') return service.appointments(user);
          if (route === 'POST /v1/appointments' || route === 'POST /v1/appointment-orders') {
            requireValue(allowBookings,'Appointment booking is temporarily unavailable. No payment was taken.',503,'booking_setup_required');
            return service.createAppointment(user,body,route.endsWith('/appointment-orders'),appId);
          }
          if (req.method === 'POST' && parts[1] === 'appointments' && parts[3] === 'requests') return service.appointmentChange(user,parts[2],body);
          if (route === 'GET /v1/treatments') return service.treatments(user,appId);
          if (route === 'POST /v1/treatments') return service.treatment(user,body,appId);
          if (route === 'GET /v1/diets') return service.diets(user);
          if (req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'diets' && parts.length === 4 && parts[3] === 'pdf') return service.dietPdf(user,parts[2]);
          if (route === 'GET /v1/habit-orders') return service.habitOrders(user,appId,Number(url.searchParams.get('cursor') || 0));
          if (route === 'GET /v1/habit-tracker') return service.erpHabitTracker(user,appId);
          if (route === 'PUT /v1/habit-tracker') return service.saveErpHabitTracker(user,body,appId);
          if (route === 'GET /v1/habit-prescriptions') return service.habitPrescriptions(user,appId);
          if (route === 'GET /v1/habits') return service.habits(user);
          if (route === 'PUT /v1/habits') return service.saveHabits(user,body);
          if (route === 'POST /v1/files') return service.upload(user,body);
          if (req.method === 'GET' && parts[1] === 'files' && parts.length === 3) return service.file(user,parts[2]);
          if (route === 'GET /v1/orders') {
            const offset = Number(url.searchParams.get('cursor') || 0);
            requireValue(Number.isSafeInteger(offset) && offset >= 0 && offset <= 100000,'Invalid cursor');
            return service.orders(user,offset);
          }
          if (req.method === 'POST' && parts[1] === 'invoices' && parts.length === 4 && parts[3] === 'tracking') return service.refreshInvoiceTracking(user,parts[2]);
          if (req.method === 'GET' && parts[1] === 'invoices' && parts.length >= 3) return service.invoice(user,parts[2],parts[3] === 'pdf');
          throw new ApiError(404,'not_found','Endpoint not found');
        });
      }
      if (result instanceof Response) {
        res.setHeader('Content-Type',parts[3] === 'photo' ? result.headers.get('content-type') : 'application/pdf');
        res.end(Buffer.from(await result.arrayBuffer())); return;
      }
      res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(result));
    } catch (error) {
      res.statusCode = error instanceof ApiError ? error.status : 503;
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({error:{code:error instanceof ApiError ? error.code : 'temporarily_unavailable',
        message:error instanceof ApiError ? error.message : 'Service is temporarily unavailable. Please try again.'}}));
      // No request bodies, tokens or medical details in logs.
      logError({event:'request_failed', request_id:requestId,
        method:httpMethod(req.method), route:apiRoute(req.url),
        status:res.statusCode, code:error instanceof ApiError ? error.code : 'internal',
        duration_ms:Date.now() - started, ...error.erpDiagnostic});
    }
  }));
  server.requestTimeout = 30000; server.headersTimeout = 10000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  requireValue(process.env.ERP_URL?.startsWith('https://') && process.env.ERP_TOKEN,'Configure ERP_URL and ERP_TOKEN');
  const erp = new Erp({url:process.env.ERP_URL,token:process.env.ERP_TOKEN});
  const tenants = createTenants({erp});
  const server = createApi({tenants,
    origins:(process.env.CORS_ORIGINS || '').split(',').filter(Boolean)});
  tenants.startQuickLink();
  server.on('close',()=>tenants.stopQuickLink());
  server.listen(Number(process.env.PORT || 8787),process.env.HOST || '127.0.0.1',() => console.log('Shared mobile API listening'));
}
