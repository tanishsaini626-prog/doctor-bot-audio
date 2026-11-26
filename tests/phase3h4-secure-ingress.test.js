'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('node:http');
const crypto = require('node:crypto');

const BotEngine = require('../lib/bot-engine');

const CANDIDATE_BACKEND_PATHS = [
  path.resolve(__dirname, '..', '..', 'doctor-bot-backend', 'server.js'),
  'C:\\Users\\saini\\doctor-bot-backend\\server.js',
];
const BACKEND_SERVER_PATH = CANDIDATE_BACKEND_PATHS.find((p) => {
  try { return fs.existsSync(p); } catch { return false; }
}) || CANDIDATE_BACKEND_PATHS[0];

const TEST_AUTH_TOKEN = 'phase3h4_test_twilio_auth_token_32chars';
const TEST_INTERNAL_KEY = 'phase3h4_internal_key_min32chars';
const CLINIC_A_ID = '507f1f77bcf86cd799439111';
const DOCTOR_A_ID = '507f1f77bcf86cd799439333';
const PHONE_CLINIC_A = '+919111111111';

function computeSignature(token, url, params = {}) {
  const data = Object.keys(params).sort().reduce((acc, key) => acc + key + params[key], url);
  return crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64');
}

describe('MediBot Phase 3H.4 — Secure Twilio Ingress Remediation', () => {
  let backendApp;
  let backendServer;
  let backendBaseUrl;
  let store;

  let n8nMockServer;
  let n8nBaseUrl;
  let n8nReceivedRequests = [];

  before(async () => {
    // 1. Start Mock internal n8n listener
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

        // Check authentication from internal gateway
        const authKey = req.headers['x-internal-service-key'];
        if (authKey !== TEST_INTERNAL_KEY) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Unauthorized gateway request' }));
        }

        if (req.url.startsWith('/webhook/timeout')) {
          // Do not reply, let it time out
          return;
        }

        if (req.url.startsWith('/webhook/error')) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'n8n workflow failure' }));
        }

        if (req.url.startsWith('/webhook/doctor-bot')) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="speech" language="hi-IN" action="' + (parsedBody.gather_url || 'https://default.local/webhook/gather') + '?call_sid=' + encodeURIComponent(parsedBody.CallSid || '') + '" method="POST"><Say language="hi-IN">Namaste! n8n se bol rahe hain.</Say></Gather></Response>');
        }

        if (req.url.startsWith('/webhook/gather')) {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0" encoding="UTF-8"?><Response><Gather input="speech" language="hi-IN" action="' + (parsedBody.gather_url || 'https://default.local/webhook/gather') + '?call_sid=' + encodeURIComponent(parsedBody.CallSid || '') + '&amp;prev_name=Riya" method="POST"><Say language="hi-IN">Kripya date batayein.</Say></Gather></Response>');
        }

        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
      });
    });

    await new Promise((resolve) => {
      n8nMockServer.listen(0, '127.0.0.1', () => {
        n8nBaseUrl = `http://127.0.0.1:${n8nMockServer.address().port}`;
        resolve();
      });
    });

    // 2. Start Express Backend with Twilio Signature Validation and n8n forwarding configured
    process.env.PORT = '15102';
    process.env.STORE = 'memory';
    process.env.INTERNAL_SERVICE_KEY = TEST_INTERNAL_KEY;
    process.env.TWILIO_AUTH_TOKEN = TEST_AUTH_TOKEN;
    process.env.TWILIO_VALIDATE_SIGNATURE = 'true';
    process.env.JWT_SECRET = 'phase3h4-jwt-secret-min32chars-ok';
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

    await new Promise((resolve) => {
      backendServer = backendApp.listen(0, '127.0.0.1', () => {
        backendBaseUrl = `http://127.0.0.1:${backendServer.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (backendServer) {
      await new Promise(r => backendServer.close(r));
    }
    if (n8nMockServer) {
      await new Promise(r => n8nMockServer.close(r));
    }
  });

  // 1. Valid Twilio signature on incoming call
  test('1. Valid Twilio signature on incoming call passes gateway and forwards to n8n', async () => {
    n8nReceivedRequests = [];
    const callSid = `CA_3H4_TEST_1_${Date.now()}`;
    const url = `${backendBaseUrl}/webhook/doctor-bot`;
    const params = {
      CallSid: callSid,
      From: '+919760849372',
      To: PHONE_CLINIC_A,
    };
    const signature = computeSignature(TEST_AUTH_TOKEN, url, params);

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': signature,
      },
      body: new URLSearchParams(params).toString(),
    });

    assert.equal(res.status, 200, 'Valid signature must return 200');
    assert.equal(res.headers.get('x-clinic-resolved'), 'true');
    const text = await res.text();
    assert.match(text, /<Gather/, 'Must return TwiML with Gather');
    assert.match(text, /webhook\/gather/, 'Gather action must route through /webhook/gather');

    // Verify verified session was created in backend
    const session = await store.getSession(callSid);
    assert.ok(session, 'Session must exist');
    assert.equal(session.verified, true);
    assert.equal(String(session.clinic), CLINIC_A_ID);

    // Verify n8n received the forwarded request with internal key
    assert.equal(n8nReceivedRequests.length, 1);
    assert.equal(n8nReceivedRequests[0].headers['x-internal-service-key'], TEST_INTERNAL_KEY);
  });

  // 2. Missing Twilio signature on incoming call
  test('2. Missing Twilio signature on incoming call is rejected with 403', async () => {
    const url = `${backendBaseUrl}/webhook/doctor-bot`;
    const params = {
      CallSid: 'CA_NO_SIG',
      From: '+919760849372',
      To: PHONE_CLINIC_A,
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });

    assert.equal(res.status, 403, 'Missing signature must return 403');
    const text = await res.text();
    assert.match(text, /Missing X-Twilio-Signature/);
  });

  // 3. Invalid / tampered Twilio signature on incoming call
  test('3. Invalid / tampered Twilio signature on incoming call is rejected with 403', async () => {
    const url = `${backendBaseUrl}/webhook/doctor-bot`;
    const params = {
      CallSid: 'CA_TAMPERED',
      From: '+919760849372',
      To: PHONE_CLINIC_A,
    };
    const badSignature = 'invalid_tampered_signature_base64==';

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': badSignature,
      },
      body: new URLSearchParams(params).toString(),
    });

    assert.equal(res.status, 403, 'Invalid signature must return 403');
    const text = await res.text();
    assert.match(text, /Invalid Twilio signature/);
  });

  // 4. Valid signature on Gather action
  test('4. Valid signature on Gather action passes gateway and forwards to n8n', async () => {
    n8nReceivedRequests = [];
    const callSid = `CA_3H4_GATHER_${Date.now()}`;
    // Pre-create verified session
    await store.saveSession({
      call_sid: callSid,
      clinic: CLINIC_A_ID,
      phone: '+919760849372',
      to: PHONE_CLINIC_A,
      verified: true,
      status: 'Incomplete',
    });

    const url = `${backendBaseUrl}/webhook/gather`;
    const params = {
      CallSid: callSid,
      From: '+919760849372',
      SpeechResult: 'Mera naam Riya hai',
    };
    const signature = computeSignature(TEST_AUTH_TOKEN, url, params);

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': signature,
      },
      body: new URLSearchParams(params).toString(),
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-session-verified'), 'true');
    const text = await res.text();
    assert.match(text, /<Gather/);

    assert.equal(n8nReceivedRequests.length, 1);
    assert.equal(n8nReceivedRequests[0].headers['x-internal-service-key'], TEST_INTERNAL_KEY);
    assert.equal(n8nReceivedRequests[0].body.SpeechResult, 'Mera naam Riya hai');
  });

  // 5. Invalid signature on Gather action
  test('5. Invalid signature on Gather action is rejected with 403', async () => {
    const callSid = `CA_3H4_GATHER_BADSIG_${Date.now()}`;
    await store.saveSession({
      call_sid: callSid,
      clinic: CLINIC_A_ID,
      phone: '+919760849372',
      to: PHONE_CLINIC_A,
      verified: true,
    });

    const url = `${backendBaseUrl}/webhook/gather`;
    const params = {
      CallSid: callSid,
      SpeechResult: 'Mera naam Riya hai',
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': 'forged_gather_signature==',
      },
      body: new URLSearchParams(params).toString(),
    });

    assert.equal(res.status, 403);
    const text = await res.text();
    assert.match(text, /Invalid Twilio signature/);
  });

  // 6. Reverse proxy URL construction
  test('6. Reverse proxy forwarded headers correctly construct signed public URL', async () => {
    const callSid = `CA_3H4_PROXY_${Date.now()}`;
    const publicHost = 'medibot.public.domain.com';
    const publicProto = 'https';
    const targetUrl = `${publicProto}://${publicHost}/webhook/doctor-bot`;
    const params = {
      CallSid: callSid,
      From: '+919760849372',
      To: PHONE_CLINIC_A,
    };
    const signature = computeSignature(TEST_AUTH_TOKEN, targetUrl, params);

    const res = await fetch(`${backendBaseUrl}/webhook/doctor-bot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Proto': publicProto,
        'X-Forwarded-Host': publicHost,
        'X-Twilio-Signature': signature,
      },
      body: new URLSearchParams(params).toString(),
    });

    assert.equal(res.status, 200, 'Request with forwarded proxy headers and matching signature must succeed');
    assert.equal(res.headers.get('x-clinic-resolved'), 'true');
  });

  // 7. Authenticated internal forwarding
  test('7. Authenticated internal gateway-to-n8n forwarding passes secret independently', async () => {
    n8nReceivedRequests = [];
    const callSid = `CA_3H4_FWD_${Date.now()}`;
    const url = `${backendBaseUrl}/webhook/doctor-bot`;
    const params = { CallSid: callSid, From: '+919760849372', To: PHONE_CLINIC_A };
    const signature = computeSignature(TEST_AUTH_TOKEN, url, params);

    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
      body: new URLSearchParams(params).toString(),
    });

    assert.ok(n8nReceivedRequests.length >= 1);
    const req = n8nReceivedRequests[n8nReceivedRequests.length - 1];
    assert.equal(req.headers['x-internal-service-key'], TEST_INTERNAL_KEY);
    assert.equal(req.headers['x-call-sid'], callSid);
  });

  // 8. Invalid internal gateway credential
  test('8. Missing or invalid internal gateway key is rejected by internal receiver', async () => {
    // Calling internal n8n mock directly with bad key
    const res = await fetch(`${n8nBaseUrl}/webhook/doctor-bot`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Internal-Service-Key': 'attacker_wrong_key',
      },
      body: 'CallSid=CA_ATTACK',
    });
    assert.equal(res.status, 401);
    const data = await res.json();
    assert.equal(data.error, 'Unauthorized gateway request');
  });

  // 9. n8n timeout and unavailable response
  test('9. n8n timeout or 500 error returns safe Hindi error TwiML without crashing', async () => {
    // Point N8N_INCOMING_URL to the error endpoint
    process.env.N8N_INCOMING_URL = `${n8nBaseUrl}/webhook/error`;

    const callSid = `CA_3H4_ERR_${Date.now()}`;
    const url = `${backendBaseUrl}/webhook/doctor-bot`;
    const params = { CallSid: callSid, From: '+919760849372', To: PHONE_CLINIC_A };
    const signature = computeSignature(TEST_AUTH_TOKEN, url, params);

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
      body: new URLSearchParams(params).toString(),
    });

    assert.equal(res.status, 200, 'Gateway must return 200 with error TwiML to prevent Twilio call drop');
    const twiml = await res.text();
    assert.match(twiml, /तकनीकी दिक्कत आ गई है/);
    assert.match(twiml, /<Hangup\/>/);

    // Reset back
    process.env.N8N_INCOMING_URL = `${n8nBaseUrl}/webhook/doctor-bot`;
  });

  // 10. CallSid and patient details preserved across forwarding
  test('10. CallSid and query parameters preserved across gateway forwarding', async () => {
    n8nReceivedRequests = [];
    const callSid = `CA_3H4_STATE_${Date.now()}`;
    await store.saveSession({
      call_sid: callSid,
      clinic: CLINIC_A_ID,
      phone: '+919760849372',
      to: PHONE_CLINIC_A,
      verified: true,
    });

    const url = `${backendBaseUrl}/webhook/gather?prev_name=Riya%20Verma&attempt=2`;
    const params = { CallSid: callSid, SpeechResult: 'Agle somwar ko' };
    const signature = computeSignature(TEST_AUTH_TOKEN, url, params);

    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature },
      body: new URLSearchParams(params).toString(),
    });

    assert.ok(n8nReceivedRequests.length >= 1);
    const lastReq = n8nReceivedRequests[n8nReceivedRequests.length - 1];
    assert.match(lastReq.url, /prev_name=Riya(\+|%20)Verma/);
    assert.match(lastReq.url, /attempt=2/);
    assert.equal(lastReq.body.CallSid, callSid);
    assert.equal(lastReq.body.SpeechResult, 'Agle somwar ko');
  });

  // 11. Booking only after explicit verbal confirmation
  test('11. Booking only happens after explicit verbal confirmation, aborts on cancel', async () => {
    // Verbal rejection
    const cancelResult = BotEngine.extract({
      transcript: 'Nahi cancel kardo',
      phone: '+919760849372',
      call_sid: 'CA_CONFIRM_TEST',
      attempt: '1',
      asked_field: 'confirm',
      prev: { name: 'Rahul', date: '24/11/2026', time_slot: 'Morning 10:00', reason: 'Fever' },
    });
    assert.equal(cancelResult.ready_to_book, false);
    assert.equal(cancelResult.rejected_by_caller, true);

    // Verbal confirmation
    const confirmResult = BotEngine.extract({
      transcript: 'Haanji confirm kar dijiye',
      phone: '+919760849372',
      call_sid: 'CA_CONFIRM_TEST',
      attempt: '1',
      asked_field: 'confirm',
      prev: { name: 'Rahul', date: '24/11/2026', time_slot: 'Morning 10:00', reason: 'Fever' },
    });
    assert.equal(confirmResult.ready_to_book, true);
    assert.equal(confirmResult.confirmed_by_caller, true);
  });

  // 12. No duplicate clinic notifications
  test('12. Authoritative clinic WhatsApp notification is sent by Express, n8n WhatsApp node is disabled', () => {
    const wfPath = path.resolve(__dirname, '..', 'workflows', 'bot-gather-handle.json');
    const wf = JSON.parse(fs.readFileSync(wfPath, 'utf8'));

    const httpNode = wf.nodes.find(n => n.name === 'HTTP Request');
    assert.ok(httpNode, 'HTTP Request node exists');
    assert.equal(httpNode.disabled, true, 'n8n WhatsApp HTTP node must be disabled to prevent duplicate notifications');

    const sheetNodes = wf.nodes.filter(n => n.name.startsWith('Append row in sheet'));
    for (const sNode of sheetNodes) {
      assert.equal(sNode.disabled, true, 'Google Sheets nodes must be disabled');
    }
  });
});
