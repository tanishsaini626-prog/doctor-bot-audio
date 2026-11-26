'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BotEngine = require('../lib/bot-engine');

const ROOT = path.join(__dirname, '..');

function runCodeNode(codePath, inputJson, nodeRefs) {
  const src = fs.readFileSync(path.join(ROOT, codePath), 'utf8');
  const ctx = {
    $input: { first: () => ({ json: inputJson }) },
    $: (name) => ({
      first: () => {
        if (nodeRefs && Object.prototype.hasOwnProperty.call(nodeRefs, name)) {
          return { json: nodeRefs[name] };
        }
        throw new Error(`Node not found: ${name}`);
      },
    }),
    console,
    Date,
    encodeURIComponent,
    decodeURIComponent,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    RegExp,
    Error,
  };
  const wrapped = `(function() { ${src} })()`;
  return vm.runInNewContext(wrapped, ctx);
}

// -----------------------------------------------------------------------------
// 1. Workflow JSON Contract Alignment
// -----------------------------------------------------------------------------
test('Phase 3D Mocked: Incoming call workflow creates voice session before greeting and preserves call_sid', () => {
  const wf = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows/doctor-appointment-bot.json'), 'utf8'));
  const sessionNode = wf.nodes.find((n) => n.name === 'Create Voice Session');
  assert.ok(sessionNode, 'Create Voice Session HTTP node must exist');
  assert.equal(sessionNode.parameters.method, 'POST');
  assert.match(sessionNode.parameters.url, /\/api\/voice\/session/);
  const headers = sessionNode.parameters.headerParameters.parameters;
  assert.ok(headers.some((h) => h.name === 'X-Internal-Service-Key'), 'Must send X-Internal-Service-Key header');
  assert.match(sessionNode.parameters.jsonBody, /call_sid/);
  assert.match(sessionNode.parameters.jsonBody, /\bto:/);
  assert.match(sessionNode.parameters.jsonBody, /\bfrom:/);

  const checkNode = wf.nodes.find((n) => n.name === 'Check Voice Session');
  assert.ok(checkNode, 'Check Voice Session IF node must exist');
  const errNode = wf.nodes.find((n) => n.name === 'Respond Session Error');
  assert.ok(errNode, 'Respond Session Error fail-closed node must exist');
  assert.match(errNode.parameters.responseBody, /<Hangup\/>/);

  const respondNode = wf.nodes.find((n) => n.name === 'Respond to Webhook');
  assert.match(respondNode.parameters.responseBody, /call_sid=/);

  assert.equal(wf.connections['Webhook'].main[0][0].node, 'Create Voice Session');
  assert.equal(wf.connections['Create Voice Session'].main[0][0].node, 'Check Voice Session');
  assert.equal(wf.connections['Check Voice Session'].main[0][0].node, 'HTTP Request');
  assert.equal(wf.connections['Check Voice Session'].main[1][0].node, 'Respond Session Error');
});

test('Phase 3D Mocked: Gather workflow wires Book Appointment in Backend before confirmation and keeps Sheets non-authoritative', () => {
  for (const rel of ['Bot Gather Handle.json', 'workflows/bot-gather-handle.json']) {
    const wf = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    const bookNode = wf.nodes.find((n) => n.name === 'Book Appointment in Backend');
    assert.ok(bookNode, `${rel} must have Book Appointment in Backend`);
    assert.equal(bookNode.parameters.method, 'POST');
    assert.match(bookNode.parameters.url, /\/api\/voice\/book/);
    const headers = bookNode.parameters.headerParameters.parameters;
    assert.ok(headers.some((h) => h.name === 'X-Internal-Service-Key'));
    assert.match(bookNode.parameters.jsonBody, /call_sid/);
    assert.doesNotMatch(bookNode.parameters.jsonBody, /clinic_id|clinicId|"clinic"/);

    const editFields = wf.nodes.find((n) => n.name === 'Edit Fields');
    assert.ok(editFields.parameters.assignments.assignments.some((a) => a.name === 'call_sid'));

    assert.equal(wf.connections['If1'].main[0][0].node, 'Book Appointment in Backend');
    assert.equal(wf.connections['Book Appointment in Backend'].main[0][0].node, 'Code in JavaScript2');
    assert.equal(wf.connections['Code in JavaScript2'].main[0][0].node, 'If Booking Confirmed');
    assert.equal(wf.connections['If Booking Confirmed'].main[0][0].node, 'HTTP Request');
    assert.equal(wf.connections['If Booking Confirmed'].main[1][0].node, 'Edit Fields1');
  }
});

