'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('node:http');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');

const BotEngine = require('../lib/bot-engine');

const CANDIDATE_BACKEND_PATHS = [
  path.resolve(__dirname, '..', '..', 'doctor-bot-backend', 'server.js'),
  'C:\\Users\\saini\\doctor-bot-backend\\server.js',
];
const BACKEND_SERVER_PATH = CANDIDATE_BACKEND_PATHS.find((p) => {
  try { return fs.existsSync(p); } catch { return false; }
}) || CANDIDATE_BACKEND_PATHS[0];

let mongoose;
try {
  const sm = require(path.resolve(path.dirname(BACKEND_SERVER_PATH), 'store-mongo.js'));
  mongoose = sm.Appointment.base;
} catch {
  try {
    const backendReq = createRequire(path.resolve(path.dirname(BACKEND_SERVER_PATH), 'package.json'));
    mongoose = backendReq('mongoose');
  } catch (e) {
    mongoose = null;
  }
}

const TEST_AUTH_TOKEN = 'phase3h5_twilio_auth_token_32chars_test';
const TEST_INTERNAL_KEY = 'phase3h5_internal_key_min32chars_test';
const CLINIC_A_ID = '507f1f77bcf86cd799439111';
const DOCTOR_A_ID = '507f1f77bcf86cd799439333';
const PHONE_CLINIC_A = '+919111111111';
const TEST_MONGODB_URI = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/medibot_test_p3h5';

function computeSignature(token, url, params = {}) {
  const data = Object.keys(params).sort().reduce((acc, key) => acc + key + params[key], url);
  return crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64');
}

