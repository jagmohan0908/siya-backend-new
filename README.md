# Siya mobile API — staged ERP migration

This service mediates Flutter → ERPNext. ERP remains the business database; the
service has no separate patient database. Shopify continues to own catalog,
checkout, login-token verification, and issued discount codes. ERP File records
own S3 attachment metadata. n8n remains responsible for appointment automation.

**This is a staged implementation, not a completed production cutover.** Debug,
profile, and release builds all default to `https://siya-backend-new.onrender.com`.
A normal APK/AAB build therefore uses the same ERP-backed features as Android
Studio. `MOBILE_API_BASE_URL` can override the endpoint for a test build; an
explicit empty define selects the legacy build for comparison. The release
scripts explicitly select the Render endpoint and `MOBILE_APP_ID=siya-ayurveda`.
Changing `mobile_backend/.env` affects the backend, not compiled APK settings.
After changing Flutter build configuration, rebuild and install the new APK.
Configured builds never silently fall back to Shopify/Supabase for ERP records.
The reference `mobile_app` ERP source has not been modified.

## Repository layout

This standalone repository was extracted from `mobile_backend/` in
`jagmohan0908/siyaayurveda_app` at commit `99004f18837f7c02c3998dcb34e0f522bd6289ed`.
The Flutter app remains in that separate repository. Backend deployment changes
belong in this repository; changes here do not automatically update the old copy.

## Render development deployment

Connect `jagmohan0908/siya-backend-new` as a new Render Web Service, or use its
`render.yaml` with New > Blueprint. Use a separate development service so the
existing backend keeps running. The supplied Blueprint uses the free plan for
development and manual deployments.

For a manually created Web Service:

| Setting | Value |
| --- | --- |
| Branch | `main` |
| Root directory | Leave blank (backend is at the repository root) |
| Runtime | Node |
| Build command | `npm test` |
| Start command | `npm start` |
| Health check path | `/health` |

Set `NODE_VERSION=22`, `HOST=0.0.0.0`, `BOOKINGS_ENABLED=false`,
`ERP_URL=https://dev-sr.butest.tech`, plus `ERP_TOKEN`, `SHOPIFY_DOMAIN`, and
`SHOPIFY_STOREFRONT_TOKEN` in Render's Environment settings. `ERP_TOKEN` is
`api_key:api_secret` without a `token ` prefix. The Shopify domain must be the
`your-store.myshopify.com` hostname. Let Render supply `PORT`.

The real local `.env` is not included in this repository. Transfer its settings
directly into Render, not into tracked files. Add optional webhook, Razorpay test,
Shopify Admin, and browser CORS settings from `.env.example` when those features
are ready for testing. Keep booking writes disabled until the release
prerequisites below are resolved. `/health` only checks that the process is up.

After deployment, verify `/health` and `/v1/doctors`, then test authenticated flows
with a reviewed test patient. Use the resulting HTTPS URL as the Flutter build's
`MOBILE_API_BASE_URL` in the app repository. No Render database is required: ERP
remains the database. This deployment does not complete production migration.