// -----------------------------------------------------------------------------
// 2. Session Creation (Mocked)
// -----------------------------------------------------------------------------
test('Phase 3D Mocked: buildVoiceSessionPayload and executeVoiceSession handle 201, 404 unknown clinic, 403 inactive, 503 unavailable', async () => {
  const payload = BotEngine.buildVoiceSessionPayload({
    CallSid: 'CA_SESSION_001',
    To: '+919111111111',
    From: '+919760849372',
    clinic_id: 'ATTACKER_CLINIC',
  });
  assert.deepEqual(payload, {
    call_sid: 'CA_SESSION_001',
    to: '+919111111111',
    from: '+919760849372',
  });
  assert.equal(payload.clinic_id, undefined);

  const okRes = await BotEngine.executeVoiceSession({
    twilioContext: { CallSid: 'CA_SESSION_001', To: '+919111111111', From: '+919760849372' },
    sessionApi: async (p) => {
      assert.equal(p.call_sid, 'CA_SESSION_001');
      return { status: 201, data: { ok: true, session: { call_sid: 'CA_SESSION_001', clinic: 'c1', verified: true } } };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.session.clinic, 'c1');

  const unknownRes = await BotEngine.executeVoiceSession({
    twilioContext: { CallSid: 'CA_SESSION_002', To: '+919999999999', From: '+919760849372' },
    sessionApi: async () => ({ status: 404, data: { error: 'Unknown clinic' } }),
  });
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.status, 'UnknownClinic');
  assert.match(unknownRes.twiml, /<Hangup\/>/);

  const inactiveRes = await BotEngine.executeVoiceSession({
    twilioContext: { CallSid: 'CA_SESSION_003', To: '+919333333333', From: '+919760849372' },
    sessionApi: async () => ({ status: 403, data: { error: 'Clinic inactive' } }),
  });
  assert.equal(inactiveRes.ok, false);
  assert.equal(inactiveRes.status, 'InactiveClinic');

  const downRes = await BotEngine.executeVoiceSession({
    twilioContext: { CallSid: 'CA_SESSION_004', To: '+919111111111', From: '+919760849372' },
    sessionApi: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(downRes.ok, false);
  assert.equal(downRes.status, 'BackendError');
  assert.match(downRes.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 3. Multi-turn Conversation Preserving call_sid & Final Confirmation
// -----------------------------------------------------------------------------
test('Phase 3D Mocked: Multi-turn conversation preserves call_sid and requires explicit confirmation before booking', () => {
  const turn1 = runCodeNode('code/slot-extraction.js', {
    SpeechResult: 'Mera naam Rohan hai',
    From: '+919760849372',
    call_sid: 'CA_MULTI_TURN_99',
    gather_url: 'https://tannish13.app.n8n.cloud/webhook/gather',
  });
  assert.equal(turn1[0].json.name, 'Rohan');
  assert.ok(Array.isArray(turn1[0].json.missing) && turn1[0].json.missing.length > 0);

  const ask1 = runCodeNode('code/ask-missing-slot.js', turn1[0].json, {
    'Code in JavaScript': turn1[0].json,
  });
  assert.match(ask1[0].json.twiml, /call_sid=CA_MULTI_TURN_99/);

  // Patient confirmation step before POST /api/voice/book
  const confirmPrompt = BotEngine.buildConfirmationQuestion(
    { name: 'Rohan', date: '23/06/2026', time_slot_display: 'Morning 10:00', reason: 'Fever' },
    'https://tannish13.app.n8n.cloud/webhook/gather?call_sid=CA_MULTI_TURN_99'
  );
  assert.match(confirmPrompt, /कन्फर्म करना चाहते हैं/);
  assert.equal(BotEngine.parseConfirmation('haan book kar do').isConfirmed, true);
  assert.equal(BotEngine.parseConfirmation('nahi cancel karo').isRejected, true);

  // Patient rejection never calls booking and returns polite hangup
  const rejectTwiml = BotEngine.buildRejectionTwiml();
  assert.match(rejectTwiml, /<Hangup\/>/);
  assert.doesNotMatch(rejectTwiml, /बुक हो गई है/);
});

// -----------------------------------------------------------------------------
// 4. Booking Response Handling (200/201, 400, 401/403, 409, 503, Network Error)
// -----------------------------------------------------------------------------
test('Phase 3D Mocked: Confirmation code node and handleBackendResponse handle all backend status codes safely', async () => {
  const baseSlots = {
    name: 'Rohan',
    phone: '+919760849372',
    date: '23/06/2026',
    time_slot: 'Morning 10:00',
    time_slot_display: 'Morning 10:00',
    reason: 'Fever',
    booking_for: 'Self',
    call_sid: 'CA_RESP_1',
    gather_url: 'https://tannish13.app.n8n.cloud/webhook/gather',
  };

  // 200 Idempotent retry
  const res200 = BotEngine.handleBackendResponse(200, { idempotent: true, appointment: { _id: 'apt-1' } }, baseSlots);
  assert.equal(res200.success, true);
  assert.equal(res200.idempotent, true);

  // 201 Created via Code in JavaScript2
  const out201 = runCodeNode('code/confirmation-message.js', baseSlots, {
    'Code in JavaScript': baseSlots,
    'Book Appointment in Backend': { statusCode: 201, body: { _id: 'apt-2', status: 'Confirmed' } },
  });
  assert.equal(out201[0].json.booking_failed, undefined);
  assert.match(out201[0].json.twiml, /बुक हो गई है/);

  // 409 Full slot -> asks for another slot via Gather, never confirms
  const out409Full = runCodeNode('code/confirmation-message.js', baseSlots, {
    'Code in JavaScript': baseSlots,
    'Book Appointment in Backend': { statusCode: 409, body: { error: 'This time slot is already full. Please choose another slot.' } },
  });
  assert.equal(out409Full[0].json.booking_failed, true);
  assert.equal(out409Full[0].json.status, 'SlotFull');
  assert.doesNotMatch(out409Full[0].json.twiml, /बुक हो गई है/);
  assert.match(out409Full[0].json.twiml, /भर चुका है/);
  assert.match(out409Full[0].json.twiml, /<Gather/);

  // 409 Idempotency conflict (same CallSid retried with different booking payload) -> never confirms
  const res409Mismatch = BotEngine.handleBackendResponse(409, {
    code: 'IDEMPOTENCY_CONFLICT',
    error: 'Call session already has a confirmed appointment with different booking parameters',
  }, baseSlots);
  assert.equal(res409Mismatch.success, false);
  assert.equal(res409Mismatch.status, 'Conflict');
  assert.equal(res409Mismatch.conflict, 'call_sid_payload_mismatch');
  assert.doesNotMatch(res409Mismatch.twiml, /बुक हो गई है/);

  // 409 Duplicate -> never confirms
  const res409Dup = BotEngine.handleBackendResponse(409, { error: 'An appointment already exists for this phone and date' }, baseSlots);
  assert.equal(res409Dup.success, false);
  assert.equal(res409Dup.conflict, 'already_booked');

  // 400 Invalid session -> fail closed
  const res400Session = BotEngine.handleBackendResponse(400, { error: 'Voice call session not verified' }, baseSlots);
  assert.equal(res400Session.success, false);
  assert.equal(res400Session.status, 'InvalidSession');
  assert.match(res400Session.twiml, /<Hangup\/>/);

  // 400 Validation error -> asks caller to correct details
  const res400Val = BotEngine.handleBackendResponse(400, { error: 'Please provide a valid future appointment date' }, baseSlots);
  assert.equal(res400Val.success, false);
  assert.equal(res400Val.status, 'ValidationError');
  assert.match(res400Val.twiml, /सही तारीख और समय/);
  assert.doesNotMatch(res400Val.twiml, /बुक हो गई है/);

  // 401 / 403 Cross-clinic or unauthorized -> fail closed, never confirms
  for (const code of [401, 403]) {
    const outAuth = runCodeNode('code/confirmation-message.js', baseSlots, {
      'Code in JavaScript': baseSlots,
      'Book Appointment in Backend': { statusCode: code, body: { error: 'Forbidden' } },
    });
    assert.equal(outAuth[0].json.booking_failed, true);
    assert.doesNotMatch(outAuth[0].json.twiml, /बुक हो गई है/);
    assert.match(outAuth[0].json.twiml, /<Hangup\/>/);
  }

  // 503 Backend unavailable -> safe failure, never confirms
  const out503 = runCodeNode('code/confirmation-message.js', baseSlots, {
    'Code in JavaScript': baseSlots,
    'Book Appointment in Backend': { statusCode: 503, body: { error: 'Service unavailable' } },
  });
  assert.equal(out503[0].json.booking_failed, true);
  assert.doesNotMatch(out503[0].json.twiml, /बुक हो गई है/);
  assert.match(out503[0].json.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 5. Phase 3H.1: Verbal Confirmation Turn, Graph Safety & Parameter Fallback
// -----------------------------------------------------------------------------
test('Phase 3H.1: Verbal confirmation turn reads back all details and gates booking on explicit confirmation', () => {
  // Step 1: All 4 slots provided, but asked_field is not confirm -> ready_to_book must be false
  const slotsAll = runCodeNode('code/slot-extraction.js', {
    SpeechResult: 'Mera naam Vikram Singh hai, kal subah 10 baje bukhar ke liye',
    From: '+919760849372',
    CallSid: 'CA_VERBAL_CONFIRM_1',
    gather_url: 'https://tannish13.app.n8n.cloud/webhook/gather',
    asked_field: 'reason',
  });
  assert.equal(slotsAll[0].json.all_collected, true);
  assert.equal(slotsAll[0].json.ready_to_book, false, 'Must NOT book before explicit verbal confirmation');
  assert.equal(slotsAll[0].json.confirmed_by_caller, false);

  // Step 2: ask-missing-slot reads back patient details and returns <Gather asked_field=confirm>
  const askConfirm = runCodeNode('code/ask-missing-slot.js', slotsAll[0].json, {
    'Code in JavaScript': slotsAll[0].json,
  });
  assert.equal(askConfirm[0].json.asked_field, 'confirm');
  assert.match(askConfirm[0].json.twiml, /Vikram Singh/);
  assert.match(askConfirm[0].json.twiml, /सुबह 10 बजे/);
  assert.match(askConfirm[0].json.twiml, /Fever|बुखार/);
  assert.match(askConfirm[0].json.twiml, /कन्फर्म करना चाहते हैं/);
  assert.match(askConfirm[0].json.twiml, /asked_field=confirm/);
  assert.match(askConfirm[0].json.twiml, /call_sid=CA_VERBAL_CONFIRM_1/);
  assert.equal(askConfirm[0].json.gave_up, false);

  // Step 3A: Caller confirms ("haan ji book kar do") -> ready_to_book becomes true
  const turnConfirmYes = runCodeNode('code/slot-extraction.js', {
    SpeechResult: 'haan ji book kar dijiye',
    From: '+919760849372',
    call_sid: 'CA_VERBAL_CONFIRM_1',
    asked_field: 'confirm',
    prev_name: slotsAll[0].json.name,
    prev_date: slotsAll[0].json.date,
    prev_time_slot: slotsAll[0].json.time_slot,
    prev_time_slot_display: slotsAll[0].json.time_slot_display,
    prev_reason: slotsAll[0].json.reason,
    prev_booking_for: slotsAll[0].json.booking_for,
  });
  assert.equal(turnConfirmYes[0].json.all_collected, true);
  assert.equal(turnConfirmYes[0].json.ready_to_book, true, 'Explicit confirmation enables booking');
  assert.equal(turnConfirmYes[0].json.confirmed_by_caller, true);
  assert.equal(turnConfirmYes[0].json.rejected_by_caller, false);

  // Step 3B: Caller rejects ("nahi cancel karo") -> rejected_by_caller=true, ready_to_book=false
  const turnConfirmNo = runCodeNode('code/slot-extraction.js', {
    SpeechResult: 'nahi cancel kar do',
    From: '+919760849372',
    call_sid: 'CA_VERBAL_CONFIRM_1',
    asked_field: 'confirm',
    prev_name: slotsAll[0].json.name,
    prev_date: slotsAll[0].json.date,
    prev_time_slot: slotsAll[0].json.time_slot,
    prev_time_slot_display: slotsAll[0].json.time_slot_display,
    prev_reason: slotsAll[0].json.reason,
  });
  assert.equal(turnConfirmNo[0].json.ready_to_book, false, 'Rejection must never enable booking');
  assert.equal(turnConfirmNo[0].json.rejected_by_caller, true);
  const askRejection = runCodeNode('code/ask-missing-slot.js', turnConfirmNo[0].json, {
    'Code in JavaScript': turnConfirmNo[0].json,
  });
  assert.equal(askRejection[0].json.gave_up, true);
  assert.equal(askRejection[0].json.end_call, true);
  assert.equal(askRejection[0].json.status, 'Cancelled');
  assert.match(askRejection[0].json.twiml, /रद्द कर दी गई है/);
  assert.match(askRejection[0].json.twiml, /<Hangup\/>/);

  // Step 3C: Caller unclear -> re-prompts confirmation safely
  const turnConfirmUnclear = runCodeNode('code/slot-extraction.js', {
    SpeechResult: 'kuch bhi',
    From: '+919760849372',
    call_sid: 'CA_VERBAL_CONFIRM_1',
    asked_field: 'confirm',
    attempt: '1',
    prev_name: slotsAll[0].json.name,
    prev_date: slotsAll[0].json.date,
    prev_time_slot: slotsAll[0].json.time_slot,
    prev_time_slot_display: slotsAll[0].json.time_slot_display,
    prev_reason: slotsAll[0].json.reason,
  });
  assert.equal(turnConfirmUnclear[0].json.ready_to_book, false);
  assert.equal(turnConfirmUnclear[0].json.confirm_unclear, true);
  const askRetry = runCodeNode('code/ask-missing-slot.js', turnConfirmUnclear[0].json, {
    'Code in JavaScript': turnConfirmUnclear[0].json,
  });
  assert.equal(askRetry[0].json.gave_up, false);
  assert.match(askRetry[0].json.twiml, /समझ नहीं आया/);
  assert.match(askRetry[0].json.twiml, /<Gather/);

  // Step 3D: Unclear 3 times gives up safely without booking
  turnConfirmUnclear[0].json.attempt = 3;
  const askMaxRetry = runCodeNode('code/ask-missing-slot.js', turnConfirmUnclear[0].json, {
    'Code in JavaScript': turnConfirmUnclear[0].json,
  });
  assert.equal(askMaxRetry[0].json.gave_up, true);
  assert.equal(askMaxRetry[0].json.end_call, true);
  assert.match(askMaxRetry[0].json.twiml, /<Hangup\/>/);
});

test('Phase 3H.1: Workflow graphs ensure fail-safe execution, If1 gates booking, and neverError prevents voice hang', () => {
  for (const rel of ['Bot Gather Handle.json', 'workflows/bot-gather-handle.json']) {
    const wf = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

    // If1 condition must check ready_to_book
    const if1Node = wf.nodes.find(n => n.name === 'If1');
    assert.ok(if1Node, 'If1 node must exist');
    assert.match(if1Node.parameters.conditions.conditions[0].leftValue, /ready_to_book/);

    // If Booking Confirmed must gate clinic WhatsApp notification
    const ifConfirmNode = wf.nodes.find(n => n.name === 'If Booking Confirmed');
    assert.ok(ifConfirmNode, 'If Booking Confirmed node must exist');
    assert.match(ifConfirmNode.parameters.conditions.conditions[0].leftValue, /booking_failed/);

    // Book Appointment in Backend must have timeout and neverError
    const bookNode = wf.nodes.find(n => n.name === 'Book Appointment in Backend');
    assert.ok(bookNode);
    assert.equal(bookNode.parameters.options.timeout, 8000);
    assert.equal(bookNode.parameters.options.response.response.neverError, true);

    // WhatsApp HTTP Request must have neverError
    const httpNode = wf.nodes.find(n => n.name === 'HTTP Request');
    assert.ok(httpNode);
    assert.equal(httpNode.parameters.options.response.response.neverError, true);
  }

  // Missing Gather query parameters fall back safely without crashing
  const fallbackTurn = runCodeNode('code/slot-extraction.js', {
    SpeechResult: 'Mera naam Priya hai',
    patient_phone: '',
    call_sid: '',
  });
  assert.equal(fallbackTurn[0].json.name, 'Priya');
  assert.equal(fallbackTurn[0].json.ready_to_book, false);
});