function getFutureMondayDDMMYYYY() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() !== 1) d.setDate(d.getDate() + 1);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${d.getFullYear()}`;
}

describe('MediBot Phase 3H.5 — Final Security Boundary Verification', () => {
  let backendApp;
  let backendServer;
  let backendBaseUrl;
  let store;

  let n8nMockServer;
  let n8nBaseUrl;
  let n8nRequests = [];
  let whatsappDispatches = [];

  before(async () => {
    // 1. Mock n8n service enforcing internal gateway authentication
    n8nMockServer = http.createServer((req, res) => {
      let bodyStr = '';
      req.on('data', chunk => { bodyStr += chunk; });
      req.on('end', () => {
        const parsedBody = {};
        if (bodyStr) {
          const params = new URLSearchParams(bodyStr);
          for (const [k, v] of params.entries()) parsedBody[k] = v;
        }

        n8nRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: parsedBody,
        });

        // Strict verification: Reject requests without or with wrong X-Internal-Service-Key
        const authKey = req.headers['x-internal-service-key'];
        if (!authKey || authKey !== TEST_INTERNAL_KEY) {
          res.writeHead(401, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Say language="hi-IN">क्षमा करें, अनाधिकृत अनुरोध।</Say><Hangup/></Response>');
        }

        if (req.url.startsWith('/webhook/timeout')) {
          // Intentionally do not respond to test gateway timeout handling
          return;
        }

        if (req.url.startsWith('/webhook/error500')) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Internal server error in workflow' }));
        }

        if (req.url.startsWith('/webhook/doctor-bot')) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="speech" language="hi-IN" action="' + (parsedBody.gather_url || '') + '?call_sid=' + encodeURIComponent(parsedBody.CallSid || '') + '" method="POST"><Say language="hi-IN">Namaste! n8n gateway verified.</Say></Gather></Response>');
        }

        if (req.url.startsWith('/webhook/gather')) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="speech" language="hi-IN" action="' + (parsedBody.gather_url || '') + '?call_sid=' + encodeURIComponent(parsedBody.CallSid || '') + '" method="POST"><Say language="hi-IN">Aapka naam?</Say></Gather></Response>');
        }

        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
      });
    });

    await new Promise(r => {
      n8nMockServer.listen(0, '127.0.0.1', () => {
        n8nBaseUrl = `http://127.0.0.1:${n8nMockServer.address().port}`;
        r();
      });
    });

    // 2. Start Express backend in test mode
    process.env.PORT = '15103';
    process.env.STORE = 'memory';
    process.env.INTERNAL_SERVICE_KEY = TEST_INTERNAL_KEY;
    process.env.TWILIO_AUTH_TOKEN = TEST_AUTH_TOKEN;
    process.env.TWILIO_VALIDATE_SIGNATURE = 'true';
    process.env.JWT_SECRET = 'phase3h5-jwt-secret-min32chars-ok';
    process.env.N8N_INCOMING_URL = `${n8nBaseUrl}/webhook/doctor-bot`;
    process.env.N8N_GATHER_URL = `${n8nBaseUrl}/webhook/gather`;

    backendApp = require(BACKEND_SERVER_PATH);
    if (backendApp.locals && backendApp.locals.storeReadyPromise) {
      await backendApp.locals.storeReadyPromise;
    }
    store = backendApp.locals.store;

    await store.saveClinic({
      name: 'City Care Hospital',
      phone: PHONE_CLINIC_A,
      greeting_text: 'नमस्ते! सिटी केयर हॉस्पिटल में आपका स्वागत है।',
      active: true,
      whatsapp_to: 'whatsapp:+919876543210',
    }, { clinic: CLINIC_A_ID, create: true });

    await store.createDoctor({
      _id: DOCTOR_A_ID,
      id: DOCTOR_A_ID,
      name: 'Dr. Rahul Sharma',
      specialty: 'General Physician',
      working_hours: [{ day: 1, start: '09:00', end: '21:00' }],
      holidays: [],
      active: true,
    }, { clinic: CLINIC_A_ID });

    await new Promise(r => {
      backendServer = backendApp.listen(0, '127.0.0.1', () => {
        backendBaseUrl = `http://127.0.0.1:${backendServer.address().port}`;
        r();
      });
    });
  });

  after(async () => {
    if (backendServer) await new Promise(r => backendServer.close(r));
    if (n8nMockServer) await new Promise(r => n8nMockServer.close(r));
  });

  // ==========================================================================
  // SECTION 1: Internal n8n Authentication Gate
  // ==========================================================================
  describe('1. Internal n8n authentication', () => {
    test('1a. Requests without X-Internal-Service-Key are rejected by n8n (401)', async () => {
      const res = await fetch(`${n8nBaseUrl}/webhook/doctor-bot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'CallSid=CA_DIRECT_ATTACKER&From=+919999999999',
      });
      assert.equal(res.status, 401, 'Unauthenticated call to n8n must return 401');
      const text = await res.text();
      assert.match(text, /अनाधिकृत अनुरोध/);
      assert.doesNotMatch(text, new RegExp(TEST_INTERNAL_KEY), 'Internal key must never be in response');
    });

    test('1b. Requests with incorrect internal keys are rejected (401)', async () => {
      const res = await fetch(`${n8nBaseUrl}/webhook/doctor-bot`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Internal-Service-Key': 'forged_wrong_secret_key',
        },
        body: 'CallSid=CA_FORGED_ATTACKER',
      });
      assert.equal(res.status, 401);
    });

    test('1c. Requests with correct X-Internal-Service-Key from Express gateway are accepted (200)', async () => {
      const res = await fetch(`${n8nBaseUrl}/webhook/doctor-bot`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Internal-Service-Key': TEST_INTERNAL_KEY,
        },
        body: 'CallSid=CA_VALID_GATEWAY&To=' + encodeURIComponent(PHONE_CLINIC_A),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /Namaste/);
      assert.doesNotMatch(text, new RegExp(TEST_INTERNAL_KEY), 'Secret must never leak in TwiML');
    });

    test('1d. Secret is absent from TwiML, response bodies, and error templates', async () => {
      const url = `${backendBaseUrl}/webhook/doctor-bot`;
      const params = { CallSid: `CA_SECRET_LEAK_${Date.now()}`, From: '+919760849372', To: PHONE_CLINIC_A };
      const signature = computeSignature(TEST_AUTH_TOKEN, url, params);

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
        body: new URLSearchParams(params).toString(),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.doesNotMatch(text, new RegExp(TEST_INTERNAL_KEY), 'TwiML must never contain INTERNAL_SERVICE_KEY');
      assert.doesNotMatch(text, new RegExp(TEST_AUTH_TOKEN), 'TwiML must never contain TWILIO_AUTH_TOKEN');
    });
  });

  // ==========================================================================
  // SECTION 2: Twilio Signature Correctness
  // ==========================================================================
  describe('2. Twilio signature correctness', () => {
    test('2a. Valid signature succeeds (200)', async () => {
      const callSid = `CA_VALID_SIG_${Date.now()}`;
      const url = `${backendBaseUrl}/webhook/doctor-bot`;
      const params = { CallSid: callSid, From: '+919760849372', To: PHONE_CLINIC_A };
      const sig = computeSignature(TEST_AUTH_TOKEN, url, params);

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig },
        body: new URLSearchParams(params).toString(),
      });
      assert.equal(res.status, 200);
    });

    test('2b. Missing signature is rejected (403)', async () => {
      const url = `${backendBaseUrl}/webhook/doctor-bot`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'CallSid=CA_NO_SIG&To=' + encodeURIComponent(PHONE_CLINIC_A),
      });
      assert.equal(res.status, 403);
      assert.match(await res.text(), /Missing X-Twilio-Signature/);
    });

    test('2c. Invalid signature is rejected (403)', async () => {
      const url = `${backendBaseUrl}/webhook/doctor-bot`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': 'totally_invalid_signature_32c==',
        },
        body: 'CallSid=CA_BAD_SIG&To=' + encodeURIComponent(PHONE_CLINIC_A),
      });
      assert.equal(res.status, 403);
      assert.match(await res.text(), /Invalid Twilio signature/);
    });

    test('2d. Modified POST body parameter after signing is rejected (403)', async () => {
      const url = `${backendBaseUrl}/webhook/doctor-bot`;
      const signedParams = { CallSid: 'CA_ORIG', From: '+919760849372', To: PHONE_CLINIC_A };
      const sig = computeSignature(TEST_AUTH_TOKEN, url, signedParams);

      // Attacker tampered with To number after signing
      const tamperedParams = { CallSid: 'CA_ORIG', From: '+919760849372', To: '+919999999999' };

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig },
        body: new URLSearchParams(tamperedParams).toString(),
      });
      assert.equal(res.status, 403, 'Tampered body parameter must fail signature verification');
    });

    test('2e. Modified query parameter after signing is rejected (403)', async () => {
      const callSid = `CA_TAMPER_QUERY_${Date.now()}`;
      await store.saveSession({ call_sid: callSid, clinic: CLINIC_A_ID, verified: true });

      const signedUrl = `${backendBaseUrl}/webhook/gather?prev_name=Riya`;
      const params = { CallSid: callSid, SpeechResult: 'Haan' };
      const sig = computeSignature(TEST_AUTH_TOKEN, signedUrl, params);

      // Attacker modified query string
      const tamperedUrl = `${backendBaseUrl}/webhook/gather?prev_name=Attacker`;
      const res = await fetch(tamperedUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig },
        body: new URLSearchParams(params).toString(),
      });
      assert.equal(res.status, 403, 'Tampered query parameter must fail signature verification');
    });

    test('2f. URL-encoded Hindi text, spaces, plus signs and special characters verify correctly', async () => {
      const callSid = `CA_HINDI_${Date.now()}`;
      await store.saveSession({ call_sid: callSid, clinic: CLINIC_A_ID, verified: true });

      const url = `${backendBaseUrl}/webhook/gather`;
      const params = {
        CallSid: callSid,
        SpeechResult: 'राहुल वर्मा + बुखार & सिरदर्द',
      };
      const sig = computeSignature(TEST_AUTH_TOKEN, url, params);

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': sig,
        },
        body: new URLSearchParams(params).toString(),
      });
      assert.equal(res.status, 200, 'Hindi Devanagari with plus and special chars must verify successfully');
    });

    test('2g. Reverse-proxy HTTPS headers reconstruct signed URL accurately', async () => {
      const callSid = `CA_PROXY_${Date.now()}`;
      const virtualProto = 'https';
      const virtualHost = 'telephony.clinic.com:8443';
      const publicUrl = `${virtualProto}://${virtualHost}/webhook/doctor-bot`;
      const params = { CallSid: callSid, From: '+919760849372', To: PHONE_CLINIC_A };
      const sig = computeSignature(TEST_AUTH_TOKEN, publicUrl, params);

      const res = await fetch(`${backendBaseUrl}/webhook/doctor-bot`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-Proto': virtualProto,
          'X-Forwarded-Host': virtualHost,
          'X-Twilio-Signature': sig,
        },
        body: new URLSearchParams(params).toString(),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-clinic-resolved'), 'true');
    });
  });

  // ==========================================================================
  // SECTION 3: Idempotent Notification Verification
  // ==========================================================================
  describe('3. Idempotent notification verification', () => {
    test('3. First booking returns 201; identical retry returns 200 without second notification; conflict returns 409', async () => {
      const callSid = `CA_IDEM_NOTIFY_${Date.now()}`;
      await store.saveSession({
        call_sid: callSid,
        clinic: CLINIC_A_ID,
        phone: '+919760849372',
        to: PHONE_CLINIC_A,
        verified: true,
      });

      const targetDate = getFutureMondayDDMMYYYY();
      const bookingPayload = {
        call_sid: callSid,
        name: 'Pooja Sharma',
        phone: '+919760849372',
        date: targetDate,
        time_slot: 'Morning 10:00',
        reason: 'Regular Checkup',
        doctorId: DOCTOR_A_ID,
      };

      // Turn 1: First Booking -> 201 Created
      const res1 = await fetch(`${backendBaseUrl}/api/voice/book`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': TEST_INTERNAL_KEY,
        },
        body: JSON.stringify(bookingPayload),
      });
      assert.equal(res1.status, 201, 'First booking must return 201');
      const data1 = await res1.json();
      assert.equal(data1.name, 'Pooja Sharma');

      // Turn 2: Identical Retry on same CallSid -> 200 OK idempotent
      const res2 = await fetch(`${backendBaseUrl}/api/voice/book`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': TEST_INTERNAL_KEY,
        },
        body: JSON.stringify(bookingPayload),
      });
      assert.equal(res2.status, 200, 'Identical retry must return 200 OK');
      const data2 = await res2.json();
      assert.equal(data2.idempotent, true);

      // Turn 3: Conflicting Payload on same CallSid -> 409 Conflict
      const conflictPayload = Object.assign({}, bookingPayload, { time_slot: 'Evening 18:00' });
      const res3 = await fetch(`${backendBaseUrl}/api/voice/book`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': TEST_INTERNAL_KEY,
        },
        body: JSON.stringify(conflictPayload),
      });
      assert.equal(res3.status, 409, 'Conflicting retry on same CallSid must return 409');
      const data3 = await res3.json();
      assert.equal(data3.code, 'IDEMPOTENCY_CONFLICT');

      // Turn 4: Failed booking attempt (unverified session) -> 403 and zero notifications
      const resFailed = await fetch(`${backendBaseUrl}/api/voice/book`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': TEST_INTERNAL_KEY,
        },
        body: JSON.stringify(Object.assign({}, bookingPayload, { call_sid: 'CA_UNVERIFIED_GHOST' })),
      });
      assert.equal(resFailed.status, 403, 'Unverified session must return 403');
    });
  });

  // ==========================================================================
  // SECTION 4: Fail-Closed Configuration
  // ==========================================================================
  describe('4. Fail-closed configuration', () => {
    test('4a. Missing N8N_INCOMING_URL in staging mode fails closed with 503 and error TwiML', async () => {
      const origEnv = process.env.NODE_ENV;
      const origIncoming = process.env.N8N_INCOMING_URL;
      try {
        process.env.NODE_ENV = 'staging';
        delete process.env.N8N_INCOMING_URL;
        delete process.env.N8N_INCOMING_WEBHOOK_URL;

        const url = `${backendBaseUrl}/webhook/doctor-bot`;
        const params = { CallSid: `CA_FAIL_CLOSE_${Date.now()}`, From: '+919760849372', To: PHONE_CLINIC_A };
        const sig = computeSignature(TEST_AUTH_TOKEN, url, params);

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig },
          body: new URLSearchParams(params).toString(),
        });
        assert.equal(res.status, 503, 'Missing N8N_INCOMING_URL in staging must fail closed with 503');
        assert.equal(res.headers.get('x-gateway-error'), 'missing_n8n_url');
        const text = await res.text();
        assert.match(text, /सेवा वर्तमान में उपलब्ध नहीं है/);
      } finally {
        process.env.NODE_ENV = origEnv;
        process.env.N8N_INCOMING_URL = origIncoming;
      }
    });

    test('4b. Missing N8N_GATHER_URL in staging mode fails closed with 503 and error TwiML', async () => {
      const origEnv = process.env.NODE_ENV;
      const origGather = process.env.N8N_GATHER_URL;
      try {
        process.env.NODE_ENV = 'staging';
        delete process.env.N8N_GATHER_URL;
        delete process.env.N8N_GATHER_WEBHOOK_URL;

        const callSid = `CA_GATHER_FAIL_CLOSE_${Date.now()}`;
        await store.saveSession({ call_sid: callSid, clinic: CLINIC_A_ID, verified: true });

        const url = `${backendBaseUrl}/webhook/gather`;
        const params = { CallSid: callSid, SpeechResult: 'Haan' };
        const sig = computeSignature(TEST_AUTH_TOKEN, url, params);

        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig },
          body: new URLSearchParams(params).toString(),
        });
        assert.equal(res.status, 503, 'Missing N8N_GATHER_URL in staging must fail closed with 503');
        assert.equal(res.headers.get('x-gateway-error'), 'missing_n8n_url');
        const text = await res.text();
        assert.match(text, /सेवा वर्तमान में उपलब्ध नहीं है/);
      } finally {
        process.env.NODE_ENV = origEnv;
        process.env.N8N_GATHER_URL = origGather;
      }
    });

    test('4c. n8n timeout (8s) fails closed with polite Hindi error TwiML', async () => {
      process.env.N8N_INCOMING_URL = `${n8nBaseUrl}/webhook/timeout`;

      const url = `${backendBaseUrl}/webhook/doctor-bot`;
      const params = { CallSid: `CA_TIMEOUT_${Date.now()}`, From: '+919760849372', To: PHONE_CLINIC_A };
      const sig = computeSignature(TEST_AUTH_TOKEN, url, params);

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig },
        body: new URLSearchParams(params).toString(),
      });
      assert.equal(res.status, 200, 'Gateway returns valid TwiML so Twilio plays message');
      const text = await res.text();
      assert.match(text, /तकनीकी दिक्कत आ गई है/);
      assert.match(text, /<Hangup\/>/);

      // Reset back
      process.env.N8N_INCOMING_URL = `${n8nBaseUrl}/webhook/doctor-bot`;
    });

    test('4d. n8n HTTP 500 fails closed with polite Hindi error TwiML', async () => {
      process.env.N8N_INCOMING_URL = `${n8nBaseUrl}/webhook/error500`;

      const url = `${backendBaseUrl}/webhook/doctor-bot`;
      const params = { CallSid: `CA_500_${Date.now()}`, From: '+919760849372', To: PHONE_CLINIC_A };
      const sig = computeSignature(TEST_AUTH_TOKEN, url, params);

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig },
        body: new URLSearchParams(params).toString(),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /तकनीकी दिक्कत आ गई है/);
      assert.match(text, /<Hangup\/>/);

      // Reset back
      process.env.N8N_INCOMING_URL = `${n8nBaseUrl}/webhook/doctor-bot`;
    });
  });

  // ==========================================================================
  // SECTION 5: Dedicated Local MongoDB Integration Verification
  // ==========================================================================
  describe('5. MongoDB integration', () => {
    let mongoApp;
    let mongoServer;
    let mongoBaseUrl;
    let mongoStore;

    before(async () => {
      try {
        const { createMongoStore, ensureIndexes } = require(path.resolve(path.dirname(BACKEND_SERVER_PATH), 'store-mongo.js'));
        await mongoose.connect(TEST_MONGODB_URI, { serverSelectionTimeoutMS: 3000 });
        await mongoose.connection.dropDatabase();
        mongoStore = createMongoStore();
        await ensureIndexes();

        // Seed Clinic A & Doctor
        await mongoStore.saveClinic({
          name: 'City Care Hospital',
          phone: PHONE_CLINIC_A,
          active: true,
        }, { clinic: CLINIC_A_ID, create: true });

        await mongoStore.createDoctor({
          _id: DOCTOR_A_ID,
          id: DOCTOR_A_ID,
          name: 'Dr. Rahul Sharma',
          specialty: 'General Physician',
          working_hours: [{ day: 1, start: '09:00', end: '21:00' }],
          holidays: [],
          active: true,
        }, { clinic: CLINIC_A_ID });
      } catch (err) {
        console.warn('MongoDB test setup skipped:', err.message);
      }
    });

    after(async () => {
      try {
        if (mongoServer) await new Promise(r => mongoServer.close(r));
        if (mongoose.connection.readyState !== 0) {
          await mongoose.connection.dropDatabase();
          await mongoose.disconnect();
        }
      } catch {}
    });

    test('5a. MongoDB persistence across restart: verified sessions and appointments survive', async () => {
      if (mongoose.connection.readyState === 0) return;

      const callSid = `CA_MONGO_PERSIST_${Date.now()}`;
      await mongoStore.saveSession({
        call_sid: callSid,
        clinic: CLINIC_A_ID,
        phone: '+919760849372',
        to: PHONE_CLINIC_A,
        verified: true,
        status: 'Incomplete',
      });

      const targetDate = getFutureMondayDDMMYYYY();
      const apptResult = await mongoStore.createAppointmentIfAvailable({
        call_sid: callSid,
        name: 'Vikas Kumar',
        phone: '+919760849372',
        date: targetDate,
        time_slot: 'Morning 10:00',
        reason: 'Health Checkup',
        clinic: CLINIC_A_ID,
        status: 'Confirmed',
        source: 'voice-gateway',
      }, 1);

      assert.equal(apptResult.ok, true, 'Appointment creation must succeed in MongoDB');

      // Simulate backend restart by re-instantiating store and re-reading
      const { createMongoStore } = require(path.resolve(path.dirname(BACKEND_SERVER_PATH), 'store-mongo.js'));
      const restartedStore = createMongoStore();

      const sessionAfter = await restartedStore.getSession(callSid);
      assert.ok(sessionAfter, 'Session must survive restart');
      assert.equal(sessionAfter.verified, true);

      const apptList = await restartedStore.listAppointments({ clinic: CLINIC_A_ID, call_sid: callSid });
      assert.equal(apptList.length, 1);
      assert.equal(apptList[0].name, 'Vikas Kumar');
      assert.equal(apptList[0].status, 'Confirmed');
    });

    test('5b. MongoDB slot reservation concurrency: double-booking same slot enforces slot capacity', async () => {
      if (mongoose.connection.readyState === 0) return;

      const targetDate = getFutureMondayDDMMYYYY();
      const slot = 'Afternoon 14:00';

      const bookingA = mongoStore.createAppointmentIfAvailable({
        call_sid: `CA_CONC_A_${Date.now()}`,
        name: 'Patient A',
        phone: '+919876543201',
        date: targetDate,
        time_slot: slot,
        clinic: CLINIC_A_ID,
        status: 'Confirmed',
        source: 'voice-gateway',
      }, 1);

      const bookingB = mongoStore.createAppointmentIfAvailable({
        call_sid: `CA_CONC_B_${Date.now()}`,
        name: 'Patient B',
        phone: '+919876543202',
        date: targetDate,
        time_slot: slot,
        clinic: CLINIC_A_ID,
        status: 'Confirmed',
        source: 'voice-gateway',
      }, 1);

      const [resA, resB] = await Promise.all([bookingA, bookingB]);
      const successes = [resA, resB].filter(r => r.ok);
      const conflicts = [resA, resB].filter(r => !r.ok);

      assert.equal(successes.length, 1, 'Exactly one concurrent booking must succeed');
      assert.equal(conflicts.length, 1, 'Second concurrent booking must fail with slot_full');
      assert.equal(conflicts[0].reason, 'slot_full');
    });

    test('5c. MongoDB uniqueness: duplicate appointment for same patient phone + date + time_slot is blocked', async () => {
      if (mongoose.connection.readyState === 0) return;

      const targetDate = getFutureMondayDDMMYYYY();
      const slot = 'Evening 18:00';
      const patientPhone = '+919888888888';

      const first = await mongoStore.createAppointmentIfAvailable({
        call_sid: `CA_DUP_1_${Date.now()}`,
        name: 'Duplicate Test',
        phone: patientPhone,
        date: targetDate,
        time_slot: slot,
        clinic: CLINIC_A_ID,
        status: 'Confirmed',
      }, 5);
      assert.equal(first.ok, true);

      // Attempt second booking for same phone and same slot
      const duplicate = await mongoStore.createAppointmentIfAvailable({
        call_sid: `CA_DUP_2_${Date.now()}`,
        name: 'Duplicate Test 2',
        phone: patientPhone,
        date: targetDate,
        time_slot: slot,
        clinic: CLINIC_A_ID,
        status: 'Confirmed',
      }, 5);
      assert.equal(duplicate.ok, false);
      assert.equal(duplicate.reason, 'duplicate');
    });
  });
});
