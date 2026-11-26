'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BotEngine = require('../lib/bot-engine');

const CANDIDATE_BACKEND_PATHS = [
  path.resolve(__dirname, '..', '..', 'doctor-bot-backend', 'server.js'),
  'C:\\Users\\saini\\doctor-bot-backend\\server.js',
];
const BACKEND_SERVER_PATH = CANDIDATE_BACKEND_PATHS.find((p) => {
  try { return fs.existsSync(p); } catch { return false; }
}) || CANDIDATE_BACKEND_PATHS[0];
const INTERNAL_KEY = 'phase3d-real-http-test-internal-key-32chars';

const CLINIC_A_ID = '507f1f77bcf86cd799439111';
const CLINIC_B_ID = '507f1f77bcf86cd799439222';
const DOCTOR_A_ID = '507f1f77bcf86cd799439333';
const DOCTOR_B_ID = '507f1f77bcf86cd799439444';

const PHONE_CLINIC_A = '+919111111111';
const PHONE_CLINIC_B = '+919222222222';
const PHONE_UNKNOWN = '+919999999999';

function getFutureMondayDDMMYYYY() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() !== 1) d.setDate(d.getDate() + 1);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

let canLoadBackend = false;
try {
  canLoadBackend = fs.existsSync(BACKEND_SERVER_PATH);
} catch {
  canLoadBackend = false;
}

