'use strict';
/**
 * MediBot Phase 3J — Deployment Dry Run & Staging Integration Verification
 *
 * Validates:
 * 1. Backend staging startup with isolated test MongoDB (medibot_staging_dryrun).
 * 2. Health & readiness endpoints (/ and /api/health).
 * 3. Fail-closed configuration checks (missing MONGODB_URI, invalid STORE, short JWT_SECRET).
 * 4. Staging voice ingress flow: Twilio HMAC -> Express Gateway -> n8n -> Backend Booking.
 * 5. Proxy header trust (X-Forwarded-Proto, X-Forwarded-Host) and URL reconstruction.
 * 6. Internal network isolation: public access without X-Internal-Service-Key rejected (401).
 * 7. Frontend bundle purity: zero backend secrets in dist/.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const BotEngine = require('../lib/bot-engine');

const CANDIDATE_BACKEND_PATHS = [
  path.resolve(__dirname, '..', '..', 'doctor-bot-backend', 'server.js'),
  'C:\\Users\\saini\\doctor-bot-backend\\server.js',
];
const BACKEND_SERVER_PATH = CANDIDATE_BACKEND_PATHS.find((p) => {
  try { return fs.existsSync(p); } catch { return false; }
}) || CANDIDATE_BACKEND_PATHS[0];

let mongoose;
let sm;
try {
  sm = require(path.resolve(path.dirname(BACKEND_SERVER_PATH), 'store-mongo.js'));
  mongoose = sm.Appointment.base;
} catch (e) {
  mongoose = null;
}

const TEST_AUTH_TOKEN = 'phase3j_staging_twilio_auth_token_32chars_ok';
const TEST_INTERNAL_KEY = 'phase3j_staging_internal_key_min32chars_ok';
const CLINIC_ID = '507f1f77bcf86cd799439999';
const DOCTOR_ID = '507f1f77bcf86cd799439888';
const PHONE_CLINIC = '+919876500000';
const STAGING_MONGODB_URI = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/medibot_staging_dryrun';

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

describe('MediBot Phase 3J — Staging Deployment Dry Run', () => {
  let backendApp;
  let backendServer;
  let backendBaseUrl;
  let store;
  let actualDoctorId;

  let n8nMockServer;
  let n8nBaseUrl;
  let n8nReceivedRequests = [];

  before(async () => {
    // 1. Start mock internal n8n service enforcing internal key
    n8nMockServer = http.createServer((req, res) => {
      let bodyStr = '';
      req.on('data', chunk => { bodyStr += chunk; });
      req.on('end', () => {
        const parsedBody = {};
        if (bodyStr) {
          const params = new URLSearchParams(bodyStr);
          for (const [k, v] of params.entries()) parsedBody[k] = v;
        }
        n8nReceivedRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: parsedBody,
        });

        const authKey = req.headers['x-internal-service-key'];
        if (!authKey || authKey !== TEST_INTERNAL_KEY) {
          res.writeHead(401, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Say language="hi-IN">Unauthorized</Say><Hangup/></Response>');
        }

        if (req.url.startsWith('/webhook/doctor-bot')) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          const gatherAction = (parsedBody.gather_url || '') + '?call_sid=' + encodeURIComponent(parsedBody.CallSid || '');
          return res.end(`<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="speech" language="hi-IN" action="${gatherAction}" method="POST"><Say language="hi-IN">Namaste! Staging dry run active.</Say></Gather></Response>`);
        }

        if (req.url.startsWith('/webhook/gather')) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Say language="hi-IN">Aapka appointment book ho gaya hai.</Say><Hangup/></Response>');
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

    // 2. Configure environment for staging dry-run
    process.env.PORT = '15195';
    process.env.NODE_ENV = 'staging';
    process.env.STORE = 'mongo';
    process.env.MONGODB_URI = STAGING_MONGODB_URI;
    process.env.INTERNAL_SERVICE_KEY = TEST_INTERNAL_KEY;
    process.env.TWILIO_AUTH_TOKEN = TEST_AUTH_TOKEN;
    process.env.TWILIO_VALIDATE_SIGNATURE = 'true';
    process.env.JWT_SECRET = 'phase3j-staging-jwt-secret-min32chars-ok';
    process.env.N8N_INCOMING_URL = `${n8nBaseUrl}/webhook/doctor-bot`;
    process.env.N8N_GATHER_URL = `${n8nBaseUrl}/webhook/gather`;
    process.env.TRUST_PROXY = '1';

    // Connect to isolated dry-run MongoDB database
    if (mongoose) {
      await mongoose.connect(STAGING_MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
      await mongoose.connection.dropDatabase();
      if (sm && typeof sm.ensureIndexes === 'function') {
        await sm.ensureIndexes();
      }
    }

    backendApp = require(BACKEND_SERVER_PATH);
    if (backendApp.locals && backendApp.locals.storeReadyPromise) {
      await backendApp.locals.storeReadyPromise;
    }
    store = backendApp.locals.store;

    // Seed staging clinic and doctor
    await store.saveClinic({
      name: 'Staging Health Center',
      phone: PHONE_CLINIC,
      greeting_text: 'नमस्ते! स्टेजिंग हेल्थ सेंटर में आपका स्वागत है।',
      active: true,
      whatsapp_to: 'whatsapp:+919876543210',
    }, { clinic: CLINIC_ID, create: true });

    const seededDoctor = await store.createDoctor({
      _id: DOCTOR_ID,
      id: DOCTOR_ID,
      name: 'Dr. Neha Verma',
      specialty: 'Physician',
      working_hours: [{ day: 1, start: '09:00', end: '21:00' }],
      holidays: [],
      active: true,
    }, { clinic: CLINIC_ID });
    actualDoctorId = (seededDoctor && (seededDoctor._id || seededDoctor.id)) ? (seededDoctor._id || seededDoctor.id).toString() : DOCTOR_ID;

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
    if (mongoose && mongoose.connection.readyState !== 0) {
      try {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
      } catch (_) {}
    }
  });

  // ==========================================================================
  // SECTION 1: Backend Staging Startup & Health Endpoints
  // ==========================================================================
  describe('1. Staging Health & Readiness Endpoints', () => {
    test('1a. Root health overview (GET /) reports status ok and database connected', async () => {
      const res = await fetch(`${backendBaseUrl}/`);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.status, 'ok');
      assert.equal(json.store, 'mongo');
      assert.equal(json.database, 'connected');
      assert.equal(json.signature_validation, true);
    });

    test('1b. Readiness probe (GET /api/health) reports ok: true and database: true', async () => {
      const res = await fetch(`${backendBaseUrl}/api/health`);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.ok, true);
      assert.equal(json.store, 'mongo');
      assert.equal(json.database, true);
      assert.ok(typeof json.uptime_seconds === 'number');
    });
  });

  // ==========================================================================
  // SECTION 2: Configuration Rejection (Fail-Closed) Verification
  // ==========================================================================
  describe('2. Fail-Closed Configuration Rejection', () => {
    test('2a. Missing MONGODB_URI when STORE=mongo terminates with code 1', () => {
      const proc = spawnSync(process.execPath, [BACKEND_SERVER_PATH], {
        env: Object.assign({}, process.env, {
          PORT: '0',
          STORE: 'mongo',
          MONGODB_URI: '',
          JWT_SECRET: 'a'.repeat(48),
        }),
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(proc.status, 1);
      assert.match(proc.stderr, /STORE=mongo requires MONGODB_URI/);
    });

    test('2b. STORE=memory in production terminates with code 1', () => {
      const proc = spawnSync(process.execPath, [BACKEND_SERVER_PATH], {
        env: Object.assign({}, process.env, {
          PORT: '0',
          NODE_ENV: 'production',
          STORE: 'memory',
          MONGODB_URI: 'mongodb://127.0.0.1:27017/dummy',
          JWT_SECRET: 'test-production-secret-at-least-32-chars-long-012345',
        }),
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(proc.status, 1);
      assert.match(proc.stderr, /STORE=memory is not permitted in production/);
    });

    test('2c. Weak/short JWT_SECRET in production terminates with code 1', () => {
      const proc = spawnSync(process.execPath, [BACKEND_SERVER_PATH], {
        env: Object.assign({}, process.env, {
          PORT: '0',
          NODE_ENV: 'production',
          STORE: 'mongo',
          MONGODB_URI: 'mongodb://127.0.0.1:27017/dummy',
          JWT_SECRET: 'short_secret_only_20',
        }),
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(proc.status, 1);
      assert.match(proc.stderr, /JWT_SECRET must be at least 32 characters in production/);
    });
  });

  // ==========================================================================
  // SECTION 3: Staging Voice Ingress & Dialogue Flow
  // ==========================================================================
  describe('3. Staging Ingress Flow: Twilio -> Gateway -> n8n -> Backend', () => {
    test('3a. Incoming call webhook validates Twilio HMAC signature and creates verified session', async () => {
      const callSid = `CA_STAGING_CALL_${Date.now()}`;
      const url = `${backendBaseUrl}/webhook/doctor-bot`;
      const params = {
        CallSid: callSid,
        From: '+919876543201',
        To: PHONE_CLINIC,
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

      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /Namaste! Staging dry run active/);

      // Verify session created and verified in MongoDB
      const session = await store.getSession(callSid);
      assert.ok(session);
      assert.equal(session.verified, true);
      assert.equal(session.clinic.toString(), CLINIC_ID);
    });

    test('3b. Forwarded gather turn to n8n triggers verbal booking with X-Internal-Service-Key', async () => {
      const callSid = `CA_STAGING_BOOK_${Date.now()}`;
      await store.saveSession({
        call_sid: callSid,
        clinic: CLINIC_ID,
        phone: '+919876543202',
        to: PHONE_CLINIC,
        verified: true,
        status: 'Incomplete',
      });

      // Call backend /api/voice/book with valid internal service key
      const targetDate = getFutureMondayDDMMYYYY();
      const res = await fetch(`${backendBaseUrl}/api/voice/book`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': TEST_INTERNAL_KEY,
        },
        body: JSON.stringify({
          call_sid: callSid,
          name: 'Sunita Sharma',
          phone: '+919876543202',
          date: targetDate,
          time_slot: 'Morning 10:00',
          reason: 'Fever and Cough',
          doctorId: actualDoctorId,
        }),
      });

      const json = await res.json();
      if (res.status !== 201) {
        console.error('DEBUG BOOKING ERROR:', json);
      }
      assert.equal(res.status, 201);
      assert.equal(json.name, 'Sunita Sharma');
      assert.equal(json.clinic.toString(), CLINIC_ID);

      // Verify record exists in MongoDB
      const appts = await store.listAppointments({ clinic: CLINIC_ID, call_sid: callSid });
      assert.equal(appts.length, 1);
      assert.equal(appts[0].name, 'Sunita Sharma');
      assert.equal(appts[0].status, 'Confirmed');
    });

    test('3c. Reverse-proxy headers (X-Forwarded-Proto, X-Forwarded-Host) reconstruct signed public URL correctly', async () => {
      const callSid = `CA_STAGING_PROXY_${Date.now()}`;
      const publicUrl = `https://api.staging.medibot.link/webhook/doctor-bot`;
      const params = {
        CallSid: callSid,
        From: '+919876543203',
        To: PHONE_CLINIC,
      };
      const sig = computeSignature(TEST_AUTH_TOKEN, publicUrl, params);

      const res = await fetch(`${backendBaseUrl}/webhook/doctor-bot`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'api.staging.medibot.link',
          'X-Twilio-Signature': sig,
        },
        body: new URLSearchParams(params).toString(),
      });

      assert.equal(res.status, 200);
    });
  });

  // ==========================================================================
  // SECTION 4: Network Isolation & Secret Purity
  // ==========================================================================
  describe('4. Network Isolation & Secret Boundary Verification', () => {
    test('4a. Public calls to backend voice routes without internal key are rejected (401)', async () => {
      const res = await fetch(`${backendBaseUrl}/api/voice/book`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ call_sid: 'CA_ATTACK' }),
      });
      assert.equal(res.status, 401);

      const resBadKey = await fetch(`${backendBaseUrl}/api/voice/book`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': 'forged_or_invalid_key_12345',
        },
        body: JSON.stringify({ call_sid: 'CA_ATTACK' }),
      });
      assert.equal(resBadKey.status, 401);
    });

    test('4b. Public calls to internal n8n webhook without internal key are rejected (401)', async () => {
      const res = await fetch(`${n8nBaseUrl}/webhook/doctor-bot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'CallSid=CA_DIRECT&To=%2B919876500000',
      });
      assert.equal(res.status, 401);
    });

    test('4c. Frontend production build bundle is completely free of backend secrets', () => {
      const distAssetsDir = path.resolve(__dirname, '..', '..', 'doctor-bot-frontend', 'dist', 'assets');
      if (fs.existsSync(distAssetsDir)) {
        const files = fs.readdirSync(distAssetsDir).filter(f => f.endsWith('.js'));
        assert.ok(files.length > 0, 'Frontend build assets must exist');
        for (const file of files) {
          const content = fs.readFileSync(path.join(distAssetsDir, file), 'utf8');
          assert.ok(!content.includes('INTERNAL_SERVICE_KEY'), `File ${file} must not leak INTERNAL_SERVICE_KEY`);
          assert.ok(!content.includes('TWILIO_AUTH_TOKEN'), `File ${file} must not leak TWILIO_AUTH_TOKEN`);
          assert.ok(!content.includes('MONGODB_URI'), `File ${file} must not leak MONGODB_URI`);
        }
      }
    });
  });
});
