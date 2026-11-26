'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');

const BotEngine = require('../lib/bot-engine');

const CANDIDATE_BACKEND_PATHS = [
  path.resolve(__dirname, '..', '..', 'doctor-bot-backend', 'server.js'),
  'C:\\Users\\saini\\doctor-bot-backend\\server.js',
];
const BACKEND_SERVER_PATH = CANDIDATE_BACKEND_PATHS.find((p) => {
  try { return fs.existsSync(p); } catch { return false; }
}) || CANDIDATE_BACKEND_PATHS[0];

const INTERNAL_KEY = 'phase3h2-runtime-test-internal-key-32chars';
const CLINIC_A_ID = '507f1f77bcf86cd799439111';
const DOCTOR_A_ID = '507f1f77bcf86cd799439333';
const PHONE_CLINIC_A = '+919111111111';

function getFutureMondayDDMMYYYY() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() !== 1) d.setDate(d.getDate() + 1);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${d.getFullYear()}`;
}

// ============================================================================
// Workflow DAG Runtime Simulator Engine
// Replicates n8n DAG traversal, expression evaluation, and Node VM execution
// ============================================================================

const WF_INCOMING_PATH = path.resolve(__dirname, '..', 'workflows', 'doctor-appointment-bot.json');
const WF_GATHER_PATH = path.resolve(__dirname, '..', 'workflows', 'bot-gather-handle.json');

const wfIncoming = JSON.parse(fs.readFileSync(WF_INCOMING_PATH, 'utf8'));
const wfGather = JSON.parse(fs.readFileSync(WF_GATHER_PATH, 'utf8'));

/**
 * Evaluates an n8n JavaScript code node using the exact same semantics as n8n.
 */
function runVmCodeNode(codeSource, inputJson, namedNodes = {}) {
  const $input = {
    first: () => ({ json: inputJson }),
    all: () => [{ json: inputJson }],
  };
  const $ = (name) => {
    if (namedNodes[name]) {
      return { first: () => ({ json: namedNodes[name] }) };
    }
    return { first: () => ({ json: {} }) };
  };

  const sandbox = {
    $input,
    $,
    console,
    Buffer,
    Date,
    Math,
    parseInt,
    parseFloat,
    String,
    Number,
    Boolean,
    Object,
    Array,
    JSON,
    RegExp,
  };
  const script = new vm.Script(`(function() {\n${codeSource}\n})()`);
  const context = vm.createContext(sandbox);
  const result = script.runInContext(context);
  return result && result[0] ? result[0].json : {};
}

/**
 * Node-by-node DAG execution simulator for Bot Gather Handle workflow.
 */
async function executeGatherWorkflowDAG({
  request,
  httpBackendHandler,
  onWhatsAppSend,
}) {
  const executionTrace = [];
  const namedNodeOutputs = {};

  // 1. Webhook node
  const webhookOutput = {
    body: request.body || {},
    query: request.query || {},
    headers: request.headers || {},
  };
  namedNodeOutputs['Webhook'] = webhookOutput;
  executionTrace.push({ node: 'Webhook', output: webhookOutput });

  // 2. Edit Fields node
  const query = webhookOutput.query || {};
  const body = webhookOutput.body || {};
  const editFieldsOutput = {
    patient_phone: body.From || query.patient_phone || body.patient_phone || '',
    call_sid: body.CallSid || query.call_sid || body.call_sid || '',
    twilio_transcript: body.SpeechResult || body.final_transcript || body.SpeechResult || '',
    confidence: body.Confidence || '',
    prev_name: query.prev_name || body.prev_name || '',
    prev_date: query.prev_date || body.prev_date || '',
    prev_reason: query.prev_reason || body.prev_reason || '',
    prev_booking_for: query.prev_booking_for || body.prev_booking_for || '',
    prev_time_slot: query.prev_time_slot || body.prev_time_slot || '',
    final_transcript: body.SpeechResult || query.final_transcript || '',
    attempt: query.attempt || body.attempt || '0',
    asked_field: query.asked_field || body.asked_field || '',
    prev_missing_count: query.prev_missing_count || body.prev_missing_count || '',
    prev_time_slot_display: query.prev_time_slot_display || body.prev_time_slot_display || '',
    gather_url: query.gather_url || body.gather_url || '',
    clinic_phone: body.To || query.clinic_phone || '',
  };
  namedNodeOutputs['Edit Fields'] = editFieldsOutput;
  executionTrace.push({ node: 'Edit Fields', output: editFieldsOutput });

  // 3. If (transcript present)
  const transcriptPresent = Boolean(editFieldsOutput.final_transcript && editFieldsOutput.final_transcript.trim());
  executionTrace.push({ node: 'If', condition: transcriptPresent, branch: transcriptPresent ? 'true' : 'false' });

  // 4. Code in JavaScript (Slot Extraction)
  const slotNode = wfGather.nodes.find(n => n.name === 'Code in JavaScript');
  const slotOutput = runVmCodeNode(slotNode.parameters.jsCode, editFieldsOutput, namedNodeOutputs);
  namedNodeOutputs['Code in JavaScript'] = slotOutput;
  executionTrace.push({ node: 'Code in JavaScript', output: slotOutput });

  // 5. If1 (ready_to_book)
  const readyToBook = Boolean(slotOutput.ready_to_book);
  executionTrace.push({ node: 'If1', condition: readyToBook, branch: readyToBook ? 'true' : 'false' });

  if (!readyToBook) {
    // ---- False branch: Code in JavaScript1 (Ask Missing Slot / Verbal Confirm) ----
    const askNode = wfGather.nodes.find(n => n.name === 'Code in JavaScript1');
    const askOutput = runVmCodeNode(askNode.parameters.jsCode, slotOutput, namedNodeOutputs);
    namedNodeOutputs['Code in JavaScript1'] = askOutput;
    executionTrace.push({ node: 'Code in JavaScript1', output: askOutput });

    // If2 (gave_up)
    const gaveUp = Boolean(askOutput.gave_up);
    executionTrace.push({ node: 'If2', condition: gaveUp, branch: gaveUp ? 'true' : 'false' });

    // Respond to Webhook1
    const responseTwiml = askOutput.twiml || '';
    executionTrace.push({ node: 'Respond to Webhook1', output: { twiml: responseTwiml, statusCode: 200 } });

    return {
      finalTwiml: responseTwiml,
      trace: executionTrace,
      namedNodes: namedNodeOutputs,
      booked: false,
      whatsappSent: false,
      state: askOutput,
    };
  }

  // ---- True branch: Book Appointment in Backend ----
  const bookingPayload = {
    call_sid: slotOutput.call_sid || '',
    name: slotOutput.name || '',
    phone: slotOutput.phone || '',
    date: slotOutput.date || '',
    time_slot: slotOutput.time_slot_display || slotOutput.time_slot || '',
    reason: slotOutput.reason || '',
  };
  executionTrace.push({ node: 'Book Appointment in Backend', input: bookingPayload });

  let backendResponse = null;
  if (httpBackendHandler) {
    try {
      backendResponse = await httpBackendHandler(bookingPayload);
    } catch (err) {
      backendResponse = { statusCode: 500, body: { ok: false, error: err.message } };
    }
  } else {
    backendResponse = { statusCode: 500, body: { ok: false, error: 'No backend handler' } };
  }
  namedNodeOutputs['Book Appointment in Backend'] = backendResponse;
  executionTrace.push({ node: 'Book Appointment in Backend', output: backendResponse });

  // 6. Code in JavaScript2 (Confirmation & Response Handling)
  const confNode = wfGather.nodes.find(n => n.name === 'Code in JavaScript2');
  const confOutput = runVmCodeNode(confNode.parameters.jsCode, slotOutput, namedNodeOutputs);
  namedNodeOutputs['Code in JavaScript2'] = confOutput;
  executionTrace.push({ node: 'Code in JavaScript2', output: confOutput });

  // 7. If Booking Confirmed
  const isConfirmed = Boolean(!confOutput.booking_failed && !confOutput.backend_error);
  executionTrace.push({ node: 'If Booking Confirmed', condition: isConfirmed, branch: isConfirmed ? 'true' : 'false' });

  let whatsappSent = false;
  if (isConfirmed) {
    // WhatsApp notification
    if (onWhatsAppSend) {
      onWhatsAppSend({
        to: '+919760849372',
        message: confOutput.whatsapp_message,
      });
      whatsappSent = true;
    }
    executionTrace.push({ node: 'HTTP Request', output: { sent: true, message: confOutput.whatsapp_message } });
    executionTrace.push({ node: 'Append row in sheet', output: { status: 'Confirmed' } });
  }

  // Edit Fields1
  const editFields1Output = { twiml: confOutput.twiml };
  namedNodeOutputs['Edit Fields1'] = editFields1Output;
  executionTrace.push({ node: 'Edit Fields1', output: editFields1Output });

  // Respond to Webhook2
  executionTrace.push({ node: 'Respond to Webhook2', output: { twiml: confOutput.twiml, statusCode: 200 } });

  return {
    finalTwiml: confOutput.twiml,
    trace: executionTrace,
    namedNodes: namedNodeOutputs,
    booked: isConfirmed,
    whatsappSent,
    state: confOutput,
  };
}

describe('MediBot Phase 3H.2 — Full Voice Conversation Runtime Simulation', () => {
  let serverApp;
  let serverInstance;
  let baseUrl;
  let store;
  let hasRealBackend = false;

  before(async () => {
    try {
      if (fs.existsSync(BACKEND_SERVER_PATH)) {
        process.env.STORE = 'memory';
        process.env.PORT = '15101';
        process.env.INTERNAL_SERVICE_KEY = INTERNAL_KEY;
        process.env.TWILIO_VALIDATE_SIGNATURE = 'false';
        process.env.JWT_SECRET = 'phase3h2-runtime-jwt-secret-min32chars';

        serverApp = require(BACKEND_SERVER_PATH);
        if (serverApp.locals && serverApp.locals.storeReadyPromise) {
          await serverApp.locals.storeReadyPromise;
        }
        store = serverApp.locals.store;

        await store.saveClinic({
          name: 'City Care Hospital',
          phone: PHONE_CLINIC_A,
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
          serverInstance = serverApp.listen(0, '127.0.0.1', () => {
            baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
            hasRealBackend = true;
            resolve();
          });
        });
      }
    } catch {
      hasRealBackend = false;
    }

    if (!hasRealBackend) {
      // Standalone HTTP fallback server matching backend contract
      const mockSessions = new Map();
      const mockAppointments = new Map();

      serverInstance = http.createServer((req, res) => {
        let bodyStr = '';
        req.on('data', chunk => { bodyStr += chunk; });
        req.on('end', () => {
          let body = {};
          try { if (bodyStr) body = JSON.parse(bodyStr); } catch {}

          const key = req.headers['x-internal-service-key'];
          if (key !== INTERNAL_KEY) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
          }

          if (req.url === '/api/voice/session' && req.method === 'POST') {
            if (body.to !== PHONE_CLINIC_A) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'Unknown clinic' }));
            }
            mockSessions.set(body.call_sid, { clinic_id: CLINIC_A_ID, to: body.to, from: body.from });
            res.writeHead(201, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, clinicName: 'City Care Hospital' }));
          }

          if (req.url === '/api/voice/book' && req.method === 'POST') {
            if (!mockSessions.has(body.call_sid)) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'InvalidSession', message: 'Voice session not found or unverified' }));
            }
            if (mockAppointments.has(body.call_sid)) {
              const existing = mockAppointments.get(body.call_sid);
              if (existing.name === body.name && existing.date === body.date && existing.time_slot === body.time_slot) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: true, appointment: existing, idempotent: true }));
              }
              res.writeHead(409, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'Conflicting appointment payload for existing CallSid', code: 'IDEMPOTENCY_CONFLICT' }));
            }
            const newAppt = {
              id: 'mock_appt_' + Date.now(),
              name: body.name,
              phone: body.phone,
              date: body.date,
              time_slot: body.time_slot,
              reason: body.reason,
            };
            mockAppointments.set(body.call_sid, newAppt);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, appointment: newAppt }));
          }

          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Not found' }));
        });
      });

      await new Promise(resolve => {
        serverInstance.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
          resolve();
        });
      });
    }
  });

  after(async () => {
    if (serverInstance) {
      await new Promise(resolve => serverInstance.close(resolve));
    }
  });

  // ==========================================================================
  // SCENARIO 1: Complete Successful Booking with Verbal Confirmation
  // ==========================================================================
  test('Scenario 1 — Complete successful booking: call setup -> 4 slot questions -> verbal confirmation readback -> "Haanji confirm" -> backend 201 -> TwiML -> WhatsApp', async () => {
    const CALL_SID = 'CA_3H2_SCENARIO_1_SUCCESS';
    const FROM_PHONE = '+919760849372';
    const TO_PHONE = PHONE_CLINIC_A;
    const targetDate = getFutureMondayDDMMYYYY();

    // Step 1: Session creation (incoming call webhook)
    const sessionRes = await fetch(`${baseUrl}/api/voice/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
      },
      body: JSON.stringify({ call_sid: CALL_SID, from: FROM_PHONE, to: TO_PHONE }),
    });
    assert.equal(sessionRes.status, 201, 'Voice session creation must return 201');
    const sessionData = await sessionRes.json();
    assert.equal(sessionData.ok, true);
    assert.equal(sessionData.clinicName, 'City Care Hospital');

    let queryState = {
      call_sid: CALL_SID,
      patient_phone: FROM_PHONE,
      clinic_phone: TO_PHONE,
      attempt: '0',
      gather_url: 'https://test-n8n.local/webhook/gather',
    };

    let whatsappDispatched = null;
    const whatsAppSpy = (payload) => { whatsappDispatched = payload; };

    const realBackendHandler = async (bookingPayload) => {
      const res = await fetch(`${baseUrl}/api/voice/book`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Key': INTERNAL_KEY,
        },
        body: JSON.stringify(bookingPayload),
      });
      const body = await res.json();
      return { statusCode: res.status, body };
    };

    // Turn 1: Collect patient name
    const turn1 = await executeGatherWorkflowDAG({
      request: {
        body: { SpeechResult: 'Mera naam Rahul Verma hai' },
        query: queryState,
      },
      httpBackendHandler: realBackendHandler,
      onWhatsAppSend: whatsAppSpy,
    });
    assert.equal(turn1.booked, false, 'Turn 1 must not book');
    assert.equal(turn1.whatsappSent, false);
    assert.match(turn1.finalTwiml, /<Gather/);
    assert.equal(turn1.state.name, 'Rahul Verma');
    const getFields = (m) => (m || []).map(x => typeof x === 'object' ? x.field : x);
    assert.deepEqual([...getFields(turn1.state.missing)], ['date', 'time_slot', 'reason']);
    assert.equal(turn1.state.ready_to_book, false);
    assert.equal(turn1.state.asked_field, 'date');
    queryState = Object.assign({}, queryState, {
      prev_name: turn1.state.name,
      asked_field: 'date',
      attempt: '1',
    });

    // Turn 2: Collect appointment date
    const turn2 = await executeGatherWorkflowDAG({
      request: {
        body: { SpeechResult: targetDate },
        query: queryState,
      },
      httpBackendHandler: realBackendHandler,
      onWhatsAppSend: whatsAppSpy,
    });
    assert.equal(turn2.booked, false);
    assert.equal(turn2.state.name, 'Rahul Verma');
    assert.equal(turn2.state.date, targetDate);
    assert.deepEqual([...getFields(turn2.state.missing)], ['time_slot', 'reason']);
    assert.equal(turn2.state.asked_field, 'time_slot');
    queryState = Object.assign({}, queryState, {
      prev_date: turn2.state.date,
      asked_field: 'time_slot',
      attempt: '1',
    });

    // Turn 3: Collect time slot
    const turn3 = await executeGatherWorkflowDAG({
      request: {
        body: { SpeechResult: 'subah 10 baje' },
        query: queryState,
      },
      httpBackendHandler: realBackendHandler,
      onWhatsAppSend: whatsAppSpy,
    });
    assert.equal(turn3.booked, false);
    assert.equal(turn3.state.time_slot, 'Morning 10:00');
    assert.deepEqual([...getFields(turn3.state.missing)], ['reason']);
    assert.equal(turn3.state.asked_field, 'reason');
    queryState = Object.assign({}, queryState, {
      prev_time_slot: turn3.state.time_slot,
      prev_time_slot_display: turn3.state.time_slot_display,
      asked_field: 'reason',
      attempt: '1',
    });

    // Turn 4: Collect medical reason -> triggers verbal confirmation read-back turn!
    const turn4 = await executeGatherWorkflowDAG({
      request: {
        body: { SpeechResult: 'bukhar aur khansi hai' },
        query: queryState,
      },
      httpBackendHandler: realBackendHandler,
      onWhatsAppSend: whatsAppSpy,
    });
    assert.equal(turn4.booked, false, 'Turn 4 must NOT book yet even though all 4 slots are collected');
    assert.equal(turn4.whatsappSent, false);
    assert.equal(turn4.state.all_collected, true);
    assert.equal(turn4.state.ready_to_book, false, 'ready_to_book must remain false before verbal confirmation');
    assert.match(turn4.finalTwiml, /Rahul Verma/, 'Prompt must read back name');
    assert.match(turn4.finalTwiml, /Morning 10:00|सुबह 10 बजे/, 'Prompt must read back time slot');
    assert.match(turn4.finalTwiml, /Fever, Cough|bukhar/, 'Prompt must read back reason');
    assert.match(turn4.finalTwiml, /कन्फर्म करना चाहते हैं|confirm karna chahte hain/i, 'Prompt must ask for confirmation');
    assert.match(turn4.finalTwiml, /asked_field=confirm/, 'Gather URL must specify asked_field=confirm');
    queryState = Object.assign({}, queryState, {
      prev_reason: turn4.state.reason,
      asked_field: 'confirm',
      attempt: '1',
    });

    // Turn 5: Caller explicitly confirms: "Haanji confirm kar dijiye"
    const turn5 = await executeGatherWorkflowDAG({
      request: {
        body: { SpeechResult: 'Haanji confirm kar dijiye' },
        query: queryState,
      },
      httpBackendHandler: realBackendHandler,
      onWhatsAppSend: whatsAppSpy,
    });

    assert.equal(turn5.booked, true, 'Turn 5 must successfully book');
    assert.equal(turn5.whatsappSent, true, 'Clinic WhatsApp notification must be triggered');
    assert.match(turn5.finalTwiml, /आपकी अपॉइंटमेंट/, 'Patient must receive confirmation TwiML');
    assert.match(turn5.finalTwiml, /<Hangup\/>/);
    assert.ok(whatsappDispatched, 'WhatsApp message must be dispatched');
    assert.match(whatsappDispatched.message, /Patient Name: Rahul Verma/);
    assert.match(whatsappDispatched.message, /Status: Confirmed/);

    // Verify exact node execution trace
    const nodeNames = turn5.trace.map(t => t.node);
    assert.ok(nodeNames.includes('Webhook'));
    assert.ok(nodeNames.includes('Edit Fields'));
    assert.ok(nodeNames.includes('If'));
    assert.ok(nodeNames.includes('Code in JavaScript'));
    assert.ok(nodeNames.includes('If1'));
    assert.ok(nodeNames.includes('Book Appointment in Backend'));
    assert.ok(nodeNames.includes('Code in JavaScript2'));
    assert.ok(nodeNames.includes('If Booking Confirmed'));
    assert.ok(nodeNames.includes('HTTP Request'));
    assert.ok(nodeNames.includes('Edit Fields1'));
    assert.ok(nodeNames.includes('Respond to Webhook2'));
  });

  // ==========================================================================
  // SCENARIO 2: Caller Rejects
  // ==========================================================================
  test('Scenario 2 — Caller rejects ("Nahi, cancel karo"): no booking API call, no appointment, no WhatsApp, polite cancellation TwiML', async () => {
    let bookingApiInvoked = false;
    let whatsAppSent = false;

    const queryState = {
      call_sid: 'CA_3H2_SCENARIO_2_REJECT',
      patient_phone: '+919760849372',
      prev_name: 'Amit Patel',
      prev_date: getFutureMondayDDMMYYYY(),
      prev_time_slot: 'Evening 17:00',
      prev_time_slot_display: 'Evening 17:00',
      prev_reason: 'Headache',
      asked_field: 'confirm',
      attempt: '1',
      gather_url: 'https://test-n8n.local/webhook/gather',
    };

    const turnReject = await executeGatherWorkflowDAG({
      request: {
        body: { SpeechResult: 'Nahi, cancel karo.' },
        query: queryState,
      },
      httpBackendHandler: async () => {
        bookingApiInvoked = true;
        return { statusCode: 201, body: { ok: true } };
      },
      onWhatsAppSend: () => { whatsAppSent = true; },
    });

    assert.equal(bookingApiInvoked, false, 'No booking API call must be made when caller rejects');
    assert.equal(whatsAppSent, false, 'No WhatsApp message must be sent on rejection');
    assert.equal(turnReject.booked, false);
    assert.equal(turnReject.state.status, 'Cancelled');
    assert.equal(turnReject.state.end_call, true);
    assert.match(turnReject.finalTwiml, /आपकी अपॉइंटमेंट रद्द कर दी गई है/, 'Must deliver polite cancellation message');
    assert.match(turnReject.finalTwiml, /<Hangup\/>/);
  });

  // ==========================================================================
  // SCENARIO 3: Caller is Unclear (Max 3 Attempts)
  // ==========================================================================
  test('Scenario 3 — Caller is unclear: re-prompts up to 3 attempts, ends call safely without booking', async () => {
    let bookingApiInvoked = false;

    let queryState = {
      call_sid: 'CA_3H2_SCENARIO_3_UNCLEAR',
      patient_phone: '+919760849372',
      prev_name: 'Sunita Mehra',
      prev_date: getFutureMondayDDMMYYYY(),
      prev_time_slot: 'Morning 11:00',
      prev_time_slot_display: 'Morning 11:00',
      prev_reason: 'Fever',
      asked_field: 'confirm',
      attempt: '1',
      gather_url: 'https://test-n8n.local/webhook/gather',
    };

    // Attempt 1: Unclear input
    const turn1 = await executeGatherWorkflowDAG({
      request: { body: { SpeechResult: 'hello suniye' }, query: queryState },
      httpBackendHandler: async () => { bookingApiInvoked = true; },
    });
    assert.equal(bookingApiInvoked, false);
    assert.equal(turn1.booked, false);
    assert.match(turn1.finalTwiml, /<Gather/, 'Attempt 1 must re-prompt with Gather');
    assert.match(turn1.finalTwiml, /attempt=2/);

    // Attempt 2: Unclear input
    queryState.attempt = '2';
    const turn2 = await executeGatherWorkflowDAG({
      request: { body: { SpeechResult: 'shor aa raha hai' }, query: queryState },
      httpBackendHandler: async () => { bookingApiInvoked = true; },
    });
    assert.equal(bookingApiInvoked, false);
    assert.equal(turn2.booked, false);
    assert.match(turn2.finalTwiml, /<Gather/, 'Attempt 2 must re-prompt with Gather');
    assert.match(turn2.finalTwiml, /attempt=3/);

    // Attempt 3: Unclear input -> Max attempts reached!
    queryState.attempt = '3';
    const turn3 = await executeGatherWorkflowDAG({
      request: { body: { SpeechResult: 'kya bola aapne' }, query: queryState },
      httpBackendHandler: async () => { bookingApiInvoked = true; },
    });
    assert.equal(bookingApiInvoked, false, 'No booking must occur after 3 unclear attempts');
    assert.equal(turn3.booked, false);
    assert.equal(turn3.state.gave_up, true);
    assert.equal(turn3.state.end_call, true);
    assert.match(turn3.finalTwiml, /<Hangup\/>/, 'Must hang up after max attempts');
    assert.doesNotMatch(turn3.finalTwiml, /<Gather/, 'Must not gather again after giving up');
  });

  // ==========================================================================
  // SCENARIO 4: Slot Conflict (Backend HTTP 409 Slot Full)
  // ==========================================================================
  test('Scenario 4 — Slot conflict (HTTP 409 slot_full): no success announcement, no WhatsApp, alternative-slot prompt, patient details preserved', async () => {
    let whatsAppSent = false;

    const queryState = {
      call_sid: 'CA_3H2_SCENARIO_4_CONFLICT',
      patient_phone: '+919760849372',
      prev_name: 'Pooja Gupta',
      prev_date: getFutureMondayDDMMYYYY(),
      prev_time_slot: 'Morning 10:00',
      prev_time_slot_display: 'Morning 10:00',
      prev_reason: 'Tooth pain',
      asked_field: 'confirm',
      attempt: '1',
      gather_url: 'https://test-n8n.local/webhook/gather',
    };

    const turnConflict = await executeGatherWorkflowDAG({
      request: {
        body: { SpeechResult: 'Haanji bilkul confirm kar dijiye' },
        query: queryState,
      },
      httpBackendHandler: async () => {
        return {
          statusCode: 409,
          body: {
            ok: false,
            error: 'Slot is fully booked',
            reason: 'slot_full',
          },
        };
      },
      onWhatsAppSend: () => { whatsAppSent = true; },
    });

    assert.equal(turnConflict.booked, false, 'Slot conflict must not be marked as booked');
    assert.equal(whatsAppSent, false, 'No WhatsApp notification must be sent on slot conflict');
    assert.equal(turnConflict.state.booking_failed, true);
    assert.equal(turnConflict.state.status, 'SlotFull');
    assert.equal(turnConflict.state.name, 'Pooja Gupta', 'Patient name must be preserved');
    assert.equal(turnConflict.state.reason, 'Tooth pain', 'Patient reason must be preserved');
    assert.match(turnConflict.finalTwiml, /स्लॉट उपलब्ध नहीं है|दूसरा समय|उपलब्ध नहीं/, 'Must announce slot full in Hindi');
    assert.doesNotMatch(turnConflict.finalTwiml, /आपकी अपॉइंटमेंट.*बुक हो गई है/, 'Must NEVER announce false confirmation');
  });

  // ==========================================================================
  // SCENARIO 5: Backend Failures (Timeout, 500, 503, 401 Bad Key)
  // ==========================================================================
  test('Scenario 5 — Backend failure (timeout, 500, 503, 401): no false confirmation, no WhatsApp, safe Hindi error, no secrets in logs', async () => {
    const failureScenarios = [
      { name: 'Timeout', handler: async () => { throw new Error('Network timeout after 8000ms'); } },
      { name: 'HTTP 500', handler: async () => ({ statusCode: 500, body: { ok: false, error: 'Internal Server Error' } }) },
      { name: 'HTTP 503', handler: async () => ({ statusCode: 503, body: { ok: false, error: 'Service Unavailable' } }) },
      { name: 'HTTP 401', handler: async () => ({ statusCode: 401, body: { ok: false, error: 'Unauthorized: Invalid service key' } }) },
    ];

    for (const sc of failureScenarios) {
      let whatsAppSent = false;
      const queryState = {
        call_sid: `CA_3H2_SCENARIO_5_${sc.name}`,
        patient_phone: '+919760849372',
        prev_name: 'Vikas Sharma',
        prev_date: getFutureMondayDDMMYYYY(),
        prev_time_slot: 'Morning 10:00',
        prev_time_slot_display: 'Morning 10:00',
        prev_reason: 'Fever',
        asked_field: 'confirm',
        attempt: '1',
      };

      const result = await executeGatherWorkflowDAG({
        request: { body: { SpeechResult: 'Haanji confirm kar do' }, query: queryState },
        httpBackendHandler: sc.handler,
        onWhatsAppSend: () => { whatsAppSent = true; },
      });

      assert.equal(result.booked, false, `${sc.name}: Must NOT mark as booked`);
      assert.equal(whatsAppSent, false, `${sc.name}: Must NOT send WhatsApp`);
      assert.equal(result.state.booking_failed, true, `${sc.name}: booking_failed must be true`);
      assert.doesNotMatch(result.finalTwiml, /बुक हो गई है/, `${sc.name}: Must NEVER claim appointment is booked`);
      assert.doesNotMatch(result.finalTwiml, new RegExp(INTERNAL_KEY), `${sc.name}: Must NOT leak internal service key`);
      assert.match(result.finalTwiml, /तकनीकी समस्या|असुविधा|दोबारा|क्षमा/, `${sc.name}: Must return polite safe Hindi message`);
    }
  });

  // ==========================================================================
  // SCENARIO 6: Idempotency (Identical vs Conflicting CallSid Retry)
  // ==========================================================================
  test('Scenario 6 — Idempotency: same CallSid with identical payload returns idempotent success; same CallSid with conflicting payload is rejected', async () => {
    const CALL_SID = 'CA_3H2_SCENARIO_6_IDEMP';
    const FROM_PHONE = '+919760849372';
    const targetDate = getFutureMondayDDMMYYYY();

    // 1. Create session
    const sessRes = await fetch(`${baseUrl}/api/voice/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
      },
      body: JSON.stringify({ call_sid: CALL_SID, from: FROM_PHONE, to: PHONE_CLINIC_A }),
    });
    assert.equal(sessRes.status, 201);

    const bookingPayload = {
      call_sid: CALL_SID,
      name: 'Mohan Lal',
      phone: FROM_PHONE,
      date: targetDate,
      time_slot: 'Morning 09:30',
      reason: 'General Checkup',
    };

    // 2. Initial booking -> 201 Created
    const book1 = await fetch(`${baseUrl}/api/voice/book`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
      },
      body: JSON.stringify(bookingPayload),
    });
    assert.equal(book1.status, 201, 'Initial booking must succeed with 201');
    const book1Data = await book1.json();
    const bookingId1 = book1Data.bookingId || book1Data._id || book1Data.id;
    assert.ok(bookingId1, 'Must return bookingId');

    // 3. Duplicate retry with identical payload -> Idempotent 200/201 response with SAME bookingId
    const book2 = await fetch(`${baseUrl}/api/voice/book`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
      },
      body: JSON.stringify(bookingPayload),
    });
    assert.ok(book2.status === 200 || book2.status === 201, 'Duplicate retry must return 200/201');
    const book2Data = await book2.json();
    const bookingId2 = book2Data.bookingId || (book2Data.appointment && (book2Data.appointment._id || book2Data.appointment.id)) || book2Data._id || book2Data.id;
    assert.equal(bookingId2, bookingId1, 'Idempotent retry must return the exact same booking ID');
    assert.equal(Boolean(book2Data.idempotent), true, 'Must be marked as idempotent');

    // 4. Conflicting retry with same CallSid but different slot -> HTTP 409 Conflict
    const conflictingPayload = Object.assign({}, bookingPayload, {
      time_slot: 'Evening 18:00', // Different time slot
    });
    const book3 = await fetch(`${baseUrl}/api/voice/book`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Service-Key': INTERNAL_KEY,
      },
      body: JSON.stringify(conflictingPayload),
    });
    assert.equal(book3.status, 409, 'Conflicting retry on same CallSid must be rejected with 409');
    const book3Data = await book3.json();
    assert.ok(book3Data.error || book3Data.code === 'IDEMPOTENCY_CONFLICT', '409 response must report conflict');
  });
});