References: [Render Web Services](https://render.com/docs/web-services),
[Blueprint configuration](https://render.com/docs/blueprint-spec).

## Running locally

Requires Node 22.13+; no npm runtime dependencies. Copy `.env.example` to `.env`
and configure server secrets locally. `.env` is ignored by Git and Docker.

```powershell
cd siya-backend-new
npm run setup:erp
npm start
```

`setup:erp` adds **Siya Mobile Record** and **Mobile App Assessment**, restricted
to System Manager. It never changes existing ERP DocTypes or app source. Before production,
use a dedicated integration user with only the required ERP permissions.

Run behind TLS, with one service process during the staged rollout. Restrict web
origins with `CORS_ORIGINS`. Use the native app's Shopify customer access token as
`Authorization: Bearer …`; the backend verifies it with Shopify. Do not use a
phone number, Supabase email-exchange token, or the literal `shiprocket_session`
as authentication. Customer Account API tokens need a separate verified adapter
before that login mode can use this backend.

```powershell
flutter run --dart-define=MOBILE_API_BASE_URL=http://10.0.2.2:8787
```

The local HTTP exception is restricted to localhost and the Android emulator.
Use HTTPS for a remotely hosted backend. Never include ERP, Razorpay secret, or
Shopify Admin credentials in Dart defines or the APK.

## Implemented routes

| Route | Behavior |
| --- | --- |
| `GET /health` | Process health; not a claim that all integrations are ready |
| `GET /v1/doctors` | ERP practitioner profiles, charges, online eligibility, diseases and schedule days |
| `GET /v1/doctors/:id/slots?date=YYYY-MM-DD` | ERP capacity plus conservative filtering of existing Clinic Appointments |
| `GET /v1/review-avatars` | Signed URLs for the fixed, public Indian illustration asset records |
| `GET /v1/profile`, `PUT /v1/profile` | Customer-scoped profile with optimistic revision checks |
| `POST /v1/appointment-orders` | Reserve a slot, persist the booking, create a server-priced Razorpay order |
| `POST /v1/appointments`, `GET /v1/appointments` | Create/reconcile bookings and retrieve current ERP status/Meet link |
| `POST /v1/appointments/:id/requests` | Cancel in ERP with verified readback; rescheduling remains a clinic review request |
| `GET /v1/diets` | Patient encounter charts and diet charts matched to purchased ERP items |
| `GET /v1/diets/:id/pdf` | Download an assigned diet chart PDF after verifying patient access |
| `POST /v1/treatments`, `GET /v1/treatments` | Versioned questionnaire, answers, result text and attachment references |
| `GET /v1/habits`, `PUT /v1/habits` | ERP tracker persistence; today's entries, server-calculated streak, revision conflicts |
| `POST /v1/files`, `GET /v1/files/:id` | Private image upload through ERP File→S3; ownership checked before signing |
| `GET /v1/orders?cursor=0` | Submitted Sales Invoices/credit notes and explicitly authorized unbilled Sales Orders |
| `GET /v1/invoices/:id`, `GET /v1/invoices/:id/pdf` | Ownership-checked invoice details and PDF |

Normal versioned writes use `{ "data": {…}, "revision": 0 }`. A stale save returns
409 and must be refreshed, not silently overwritten. The ERP `modified` timestamp
is also supplied on updates for Frappe's server-side concurrency check.

## Identity and historical patient linking

A verified Shopify customer ID maps to an ERP Mobile App User. An existing single
Patient link on that user's profiles can be reused. **Phone/email matching alone
does not grant access to clinical history or invoices.** Unlinked accounts can
save app records but receive `patient_link_required` for clinical/billing history.

The operator-only `scripts/link-patient.mjs` validates a reviewed mapping. Set
`SHOPIFY_CUSTOMER_ID` to the full customer GID and `ERP_PATIENT_ID` to the ERP
patient. It defaults to dry run. Set `APPLY_LINK=1` to save. Setting
`AUTHORIZE_CUSTOMER_INVOICES=1` additionally authorizes that patient's Customer
account, including invoices without a Patient field and unbilled Sales Orders.
Do this only when ownership of that entire Customer account is established.
Run mapping/migration operations during a maintenance window.

No bulk phone-based migration has been performed. Existing Hive, Sheets and
Supabase records remain in place. Their reviewed ownership mapping and import
are prerequisites to a production cutover. Family profiles with multiple Patients
need an explicit profile selector/mapping before exposing their historical data.

## Booking and automation contract

`id` is a stable UUID reused across payment preparation, payment completion and
retries. ERP reservations are deterministic per account/UUID. Siya Ayurveda accepts
the app's Razorpay success callback (`paymentStatus: paid`, `paymentTransactionId`,
and `paymentOrderId`) and confirms the prepared booking without another Razorpay
verification request. Older app payloads with the order in `paymentId` also work.
The backend checks that the order matches the account's prepared booking and
stores `paymentConfirmationSource: checkout_callback`; it deliberately trusts
the client callback and does not independently check capture, amount or refunds.
The consultation fee is unchanged. Seedfit and requests without a paid checkout
callback retain gateway verification of order ownership, amount, INR currency,
captured status and refunds.

The service records webhook intent before POST and never blindly repeats
an uncertain delivery. It reconciles the encounter by the unique external ID in
`sr_notes` when the app retrieves appointments.

Configure a **dev-only** `APPOINTMENT_WEBHOOK_URL` for testing. The current app's
`appointment_eternity` URL was deliberately not copied into the local dev env
because its target ERP/environment has not been confirmed. An optional
`APPOINTMENT_WEBHOOK_SECRET` is sent as `X-Mobile-Webhook-Secret`.
Appointment writes also require `BOOKINGS_ENABLED=true`; leave it false until
the deployment checks below pass. This prevents accidentally enabling bookings
by merely configuring an API URL or webhook.

The webhook receives the booking ID, stable ERP doctor ID, reservation reference,
patient/contact information, fee, payment reference/status and consultation mode.
Free bookings are automatically confirmed after the Mobile App Appointment is
saved and read back as Confirmed in Frappe. Paid bookings use the checkout-success or gateway-verification path described above. A confirmed response includes `reservation`, `status: confirmed`,
and `bookingSyncPending: false`; the app displays "Booking confirmed" and
"Your appointment is confirmed. Our team will contact you soon."

Encounter synchronization is separate (`encounterSyncPending: true` until linked).
The webhook must return the saved Patient Encounter (single object or one-item
array) and retain `External appointment ID: <id>` in `sr_notes`. The backend saves
the video Meet link into ERP's `google_meet_link` after linking the encounter. It rereads that encounter before
linking it. A newly created Pending encounter does not downgrade a confirmed
reservation. Clinic cancellation, check-in and completion remain distinct states.
A webhook timeout does not undo a confirmed reservation or trigger another POST.
Failed or unverified Frappe saves still show verification pending in the app.

Before enabling live appointment writes, finish these deployment checks:

- All ERP booking channels must share capacity validation/locking. The current
  ERP Mobile App Appointment hook locks mobile reservations; the additional
  Clinic Appointment read here is **not atomic with simultaneous staff bookings**.
  A shared ERP transaction/validation hook is still needed for all channels.
- Configure abandoned-payment hold expiry and recovery of payment-order timeouts.
  This staging service retains uncertain reservations for reconciliation instead
  of releasing a potentially paid appointment or charging again.
- Confirm the n8n workflow uses stable ERP doctor IDs, preserves reservation links,
  creates a video link once, and can reconcile a response lost after commit.
- Cancellation uses `mobile_app.api.appointment_calendar` to cancel the owned
  reservation and matching Patient Encounter, including its linked Clinic Appointment.
  The integration account needs permission to cancel through that API. Successful
  responses have `status: Completed` and the verified cancelled `appointment`;
  failed/partial operations can be retried with the same request ID. Late encounters
  are cancelled during history reconciliation. Payment refunds are not automated.
- Have the clinic process pending reschedule `appointment_request` records.

## Habit rewards

The backend ignores client-supplied reward codes and streak counts. A clinic-owned
`habit_plan` record for the account must contain the approved `habitIds` before
automatic reward issuance. `SHOPIFY_ADMIN_TOKEN` needs discount read/write scopes.
After 30 days the backend creates a deterministic, customer-restricted 5% code,
one use, valid 90 days. It looks up the code before retrying Shopify creation.
Progress is saved before contacting Shopify so a provider failure cannot erase it.

Daily streaks follow the app's kit frequencies and exclude weekly products.
Legacy streak/reward migration, clinical plan
assignment, redemption-status synchronization and offline event merging require
validation before enabling rewards for existing users. The app does not invent
new local discount codes when using this backend.

## Files and images

Profile photos are synchronized through **Mobile App User.image**. An app upload
updates this field after its private File reaches S3. The value is a stable ERP
download route (not an expiring S3 link), so authenticated Desk users can display
the sidebar photo. The API also accepts the raw S3 File URL selected by Desk,
checks that the File belongs to this user, and returns its File ID. Removing the
ERP image clears the app photo; old app/Supabase photo caches do not override it.

The Flutter profile refreshes when opened or resumed and every 30 seconds while
visible in the foreground. An unsaved photo selection is preserved. This is
periodic refresh, not an instantaneous push notification.

`S3_PRESIGN_METHOD` defaults to
`sriaas_clinic.api.s3.presign.get_presigned_url`, verified against dev ERP. Set it
to the installed method if another environment uses a different ERP app module.
Uploads allow 50 seconds for ERP/S3 and reconcile a timed-out request by its
unique filename and verified owner before returning an error. They never blindly
repeat the upload. Deploy the updated backend and rebuild the app for this flow.

The ERP S3 pipeline must be configured and healthy. Private app uploads are linked
to the verified Mobile App User; clients cannot provide an arbitrary ERP owner.
The API checks image magic bytes and rejects uploads that did not reach S3.
Only stable File IDs are stored; download links expire.

`scripts/publish-review-assets.mjs` publishes the two generated illustrations and
stores their File IDs in a fixed ERP record. It checks for an existing upload
before retrying. The app has bundled JPEG fallbacks. The existing example review
content is labelled **Sample review**, never presented as a verified testimonial.
Production testimonials should use consented reviewer images and approved text.

## Tests and rollout

```powershell
npm test
npm run check:dev
# Synthetic record CRUD/concurrency test; restricted to dev-sr.butest.tech:
$env:DEV_TEST_WRITES='1'
npm run check:dev
```

From the app root:

```powershell
flutter test --no-pub
flutter build apk --debug --no-pub --dart-define=MOBILE_API_BASE_URL=http://10.0.2.2:8787
```

See `TESTING.md` for observed results and live checks still blocked. Do not enable
the production Dart define until account mapping, data migration, cross-channel
booking concurrency, storage, payments, rewards, and representative invoices have
passed end-to-end tests. Rolling back the Dart define returns to the old integration;
ERP records created by the new service remain available for reconciliation.

Protocol references: [Frappe REST](https://docs.frappe.io/framework/user/en/api/rest),
[Shopify customer verification](https://shopify.dev/docs/api/storefront/latest/queries/customer),
[Shopify discount creation](https://shopify.dev/docs/api/admin-graphql/latest/mutations/discountCodeBasicCreate),
[Razorpay payment verification](https://razorpay.com/docs/api/payments/fetch-with-id/).


## Local ERP through ngrok

The current development ERP root is `https://emission-stable-jackknife.ngrok-free.dev`.
Use that origin as `ERP_URL`, without `/app/doctor-clinical`. The Flutter app still
connects to the Render mobile API; do not put the ERP origin or token in Flutter.

Set `ERP_URL` and the **local ERP** integration account's `ERP_TOKEN` in Render's
Environment settings as well as the ignored local `.env`. A Git push does not
upload `.env` or change Render environment variables. Keep `BOOKINGS_ENABLED=false`
until the booking workflow targets this same ERP and passes its existing checks.
The local Frappe server and ngrok tunnel must both be running for Render to reach it.

Run `npm run setup:erp` on the selected ERP once to add the app's storage DocType,
then `npm run check:dev`. The smoke check allows the original dev host and this
specific ngrok host; writes still require `DEV_TEST_WRITES=1` explicitly.
The local account needs access to Healthcare Practitioner, Practitioner Schedule,
Patient Appointment, Doctor Availability Exception, Mobile App User, Mobile App
Appointment, Clinic Appointment, Siya Mobile Record, Mobile App Assessment, Patient, Patient Encounter,
Diet Chart, Sales Invoice, Sales Order, File, and the configured S3 signing method.
Existing doctypes retain their ERP permissions; the backend never bypasses them.

This is a different ERP database. Confirm existing account/patient links, historical
app records and S3 files before switching users; changing the URL does not migrate
these records. Point n8n's ERP connection at the same database before enabling bookings.

For ngrok hosts, API, upload and PDF requests send the documented
[`ngrok-skip-browser-warning` header](https://ngrok.com/abuse#browser-warning).
ERP authentication remains required.


Doctor details and charges are read from Healthcare Practitioner records on each
refresh and before new bookings. `op_consulting_charge` applies to OPD;
`custom_online_consulting_charge` applies to video/audio. The API's
`consultationFees` contains the separate `opd`, `video`, and `audio` prices.
Clients must use the selected mode's price for display and payment preparation.
Zero is a free visit; missing/invalid charges for an enabled mode block booking.
`custom_accept_opd_appointments` and `custom_accept_online_appointments` independently
control OPD and online (video/audio). The API returns `opd`, `online`, `all`, or
`none` as `availableConsultationType`, plus both boolean flags. With neither
enabled, `isAvailable` is false, slots are empty and new bookings are blocked.
Older ERP installations without the OPD field retain their previous OPD default.
The app refreshes these settings and rechecks them before booking. Active practitioners with ERP schedules/exceptions and the requesting app's disease tag appear automatically.
No static doctor price or mode policy is used. Existing paid bookings retain their
saved quote. The app retains its statistics and reviews for existing doctors.

### Appointment and Google Meet storage

- `Healthcare Practitioner` owns mode switches and prices. The Doctor Clinical
  page edits these values; selecting OPD/Online in the app uses them immediately
  after refresh and carries the selection into booking.
- `Mobile App Appointment` stores the account, practitioner, time,
  `consultation_type`, `is_online`, status and linked `patient_encounter`.
- `Siya Mobile Record` (`kind=appointment`) stores the account-owned booking,
  selected mode, quoted fee, payment state and ERP references. Flutter Hive is
  a local cache/pending-save store; the API refreshes ERP records.
- The existing appointment webhook creates/links `Patient Encounter`. Online
  encounters must use `sr_encounter_type=Appointment` and
  `sr_encounter_place=Online`; in-person encounters use `OPD`.
- The backend calls Siya's existing Google Apps Script Meet deployment after
  confirming an authenticated, paid/free video booking. `GOOGLE_MEET_SCRIPT_URL`
  optionally overrides that deployment; no Google OAuth keys are needed in the
  backend because the script uses its existing Google authorization.
- Before delivering the booking webhook, the backend saves the returned link in
  `Mobile App Appointment.google_meet_link` and sets `consultation_type` to the
  real URL (the current ERP requires this to retain `is_online=1`). Once the
  webhook links the encounter, the backend also saves and rereads
  `Patient Encounter.google_meet_link`. ERP's existing sync copies it into
  `Clinic Appointment`. Existing linked bookings can be repaired on refresh.
- A separate `Siya Mobile Record` (`kind=appointment_meet`) journals generation.
  ERP save retries reuse the generated link. A timed-out provider POST is never
  blindly repeated because the legacy script's idempotency is not verified.
  Such requests stay `needs_review`. Once synchronized, a cleared encounter link
  is not restored from the journal. OPD/cancelled/unpaid bookings never generate
  a meeting. No patient email or attendee list is sent to the script.
- The app reads the linked encounter's current `google_meet_link`; until an
  encounter is linked, it can read the owned Mobile App Appointment's link.
  Cleared/invalid links do not fall back to an old cached link. Only video
  bookings receive a Google Meet action; OPD bookings do not.

Live verification on 2026-10-13 confirmed that the existing Apps Script returns
a real Meet URL and that it saves in Patient Encounter, Mobile App Appointment,
and Clinic Appointment. ERP's separate Calendar OAuth integration reported
`invalid_grant`; backend generation does not depend on repairing that token.
The existing ERP encounter-save hooks still run; this change installs no ERP
module and changes no Google credentials on the ERP server.

`GET /v1/doctors/:id/photo` serves only the selected image attached to that
practitioner, via authenticated ERP download. Local ERP images and S3 images are
supported by this doctor-photo route; patient profile storage is unchanged.

## Shared doctor catalogue for Siya Ayurveda and Seedfit

Both apps use the same backend. Doctor routes and new appointment/order requests
accept `?app=siya-ayurveda` or `?app=seedfit`. The backend matches the exact
`Healthcare Practitioner.sr_diseases[].disease` value: `Siya Ayurveda` or `Seedfit`.
A practitioner with both tags appears in both apps; unrelated or untagged doctors
appear in neither. Unknown/empty app IDs are rejected. Requests without `app`
retain the Siya Ayurveda default for installed older versions.

This filter applies to lists, photos, slots and new bookings. Photo URLs carry
the app ID, and reservations/webhook payloads record `appId`. Tag changes take
effect on the next refresh; existing bookings and cancellation remain accessible.
Online eligibility and charges still come from ERP. The app selector is a public
catalogue filter, not authentication or authorization for patient records.

For Flutter, set `MOBILE_APP_ID` at build time alongside `MOBILE_API_BASE_URL`:

```text
--dart-define=MOBILE_APP_ID=siya-ayurveda
--dart-define=MOBILE_APP_ID=seedfit
```

Choose one ID for each build. This repository defaults to Siya Ayurveda. A
separate Seedfit client must send `app=seedfit` on doctor/slot/booking/order
requests and assessment requests, and use returned photo URLs. Seedfit login configuration is separate
from this catalogue filter; the backend's existing Shopify authentication remains
unchanged and must match the store used by that client.

## Assessments for Siya Ayurveda and Seedfit

`POST /v1/treatments` and `GET /v1/treatments` use **Mobile App Assessment**.
The required ERP **App** field is `Siya Ayurveda` or `Seedfit`. Each record also
contains the verified customer account, optional linked Patient, assessment ID,
questionnaire version, concern, submitted time, answers and result. The API keeps
its existing response shape, so the current Flutter history screen still works.

Send `?app=siya-ayurveda` or `?app=seedfit` on both routes. Omitted app IDs default
to Siya Ayurveda for existing clients; unknown/empty IDs are rejected. Flutter
already sends its `MOBILE_APP_ID`. Records and retry keys include both the verified
account and app. A retry returns the original submission without overwriting it.
The app selector separates histories; it is not a separate authentication tenant.
Shopify authentication remains unchanged, and Seedfit must use a compatible login.

Before deploying these routes against an existing ERP, run from the backend folder:

```powershell
npm run migrate:assessments
```

This writes a backup to the OS temporary directory before creating the schema and
copying legacy `Siya Mobile Record` treatment records. Keep that private backup out
of Git. Unlabeled historical assessments belong to Siya Ayurveda; explicitly
labeled Seedfit assessments retain their app. Answers, results, submission times
and revisions are preserved, and originals remain available through **Original
Mobile Record**. Re-running does not duplicate records. Reads and submissions also
migrate scoped legacy records to cover writes from older backend versions during
rollout. New submissions are stored only in **Mobile App Assessment**.

## Order details, product images and tracking

Order lists and invoice details include the authorized invoice's patient name,
mobile number, patient ID, every line item, totals and available shipment details.
Billing values always come from ERP. Shopify Storefront supplies images matched
by exact variant SKU, or an unambiguous exact product title. Catalogue images
are cached for five minutes; missing/ambiguous products or Shopify outages leave
a placeholder without blocking invoices. No clinical data is sent to Shopify.

`POST /v1/invoices/:id/tracking` verifies invoice ownership before consulting
`Shipment Tracking Shipment`. It refreshes through the installed
`shipment_tracking.api.tracking.sync_tracking_for_invoice` only when a shipment
exists and ERP enables manual refresh. It never creates or dispatches shipments.
A carrier failure returns the saved tracking snapshot with `refreshState:
unavailable`; absent tracking is omitted. The app reads fresh orders on entry,
resume and pull-to-refresh, and refreshes carrier tracking when opening an invoice.
The app displays billing and delivery separately and downloads the ERP invoice PDF.

### Diet charts from purchased medication

On each ERP Diet Chart, select the exact products in `custom_items` (Items) and
attach the PDF in `custom_diet_chart_pdf`. The API matches these item codes against
submitted Sales Invoices for the signed-in account's verified Patient. Drafts,
cancelled invoices, other patients and fully returned item quantities do not grant
automatic charts. Item Group Templates are not expanded by this endpoint; select
the eligible Items explicitly.

Assignments are resolved from ERP on each read, so existing purchases qualify and
mapping changes appear on refresh without changing encounters or invoice records.
Each chart appears once, with matched product names and `autoGenerated: true` for
purchase matches. An existing encounter assignment takes precedence for the same
chart and is displayed as clinic-assigned. The service selects clinic-authored
charts; it does not generate medical advice or infer a diagnosis from product names.

The app refreshes charts on opening, resuming and manual refresh, explains automatic
selection, and offers the attached PDF. Downloads recheck patient eligibility and
proxy only PDF uploads on the configured ERP host; credentials and attachment URLs
are not sent to the app. Remote/S3 PDF links need a separate supported signing flow.


## Invoice-backed habit data with the existing app UI

`GET /v1/habit-tracker?app=siya-ayurveda` (or `seedfit`) returns submitted,
non-return invoices, their Item Group Template display names, and their actual
invoice items. Unpaid submitted invoices qualify. Draft/cancelled invoices do not.
Credit notes linked through `return_against` remove fully returned products from
check-ins. Shared billing customers never expose another named patient's habits.
Only the latest qualifying invoice supplies the tracker and checklist (posting date,
then creation time). Kit and single-product purchases both qualify. Earlier
check-in history is retained, and Orders & invoices still lists all purchases.

The app retains its existing home, checklist, progress, reminders, coins and
purchase navigation. It no longer checks Shopify orders to unlock these screens.
Shopify still supplies catalogue images, purchases and discount issuance.
`kit.name` in order responses resolves the invoice's Item Group Template, not its
internal ID. Kit image and reorder destination may be configured on the template
using `custom_mobile_image_url` (Shopify CDN) and `custom_shopify_product_id`.
Single-product invoices also return `items[].shopifyProductId`, matched by unique
Shopify SKU or exact product title using the shared catalogue cache. Order Again
opens that product in the app; ambiguous or unavailable matches show a message.

Run `npm run setup:erp` before deploying this API. It adds **Mobile App Habit
Tracker Item** and the **Habit Tracker** tab/table on **Mobile App User**.
`PUT /v1/habit-tracker` accepts `{data,revision,date}` from the preceding GET.
The backend resolves account and patient, validates purchased products and the
current India date, preserves historical entries, computes streaks and saves the
payload on the verified user's child row. App and patient separate rows. Parent
`modified` and row revision reject concurrent overwrites, preserving other tabs.
Legacy Siya habit history is read as the initial state and retained on first save;
its original Siya Mobile Record is never deleted. Seedfit does not inherit it.
The legacy approved-plan reward contract is retained; no client-provided reward
codes or streak values are trusted. The existing n8n coupon flow is unchanged.

Item `custom_mobile_habit_frequency` selects the existing onceDaily, twiceDaily
or twiceWeekly checkbox pattern; `custom_mobile_habit_id` optionally retains an
exact prior app habit identity. Blank frequency means as-directed logging with a
single check-in, not an inferred medication dosage. Only transfer known existing
patterns; do not infer new instructions from a product name or disease.

`GET /v1/habit-prescriptions` returns actual drug prescription rows from the
linked patient's non-cancelled encounters (including the existing Ayurveda,
allopathy and homeopathy tables). Empty appointment encounters are omitted.
The original prescription layout displays the clinic's data and hides the entry
when absent. It does not manufacture a doctor, diagnosis, duration or expiry from
a purchase. The standalone backend repository needs these same source/schema
changes; pushing the app alone does not deploy its API.


## ERP support tickets

App builds with `MOBILE_API_BASE_URL` use authenticated `/v1/support-tickets`
endpoints for ticket creation, history, chat, read receipts and closing a ticket.
The existing Flutter screens are retained. The legacy support API and delayed n8n
webhook are bypassed for ERP-enabled builds; there is no fallback on ERP failure.

Run `setup:erp` to add `custom_mobile_app` (Siya Ayurveda / Seedfit) and
`custom_mobile_app_user` on the existing **Support Ticket** DocType. Ownership
comes from the verified login's `user_id`, never a submitted account ID. Reading
or modifying tickets requires both that owner and the matching app. A patient
link is not required to ask for support. Staff should reply in **Support Ticket
Message**, linked to the ticket, with Sender Type **Agent**. Text replies and
status changes appear in the app's existing chat refresh/polling flow. Only
explicitly viewed agent messages are marked read. Existing chat has no attachment
upload UI; attachment delivery is not added by this integration.

Staff-created records must have the exact verified external `user_id` and Mobile
App selected to appear in that account's app. Unlabelled legacy tickets are not
shown across apps. This change does not migrate old API tickets or the separate
App Support Ticket DocType. ERP Date/Time values use the site's Asia/Kolkata zone
and are returned to Flutter with an explicit UTC offset. The app never queues
unsaved support messages offline.

## ERP AI Chat (existing WA Chat Hub, normal ERP token)

QuickLink and Support AI Chat use `src/ai-chat.mjs` in this Node backend. Deploy
this backend on Render with the existing `ERP_URL` and `ERP_TOKEN`. No custom
Python module, WA patch, separate chat secret or OpenAI key is required.
The files under `erp/mobile_app_ai*.py` and `wa-chat-hub-mobile-app.patch` are
legacy local experiments, not deployment prerequisites for this transport.

The backend uses standard authenticated ERP REST operations on Chat Contact,
Chat Conversation and Chat Message. The existing Chat Message after-insert hook
runs WA Chat Hub's AI service. Replies and prompts remain owned by ERP.

- Channels are fixed by validated app ID: Siya Ayurveda Patient App / Seedfit
  Patient App. Never accept a channel, patient or external account from a caller.
- Native mobile contacts use the ERP account/profile identity hash, with no phone
  number. Profile membership does not verify ownership of a medical Patient.
- Every chat operation verifies contact ownership and channel membership. Dev
  masks contact references in document responses, so membership is checked with
  an exact ERP filter using the authenticated account's known contact key.
- Staff notes are excluded; polling cursors must belong to the same conversation.
- Inbound messages use unique ERP dedupe keys. Retrying does not send a second
  message. ERP failures are surfaced, never reported as a successful send.
- New chat preserves prior history and uses the existing unique
  `Chat Conversation.custom_mobile_previous_chat` link for retry protection.
  This field is already configured on dev. Opening resumes the newest created
  conversation. The current native ERP transport binds AI replies to the source
  conversation.
- Contact care team creates the existing app-scoped Support Ticket with a recent
  transcript. It does not call the legacy mobile-app RPC.

Prompts are edited in WA Chat Hub Settings > Account Prompt Maps. Siya's public
support route selects Channel Account Default so the channel prompt is used.
Existing protected-data guards and other apps' prompts remain unchanged.

Product cards use the existing Shopify Storefront credentials in this backend.
`src/chat-products.mjs` matches public catalogue titles/tags to product enquiries,
returns up to three real products, and restricts purchase links to Siya's store.
Order, dosage and side-effect questions do not trigger catalogue suggestions.
Seedfit never receives Siya's catalogue; it needs its own catalogue integration.
No patient details or chat text are sent to Shopify. Catalogue requests have a
bounded timeout and cache; failures leave the ERP chat usable without cards.

The inbound ERP Chat Message stores a catalogue snapshot in transport metadata.
A compact catalogue reference is supplied to ERP with the question so its AI can
explain actual product facts. The app displays the original question. Cards are
attached only to the AI reply whose ERP reply_to_message points to that inbound
message, after conversation/app ownership checks. No model-generated product
links are trusted. History and polling use the same snapshots; prices are the
catalogue prices at the time of the message and checkout confirms current prices.

The current dev tools provide verified shipping history and prescriptions. They
still enforce ERP patient verification. Siya's verified-care route selects its
channel prompt only for already Verified Patient conversations. This backend
does not grant Patient, Sales Invoice or Patient Encounter access or mark an app
profile as medically verified. The former dev-sr.butest.tech test account had no
linked Patient. On srdevportal.tech, the imported test Patient is now linked,
but a profile link still does not replace ERP verification for private AI tools.

Validation:

```sh
npm test
node --env-file=.env scripts/check-dev-readiness.mjs
```

The readiness check is read-only and reports unrelated patient/order access
blocks separately. An authenticated live chat test is still needed to verify
ERP workers, provider settings and automatic replies.


## Fresh ERP test data (srdevportal.tech)

The October 13 test migration uses `export-local-app-test.py` and
`import-local-app-test.mjs`. The export is restricted to the local Jagmohan test
account, its two known invoices, related products/kit, diet mapping/PDF,
encounters, assessment, support ticket, and two practitioners/schedules.
It excludes sessions, credentials, unrelated patients, and integration settings.
Keep the export and its receipt outside Git. The current private export is
`/tmp/siya-local-app-test.json` in the local Ubuntu WSL instance.

The importer is restricted to srdevportal.tech, preserves existing definitions,
keeps a resumable source-to-target receipt, and tags migrated clinical/financial
records with a unique Local Test Source. Copied invoices use the separate
`Siya Ayurveda (Demo)` company, without stock movements or live shipment/payment
creation. Two old placeholder diet SKUs without HSN codes are excluded; the
purchased VitiCalm mapping is retained. Existing encounter data has no drug
prescription, so no medication instructions are invented.

```sh
node --env-file=.env scripts/setup-dev-schema.mjs
node --env-file=.env scripts/import-local-app-test.mjs /path/outside/git/siya-local-app-test.json
node --env-file=.env scripts/setup-test-chat.mjs
node --env-file=.env scripts/check-fresh-erp.mjs /path/outside/git/siya-local-app-test.json 2026-10-14
```

Run the exporter with the local bench Python from its `sites` directory.
The importer continues independent records when invoice numbering is absent.
The ERP's own validation requires its administrator to run, in the server bench:

```sh
bench --site srdevportal.tech set-config sales_invoice_series 'ACC-SINV-.YYYY.-'
bench --site srdevportal.tech clear-cache
```

Invoices remain unimported until that setting exists. Purchase-based diet and
habit screens remain empty until a mapped invoice is submitted. The user's
manual test kit invoice should use Patient `HLC-PAT-2026-00001`, Customer
`CUST-2026-00001`, Company `Siya Ayurveda (Demo)`, and Item Group Template
`IGT-26-00001` (ultimate vitiligo kit): VitiCalm Cream 1499, Vitivitals 1299,
Viti Tab 1299, quantity one each, total INR 4097. A single-product invoice is
VitiCalm Cream, quantity one, INR 1499, without a kit template.

Verified on October 13: 115 backend tests and 72 selected Flutter tests passed;
live patient/profile links, assessment/support history, both apps' doctors and
photos, appointment availability, product images/reorder IDs, and ERP QuickLink
replies with three product cards passed. The imported diet PDF is readable but
is not yet assigned through a purchase. Mobile chat channels now have the
existing ERP AI policy assigned (without it, provider timeouts were zero).
No private-patient verification status was changed.

Remaining configuration: invoice series; ERP S3 storage for the existing mobile
profile/treatment-image flow; appointment webhook credentials/payment test keys
and Shopify discount credentials in the backend. Paid booking, discount creation,
device login, and private AI patient answers were not verified live. The
read-only check writes a private JSON validation report next to the export.

## Shared Seedfit deployment

The server now selects independent services with `app=siya-ayurveda` or `app=seedfit`.
Keep existing unprefixed settings for Siya. Seedfit uses the `SEEDFIT_` variables
listed in `.env.example` for Shopify, payments, appointment webhook, Google Meet
and the booking enable switch. No Seedfit setting falls back to Siya credentials.
Both services use the existing ERP connection. Configure the Seedfit values on
this same Render service before deploying the updated Seedfit client.

Seedfit Mobile App User external IDs and generic record accounts have a
`seedfit:` prefix. Existing Siya IDs are unchanged. Clinic staff explicitly link
the patient; Seedfit never infers clinical access by matching a telephone number.
The backend rereads Seedfit profile links so revocation/linking takes effect.
Seedfit product-card hosts and kit reorder IDs are resolved against its own store.

The local recovered Seedfit payment credentials are test mode. Bookings default
to disabled until the existing Seedfit workflow and server configuration are
verified. No deployment or release is implied by this source change. See the
Seedfit repository's `docs/ERP_INTEGRATION.md` for the app flow and rollout checks.

### Diagnosing failed mobile API requests

Failed requests log a server-generated `request_id`, the HTTP method, a route
template and elapsed milliseconds. The same ID is returned in the
`X-Request-ID` response header. ERP failures additionally log a sanitized
`erp_route`, `erp_method`, `upstream_status` and allowlisted
`upstream_exception`; connection failures use `upstream_failure`.

Use these fields to distinguish mobile authentication failures from ERP
permission, schema and connection failures. Unknown routes/error classes are
redacted. Logs never include query values, record IDs, headers, tokens, request
bodies or ERP tracebacks. Existing response bodies and status handling remain
unchanged. Historical log entries cannot be enriched: reproduce the failing
action after deployment, then correlate its request ID with the new log.

### Shared backend performance (23 October 2026)

Identical ERP resource reads are coalesced within each HTTP request. Each caller
receives a separate document copy, and the next request rechecks current ERP
permissions and patient links. Writes, failures of writes, and custom ERP methods
invalidate cached reads before and after execution. Failed reads and binary
streams are not cached. This applies to both brands without sharing customer
responses between requests.

Support ticket details load in batches of four with unchanged ownership checks
and ordering. Regression tests cover both brands, changed patient links, writes,
failed requests, independent streams and parallel request isolation. Controlled
profile checks use three upstream calls instead of four. A local nine-ticket
fixture with simulated 25 ms upstream latency took 124 ms versus 308 ms using the
previous serial loop; this is not a production timing guarantee.

Deploying this backend update requires no Flutter rebuild or ERP migration. It
does not create or modify patient links for accounts missing an approved mapping.
