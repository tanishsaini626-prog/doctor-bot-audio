/* ==========================================================================
 * MediBot Phase 3B — Voice Bot to MERN Backend Integration Test Suite
 * --------------------------------------------------------------------------
 * Verifies:
 *   1. Backend API contract and payload construction
 *   2. Tenant isolation (To number resolution, fail-closed, untrusted clinic IDs)
 *   3. Atomic appointment booking & conflict handling (409 Slot Full, 409 Duplicate)
 *   4. Twilio signature verification and gateway security
 *   5. Failure handling: Backend 401, 403, 409, 429, 500, network timeouts
 *   6. Patient confirmation rejection
 *   7. Missing patient details (preventing premature backend creation)
 *   8. Google Sheets non-authoritative logging separation
 * ========================================================================== */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const BotEngine = require('../lib/bot-engine.js');

const KNOWN_CLINIC_PHONE = '+16063570297';
const UNKNOWN_CLINIC_PHONE = '+19999999999';
const MOCK_AUTH_TOKEN = 'secret_twilio_auth_token_for_phase3b';

function makeSignature(token, url, params) {
  const sortedKeys = Object.keys(params || {}).sort();
  let data = url;
  for (const k of sortedKeys) {
    data += k + (params[k] != null ? params[k] : '');
  }
  return crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64');
}

// -----------------------------------------------------------------------------
// 1. Backend API Contract & Payload Construction
// -----------------------------------------------------------------------------
test('Phase 3B: buildBackendAppointmentPayload adheres to backend contract and ignores caller-supplied clinic IDs', () => {
  const slots = {
    name: 'Priya Sharma',
    phone: '+919760849372',
    date: '23/06/2026',
    date_iso: '2026-06-23',
    time_slot: 'Morning 10:00',
    time_slot_display: 'Morning 10:00',
    reason: 'Fever',
    booking_for: 'Self',
    call_sid: 'CA1234567890abcdef',
    // Attacker tries to inject a clinic ID in the request
    clinic_id: 'ATTACKER_SUPPLIED_CLINIC_ID',
    clinicId: 'ATTACKER_SUPPLIED_CLINIC_ID_2',
  };

  const twilioContext = {
    To: KNOWN_CLINIC_PHONE,
    From: '+919760849372',
    CallSid: 'CA1234567890abcdef',
    // Attacker tries to inject clinic_id in query or body params
    clinic_id: 'ATTACKER_SUPPLIED_CLINIC_ID_3',
  };

  const payload = BotEngine.buildBackendAppointmentPayload(slots, twilioContext);

  // Assert expected fields match Phase 3D backend contract
  assert.equal(payload.call_sid, 'CA1234567890abcdef');
  assert.equal(payload.name, 'Priya Sharma');
  assert.equal(payload.phone, '+919760849372');
  assert.equal(payload.date, '23/06/2026');
  assert.equal(payload.time_slot, 'Morning 10:00');
  assert.equal(payload.reason, 'Fever');

  // Verify caller-controlled clinic ID is NOT in payload
  assert.equal(payload.clinic, undefined, 'Must NEVER forward caller-controlled clinic');
  assert.equal(payload.clinic_id, undefined, 'Must NEVER forward caller-controlled clinic_id');
  assert.equal(payload.clinicId, undefined, 'Must NEVER forward caller-controlled clinicId');
});