describe('Phase 3D Real Local HTTP Integration (doctor-bot-backend, STORE=memory)', { skip: !canLoadBackend }, () => {
  let serverApp;
  let serverInstance;
  let baseUrl;
  let store;

  before(async () => {
    process.env.STORE = 'memory';
    process.env.PORT = process.env.PORT || '15099';
    process.env.INTERNAL_SERVICE_KEY = INTERNAL_KEY;
    process.env.TWILIO_VALIDATE_SIGNATURE = 'false';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase3d-ephemeral-jwt-secret-min32chars';

    serverApp = require(BACKEND_SERVER_PATH);
    if (serverApp.locals && serverApp.locals.storeReadyPromise) {
      await serverApp.locals.storeReadyPromise;
    }
    store = serverApp.locals.store;

    await store.saveClinic({
      name: 'Alpha Health Center',
      phone: PHONE_CLINIC_A,
      active: true,
    }, { clinic: CLINIC_A_ID, create: true });

    await store.saveClinic({
      name: 'Beta Medical Clinic',
      phone: PHONE_CLINIC_B,
      active: true,
    }, { clinic: CLINIC_B_ID, create: true });

    await store.createDoctor({
      _id: DOCTOR_A_ID,
      id: DOCTOR_A_ID,
      name: 'Dr. Alpha Sharma',
      specialty: 'General Physician',
      working_hours: [{ day: 1, start: '09:00', end: '21:00' }],
      holidays: [],
      active: true,
    }, { clinic: CLINIC_A_ID });

    await store.createDoctor({
      _id: DOCTOR_B_ID,
      id: DOCTOR_B_ID,
      name: 'Dr. Beta Varma',
      specialty: 'Cardiologist',
      working_hours: [{ day: 1, start: '09:00', end: '21:00' }],
      holidays: [],
      active: true,
    }, { clinic: CLINIC_B_ID });

    await new Promise((resolve) => {
      serverInstance = serverApp.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
    }
  });

  async function postJson(route, body, key = INTERNAL_KEY) {
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': key,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  test('Real HTTP: Session creation + successful booking + duplicate idempotent retry', async () => {
    const callSid = 'CA_REAL_HTTP_001';
    const futureMonday = getFutureMondayDDMMYYYY();

    // 1. Session creation
    const sessPayload = BotEngine.buildVoiceSessionPayload({
      CallSid: callSid,
      To: PHONE_CLINIC_A,
      From: '+919760849372',
    });
    const sessRes = await postJson('/api/voice/session', sessPayload);
    assert.equal(sessRes.status, 201);
    assert.equal(sessRes.data.ok, true);
    assert.equal(sessRes.data.session.clinic, CLINIC_A_ID);

    // 2. Booking
    const bookPayload = BotEngine.buildBackendAppointmentPayload(
      {
        name: 'Aarav Gupta',
        phone: '+919760849372',
        date: futureMonday,
        time_slot: 'Morning 10:00',
        time_slot_display: 'Morning 10:00',
        reason: 'Fever',
        doctorId: DOCTOR_A_ID,
        call_sid: callSid,
      },
      { CallSid: callSid, To: PHONE_CLINIC_A }
    );
    const bookRes = await postJson('/api/voice/book', bookPayload);
    assert.equal(bookRes.status, 201);
    const handled201 = BotEngine.handleBackendResponse(bookRes.status, bookRes.data, bookPayload);
    assert.equal(handled201.success, true);

    // 3. Duplicate retry with same call_sid -> 200 idempotent
    const retryRes = await postJson('/api/voice/book', bookPayload);
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.data.idempotent, true);
    const handled200 = BotEngine.handleBackendResponse(retryRes.status, retryRes.data, bookPayload);
    assert.equal(handled200.success, true);
    assert.equal(handled200.idempotent, true);

    // 4. Same call_sid retried with DIFFERENT booking parameters -> 409 IDEMPOTENCY_CONFLICT
    const mismatchRes = await postJson('/api/voice/book', Object.assign({}, bookPayload, {
      time_slot: 'Morning 11:00',
    }));
    assert.equal(mismatchRes.status, 409);
    const handledMismatch = BotEngine.handleBackendResponse(mismatchRes.status, mismatchRes.data, bookPayload);
    assert.equal(handledMismatch.success, false);
    assert.equal(handledMismatch.status, 'Conflict');
    assert.equal(handledMismatch.conflict, 'call_sid_payload_mismatch');
  });

  test('Real HTTP: Unknown clinic returns 404 and unverified session on book returns 403 InvalidSession', async () => {
    const sessPayload = BotEngine.buildVoiceSessionPayload({
      CallSid: 'CA_REAL_UNKNOWN',
      To: PHONE_UNKNOWN,
      From: '+919760849372',
    });
    const sessRes = await postJson('/api/voice/session', sessPayload);
    assert.equal(sessRes.status, 404);
    const handledSess = BotEngine.handleSessionResponse(sessRes.status, sessRes.data);
    assert.equal(handledSess.ok, false);
    assert.equal(handledSess.status, 'UnknownClinic');

    // Booking without verified session -> 403
    const bookRes = await postJson('/api/voice/book', {
      call_sid: 'CA_NEVER_CREATED',
      name: 'Test Patient',
      phone: '+919760849372',
      date: getFutureMondayDDMMYYYY(),
      time_slot: 'Morning 10:00',
      reason: 'Fever',
    });
    assert.equal(bookRes.status, 403);
    const handledBook = BotEngine.handleBackendResponse(bookRes.status, bookRes.data, {});
    assert.equal(handledBook.success, false);
    assert.equal(handledBook.status, 'InvalidSession');
  });

  test('Real HTTP: Cross-clinic access rejection (403 on clinic override, 400 on foreign doctorId) and 401 bad key', async () => {
    const callSid = 'CA_REAL_CROSS_CLINIC';
    const futureMonday = getFutureMondayDDMMYYYY();

    const sessRes = await postJson('/api/voice/session', {
      call_sid: callSid,
      to: PHONE_CLINIC_A,
      from: '+919760849372',
    });
    assert.equal(sessRes.status, 201);

    // Unauthorized internal key -> 401
    const unauthRes = await postJson('/api/voice/book', {
      call_sid: callSid,
      name: 'Rohan',
      phone: '+919760849372',
      date: futureMonday,
      time_slot: 'Morning 11:00',
      reason: 'Checkup',
    }, 'wrong-key');
    assert.equal(unauthRes.status, 401);

    // Cross-clinic clinic override -> 403
    const crossClinicRes = await postJson('/api/voice/book', {
      call_sid: callSid,
      clinic: CLINIC_B_ID,
      name: 'Rohan',
      phone: '+919760849372',
      date: futureMonday,
      time_slot: 'Morning 11:00',
      reason: 'Checkup',
    });
    assert.equal(crossClinicRes.status, 403);

    // Foreign doctorId -> 400
    const foreignDocRes = await postJson('/api/voice/book', {
      call_sid: callSid,
      doctorId: DOCTOR_B_ID,
      name: 'Rohan',
      phone: '+919760849372',
      date: futureMonday,
      time_slot: 'Morning 11:00',
      reason: 'Checkup',
    });
    assert.equal(foreignDocRes.status, 400);
  });

  test('Real HTTP: Conflicting duplicate booking returns 409 and backend unavailable returns 503', async () => {
    const futureMonday = getFutureMondayDDMMYYYY();

    await postJson('/api/voice/session', {
      call_sid: 'CA_REAL_DUP_1',
      to: PHONE_CLINIC_A,
      from: '+919888877777',
    });
    await postJson('/api/voice/session', {
      call_sid: 'CA_REAL_DUP_2',
      to: PHONE_CLINIC_A,
      from: '+919888877777',
    });

    const firstBook = await postJson('/api/voice/book', {
      call_sid: 'CA_REAL_DUP_1',
      name: 'Meera Joshi',
      phone: '+919888877777',
      date: futureMonday,
      time_slot: 'Afternoon 14:00',
      reason: 'Fever',
    });
    assert.equal(firstBook.status, 201);

    const dupBook = await postJson('/api/voice/book', {
      call_sid: 'CA_REAL_DUP_2',
      name: 'Meera Joshi',
      phone: '+919888877777',
      date: futureMonday,
      time_slot: 'Afternoon 14:00',
      reason: 'Fever',
    });
    assert.equal(dupBook.status, 409);
    const handledDup = BotEngine.handleBackendResponse(dupBook.status, dupBook.data, {});
    assert.equal(handledDup.success, false);
    assert.equal(handledDup.status, 'Duplicate');

    // Simulate backend store unavailable -> 503
    const origReady = serverApp.locals.storeReady;
    serverApp.locals.storeReady = () => false;
    try {
      const unavailRes = await postJson('/api/voice/book', {
        call_sid: 'CA_REAL_DUP_2',
        name: 'Meera Joshi',
        phone: '+919888877777',
        date: futureMonday,
        time_slot: 'Afternoon 15:00',
        reason: 'Fever',
      });
      assert.equal(unavailRes.status, 503);
      const handled503 = BotEngine.handleBackendResponse(unavailRes.status, unavailRes.data, {});
      assert.equal(handled503.success, false);
      assert.equal(handled503.status, 'BackendError');
    } finally {
      serverApp.locals.storeReady = origReady;
    }
  });
});