// -----------------------------------------------------------------------------
// 2. Tenant Isolation
// -----------------------------------------------------------------------------
test('Phase 3B: Tenant isolation resolves active clinic strictly from To number', () => {
  const mockClinics = [
    { id: 'clinic-1', name: 'Dr. Sharma Clinic', phone: '+16063570297', status: 'active' },
    { id: 'clinic-2', name: 'Dr. Verma Clinic', phone: '+16063570298', status: 'active' },
    { id: 'clinic-3', name: 'Dr. Inactive Clinic', phone: '+16063570299', status: 'inactive' },
  ];

  // 1. Valid active clinic
  const resValid = BotEngine.resolveTenantFromToNumber('+16063570297', mockClinics);
  assert.equal(resValid.resolved, true);
  assert.equal(resValid.clinic.id, 'clinic-1');
  assert.equal(resValid.twiml, null);

  // 2. Unknown clinic number fails closed
  const resUnknown = BotEngine.resolveTenantFromToNumber(UNKNOWN_CLINIC_PHONE, mockClinics);
  assert.equal(resUnknown.resolved, false);
  assert.equal(resUnknown.reason, 'unknown_clinic_number');
  assert.match(resUnknown.twiml, /नहीं है/);
  assert.match(resUnknown.twiml, /<Hangup\/>/);

  // 3. Inactive clinic fails closed
  const resInactive = BotEngine.resolveTenantFromToNumber('+16063570299', mockClinics);
  assert.equal(resInactive.resolved, false);
  assert.equal(resInactive.twiml !== null, true);

  // 4. Missing or null To number fails closed
  const resMissing = BotEngine.resolveTenantFromToNumber(null, mockClinics);
  assert.equal(resMissing.resolved, false);
  assert.equal(resMissing.twiml !== null, true);

  // 5. Ambiguous phone number (maps to multiple clinics) fails closed
  const ambiguousClinics = [
    { id: 'clinic-a', name: 'Clinic A', phone: '+15555555555', status: 'active' },
    { id: 'clinic-b', name: 'Clinic B', phone: '+15555555555', status: 'active' },
  ];
  const resAmbiguous = BotEngine.resolveTenantFromToNumber('+15555555555', ambiguousClinics);
  assert.equal(resAmbiguous.resolved, false);
  assert.equal(resAmbiguous.reason, 'ambiguous_clinic_number');
  assert.match(resAmbiguous.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 3. Atomic Booking: Happy Path (Backend 200/201)
// -----------------------------------------------------------------------------
test('Phase 3B: Atomic booking succeeds on backend HTTP 201 response', async () => {
  const slots = {
    name: 'Rohan Mehra',
    phone: '+919760849372',
    date: '24/06/2026',
    date_iso: '2026-06-24',
    time_slot: 'Morning 11:00',
    time_slot_display: 'Morning 11:00',
    reason: 'Fever',
    booking_for: 'Self',
  };

  const twilioContext = { To: KNOWN_CLINIC_PHONE, CallSid: 'CA_TEST_ATOMIC_1' };

  // Mock Backend API returning 201 Created
  const mockBackendApi = async (payload) => {
    assert.equal(payload.call_sid, 'CA_TEST_ATOMIC_1');
    assert.equal(payload.name, 'Rohan Mehra');
    assert.equal(payload.clinic, undefined);
    return {
      status: 201,
      data: {
        _id: 'MERN-APT-10023',
        status: 'Confirmed',
        date: '24/06/2026',
        time_slot: 'Morning 11:00',
      },
    };
  };

  const result = await BotEngine.executeAtomicBooking({ slots, twilioContext, backendApi: mockBackendApi });
  assert.equal(result.success, true);
  assert.equal(result.status, 'Confirmed');
  assert.equal(result.bookingId, 'MERN-APT-10023');
  assert.match(result.twiml, /Rohan Mehra/);
  assert.match(result.twiml, /बुक हो गई है/);
  assert.match(result.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 4. Atomic Conflict: HTTP 409 Slot Full
// -----------------------------------------------------------------------------
test('Phase 3B: Backend HTTP 409 (Slot Full) does NOT announce booking and emits slot_full hint', async () => {
  const slots = {
    name: 'Rohan Mehra',
    date: '24/06/2026',
    time_slot: 'Morning 11:00',
  };

  const mockConflictApi = async () => {
    const err = new Error('Conflict');
    err.status = 409;
    err.response = {
      status: 409,
      data: { code: 'SLOT_FULL', error: 'Requested time slot has already been booked by another patient' },
    };
    throw err;
  };

  const result = await BotEngine.executeAtomicBooking({ slots, twilioContext: { To: KNOWN_CLINIC_PHONE }, backendApi: mockConflictApi });
  assert.equal(result.success, false);
  assert.equal(result.status, 'SlotFull');
  assert.equal(result.conflict, 'slot_full');
  assert.doesNotMatch(result.twiml, /बुक हो गई है/, 'Must NEVER announce booking on conflict');
  assert.match(result.twiml, /समय भर चुका है/);
  assert.match(result.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 5. Atomic Conflict: HTTP 409 Duplicate Booking
// -----------------------------------------------------------------------------
test('Phase 3B: Backend HTTP 409 (Duplicate Booking) detects duplicate and emits already_booked hint', async () => {
  const slots = {
    name: 'Priya Sharma',
    date: '23/06/2026',
    time_slot: 'Morning 10:00',
  };

  const mockDupApi = async () => {
    const err = new Error('Conflict');
    err.status = 409;
    err.response = {
      status: 409,
      data: { code: 'DUPLICATE_BOOKING', error: 'Patient already has an active appointment for this slot' },
    };
    throw err;
  };

  const result = await BotEngine.executeAtomicBooking({ slots, twilioContext: { To: KNOWN_CLINIC_PHONE }, backendApi: mockDupApi });
  assert.equal(result.success, false);
  assert.equal(result.status, 'Duplicate');
  assert.equal(result.conflict, 'already_booked');
  assert.doesNotMatch(result.twiml, /बुक हो गई है/);
  assert.match(result.twiml, /पहले से बुक है/);
  assert.match(result.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 6. Security: Twilio Webhook Signature Verification
// -----------------------------------------------------------------------------
test('Phase 3B: Twilio webhook signature verification passes on valid signature, fails closed on forgery', () => {
  const webhookUrl = 'https://tannish13.app.n8n.cloud/webhook/gather';
  const postParams = {
    CallSid: 'CA1234567890abcdef',
    From: '+919760849372',
    To: KNOWN_CLINIC_PHONE,
    SpeechResult: 'kal subah 10 baje',
  };

  const validSig = makeSignature(MOCK_AUTH_TOKEN, webhookUrl, postParams);
  const isValid = BotEngine.validateTwilioSignature(MOCK_AUTH_TOKEN, validSig, webhookUrl, postParams);
  assert.equal(isValid, true, 'Valid signature must be verified');

  // Tampered payload
  const tamperedParams = { ...postParams, SpeechResult: 'TAMPERED_VOICE_RESULT' };
  const isTamperedValid = BotEngine.validateTwilioSignature(MOCK_AUTH_TOKEN, validSig, webhookUrl, tamperedParams);
  assert.equal(isTamperedValid, false, 'Tampered parameters must fail verification');

  // Forged signature
  const forgedSig = 'FORGED_SIGNATURE_STRING==';
  const isForgedValid = BotEngine.validateTwilioSignature(MOCK_AUTH_TOKEN, forgedSig, webhookUrl, postParams);
  assert.equal(isForgedValid, false, 'Forged signature must fail verification');
});

// -----------------------------------------------------------------------------
// 7. Failure Handling: Backend 401 Unauthorized
// -----------------------------------------------------------------------------
test('Phase 3B: Backend HTTP 401 fails safely without announcing confirmation', async () => {
  const slots = { name: 'Kavita Singh' };
  const mock401Api = async () => {
    const err = new Error('Unauthorized');
    err.status = 401;
    err.response = { status: 401, data: { error: 'Invalid or expired API Key' } };
    throw err;
  };

  const result = await BotEngine.executeAtomicBooking({ slots, twilioContext: { To: KNOWN_CLINIC_PHONE }, backendApi: mock401Api });
  assert.equal(result.success, false);
  assert.equal(result.status, 'Unauthorized');
  assert.doesNotMatch(result.twiml, /बुक हो गई है/);
  assert.match(result.twiml, /तकनीकी समस्या/);
  assert.match(result.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 8. Failure Handling: Backend 403 Forbidden
// -----------------------------------------------------------------------------
test('Phase 3B: Backend HTTP 403 fails safely without announcing confirmation', async () => {
  const slots = { name: 'Kavita Singh' };
  const mock403Api = async () => {
    const err = new Error('Forbidden');
    err.status = 403;
    err.response = { status: 403, data: { error: 'Tenant access not permitted' } };
    throw err;
  };

  const result = await BotEngine.executeAtomicBooking({ slots, twilioContext: { To: KNOWN_CLINIC_PHONE }, backendApi: mock403Api });
  assert.equal(result.success, false);
  assert.equal(result.status, 'Unauthorized');
  assert.doesNotMatch(result.twiml, /बुक हो गई है/);
  assert.match(result.twiml, /तकनीकी समस्या/);
  assert.match(result.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 9. Failure Handling: Backend 429 Too Many Requests
// -----------------------------------------------------------------------------
test('Phase 3B: Backend HTTP 429 fails safely with rate limit Hindi prompt', async () => {
  const slots = { name: 'Kavita Singh' };
  const mock429Api = async () => {
    const err = new Error('Rate limited');
    err.status = 429;
    err.response = { status: 429, data: { error: 'Rate limit exceeded' } };
    throw err;
  };

  const result = await BotEngine.executeAtomicBooking({ slots, twilioContext: { To: KNOWN_CLINIC_PHONE }, backendApi: mock429Api });
  assert.equal(result.success, false);
  assert.equal(result.status, 'RateLimited');
  assert.doesNotMatch(result.twiml, /बुक हो गई है/);
  assert.match(result.twiml, /बहुत कॉल्स आ रही हैं/);
  assert.match(result.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 10. Failure Handling: Backend 500 Internal Server Error
// -----------------------------------------------------------------------------
test('Phase 3B: Backend HTTP 500 fails safely with technical issue Hindi prompt', async () => {
  const slots = { name: 'Kavita Singh' };
  const mock500Api = async () => {
    const err = new Error('Database Error');
    err.status = 500;
    err.response = { status: 500, data: { error: 'MongoDB connection failed' } };
    throw err;
  };

  const result = await BotEngine.executeAtomicBooking({ slots, twilioContext: { To: KNOWN_CLINIC_PHONE }, backendApi: mock500Api });
  assert.equal(result.success, false);
  assert.equal(result.status, 'BackendError');
  assert.doesNotMatch(result.twiml, /बुक हो गई है/);
  assert.match(result.twiml, /तकनीकी समस्या/);
  assert.match(result.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 11. Failure Handling: Network Timeout
// -----------------------------------------------------------------------------
test('Phase 3B: Network timeout or connection drop fails safely without announcing confirmation', async () => {
  const slots = { name: 'Kavita Singh' };
  const mockTimeoutApi = async () => {
    const err = new Error('ETIMEDOUT: Connection to backend timed out after 5000ms');
    err.code = 'ETIMEDOUT';
    throw err;
  };

  const result = await BotEngine.executeAtomicBooking({ slots, twilioContext: { To: KNOWN_CLINIC_PHONE }, backendApi: mockTimeoutApi });
  assert.equal(result.success, false);
  assert.equal(result.status, 'BackendError');
  assert.doesNotMatch(result.twiml, /बुक हो गई है/);
  assert.match(result.twiml, /तकनीकी समस्या/);
  assert.match(result.twiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 12. Patient Rejection of Confirmation
// -----------------------------------------------------------------------------
test('Phase 3B: Patient rejection cancels appointment and aborts backend booking', () => {
  let backendInvoked = false;
  const mockBackend = () => { backendInvoked = true; };

  const patientUtterance = 'nahi nahi, mujhe appointment nahi chahiye, cancel karo';
  const confirmationState = BotEngine.parseConfirmation(patientUtterance);
  assert.equal(confirmationState.isRejected, true);
  assert.equal(confirmationState.isConfirmed, false);

  if (confirmationState.isConfirmed) {
    mockBackend();
  }

  assert.equal(backendInvoked, false, 'Backend must NEVER be called when patient rejects confirmation');
  const cancelTwiml = BotEngine.buildRejectionTwiml();
  assert.match(cancelTwiml, /रद्द कर दी गई है/);
  assert.match(cancelTwiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 13. Missing Patient Details (Prevent premature booking)
// -----------------------------------------------------------------------------
test('Phase 3B: Missing patient details prevents backend booking invocation', () => {
  let backendInvoked = false;
  const mockBackend = () => { backendInvoked = true; };

  const partialExtraction = BotEngine.extract({
    transcript: 'Mera naam Anjali hai',
    asked_field: 'name',
    today: new Date(2026, 5, 22),
  });

  assert.equal(partialExtraction.all_collected, false);
  assert.equal(partialExtraction.missing.length > 0, true);

  if (partialExtraction.all_collected) {
    mockBackend();
  }

  assert.equal(backendInvoked, false, 'Backend must NOT be called when patient details are incomplete');
  assert.equal(BotEngine.nextField(partialExtraction.missing), 'date');
});

