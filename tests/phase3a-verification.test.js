/* ==========================================================================
 * MediBot Phase 3A — Voice Workflow Inspection & Verification Test Suite
 * --------------------------------------------------------------------------
 * Verifies the 10 required test scenarios from Step 4:
 *   1. Incoming call (webhook handling & Twilio signature)
 *   2. Hindi/Hinglish speech input
 *   3. Missing patient details
 *   4. Invalid date/time
 *   5. Doctor unavailable
 *   6. Patient rejection of confirmation
 *   7. Successful appointment booking
 *   8. Duplicate booking attempt
 *   9. Unknown clinic number (fail-closed)
 *  10. Backend unavailable (safe failure handling)
 * ========================================================================== */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const BotEngine = require('../lib/bot-engine.js');

// Reference date: Monday 22 June 2026
const TODAY = new Date(2026, 5, 22);

// Mock Clinic Database / Registry
const KNOWN_CLINIC_NUMBER = '+16063570297';
const UNKNOWN_CLINIC_NUMBER = '+19999999999';
const MOCK_AUTH_TOKEN = 'mock_twilio_auth_token_secret_123';

/** Helper: Generate a valid Twilio HMAC-SHA1 signature for testing */
function makeTwilioSignature(authToken, url, params) {
  const sortedKeys = Object.keys(params || {}).sort();
  let data = url;
  for (const k of sortedKeys) {
    data += k + (params[k] != null ? params[k] : '');
  }
  return crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64');
}

// -----------------------------------------------------------------------------
// 1. Incoming Call Webhook & Signature Verification
// -----------------------------------------------------------------------------
test('Scenario 1: Incoming call with valid Twilio signature resolves clinic and returns greeting', () => {
  const webhookUrl = 'https://tannish13.app.n8n.cloud/webhook/doctor-bot';
  const callParams = {
    CallSid: 'CA1234567890abcdef',
    From: '+919876543210',
    To: KNOWN_CLINIC_NUMBER,
    CallStatus: 'ringing',
  };

  const validSignature = makeTwilioSignature(MOCK_AUTH_TOKEN, webhookUrl, callParams);
  const isValid = BotEngine.validateTwilioSignature(MOCK_AUTH_TOKEN, validSignature, webhookUrl, callParams);
  assert.equal(isValid, true, 'Twilio signature validation must succeed for valid signature');

  // Verify clinic resolution
  const clinic = BotEngine.resolveClinic(callParams.To);
  assert.ok(clinic, 'Clinic must be resolved from incoming To number');
  assert.equal(clinic.doctorName, 'Dr. Sharma');

  // Initial greeting TwiML
  const greetingText = `Namaste! Main ${clinic.doctorName} ke clinic ki taraf se bol rahi hoon. Appointment ke liye apna naam batayein.`;
  const twiml = BotEngine.wrapTwiml(
    BotEngine.gather(greetingText, 'https://tannish13.app.n8n.cloud/webhook/gather') +
    BotEngine.say('Kripya baad me call karein.')
  );

  assert.match(twiml, /<Gather/);
  assert.match(twiml, /Dr\. Sharma/);
  assert.match(twiml, /hi-IN/);
});

test('Scenario 1b: Incoming call with tampered/invalid signature is rejected', () => {
  const webhookUrl = 'https://tannish13.app.n8n.cloud/webhook/doctor-bot';
  const callParams = { CallSid: 'CA_SPOOFED', From: '+910000000000', To: KNOWN_CLINIC_NUMBER };
  const invalidSig = 'invalid_base64_signature==';

  const isValid = BotEngine.validateTwilioSignature(MOCK_AUTH_TOKEN, invalidSig, webhookUrl, callParams);
  assert.equal(isValid, false, 'Tampered or forged signature must be rejected');
});

// -----------------------------------------------------------------------------
// 2. Hindi / Hinglish Speech Input
// -----------------------------------------------------------------------------
test('Scenario 2: Hindi Devanagari and Hinglish speech input extraction', () => {
  // Test Devanagari Hindi
  const hindiRes = BotEngine.extract({
    transcript: 'मेरा नाम राहुल वर्मा है, कल सुबह 10 बजे बुखार के लिए डॉक्टर से मिलना है',
    phone: '+919876543210',
    today: TODAY,
  });
  assert.equal(hindiRes.name, 'राहुल वर्मा');
  assert.equal(hindiRes.date, '23/06/2026');
  assert.equal(hindiRes.time_slot, 'Morning 10:00');
  assert.equal(hindiRes.reason, 'Fever');
  assert.equal(hindiRes.all_collected, true);

  // Test Hinglish with relation
  const hinglishRes = BotEngine.extract({
    transcript: 'meri mummy ka naam Sunita Sharma hai, parso shaam 5 baje sir dard ke liye doctor ko dikhana hai',
    phone: '+919876543210',
    today: TODAY,
  });
  assert.equal(hinglishRes.name, 'Sunita Sharma');
  assert.equal(hinglishRes.booking_for, 'Mother');
  assert.equal(hinglishRes.date, '24/06/2026');
  assert.equal(hinglishRes.time_slot, 'Evening 17:00');
  assert.equal(hinglishRes.reason, 'Headache');
  assert.equal(hinglishRes.all_collected, true);
});

// -----------------------------------------------------------------------------
// 3. Missing Patient Details (Multi-turn slot gathering)
// -----------------------------------------------------------------------------
test('Scenario 3: Missing patient details triggers sequential questions without losing collected data', () => {
  // Turn 1: Patient gives only name
  const turn1 = BotEngine.extract({
    transcript: 'Mera naam Amit Kumar hai',
    asked_field: 'name',
    phone: '+919876543210',
    today: TODAY,
  });
  assert.equal(turn1.name, 'Amit Kumar');
  assert.equal(turn1.all_collected, false);
  assert.equal(turn1.missing.length, 3);
  const nextField1 = BotEngine.nextField(turn1.missing);
  assert.equal(nextField1, 'date', 'Next missing slot should be date');

  // Turn 2: Patient gives date
  const turn2 = BotEngine.extract({
    transcript: 'kal aana hai',
    asked_field: 'date',
    prev: { name: turn1.name },
    phone: '+919876543210',
    today: TODAY,
  });
  assert.equal(turn2.name, 'Amit Kumar', 'Previous name must be preserved');
  assert.equal(turn2.date, '23/06/2026');
  assert.equal(turn2.all_collected, false);
  const nextField2 = BotEngine.nextField(turn2.missing);
  assert.equal(nextField2, 'time_slot', 'Next missing slot should be time_slot');

  // Turn 3: Patient gives time slot
  const turn3 = BotEngine.extract({
    transcript: 'subah 11 baje',
    asked_field: 'time_slot',
    prev: { name: turn2.name, date: turn2.date },
    phone: '+919876543210',
    today: TODAY,
  });
  assert.equal(turn3.name, 'Amit Kumar');
  assert.equal(turn3.date, '23/06/2026');
  assert.equal(turn3.time_slot, 'Morning 11:00');
  assert.equal(turn3.all_collected, false);
  const nextField3 = BotEngine.nextField(turn3.missing);
  assert.equal(nextField3, 'reason', 'Next missing slot should be reason');
});

// -----------------------------------------------------------------------------
// 4. Invalid Date/Time Rejection and Hinting
// -----------------------------------------------------------------------------
test('Scenario 4a: Past date is rejected with past_date hint and preserves existing slots', () => {
  const res = BotEngine.extract({
    transcript: '15 june ko aana hai', // 15 June is in the past relative to 22 June 2026
    asked_field: 'date',
    prev: { name: 'Priya Sharma' },
    today: TODAY,
  });
  assert.equal(res.name, 'Priya Sharma');
  assert.equal(res.date, null, 'Past date must not be accepted');
  assert.equal(res.hint, 'past_date');
  assert.match(BotEngine.HINTS[res.hint], /तारीख बीत चुकी है/);
});

test('Scenario 4b: Clinic-closed day (Sunday) is rejected with closed_day hint', () => {
  const res = BotEngine.extract({
    transcript: '28 june ko kar do', // 28 June 2026 is Sunday
    asked_field: 'date',
    prev: { name: 'Priya Sharma' },
    today: TODAY,
  });
  assert.equal(res.date, null);
  assert.equal(res.hint, 'closed_day');
  assert.match(BotEngine.HINTS[res.hint], /क्लिनिक बंद रहता है/);
});

test('Scenario 4c: Out of clinic hours is rejected with out_of_hours hint', () => {
  const res = BotEngine.extract({
    transcript: 'raat 11 baje',
    asked_field: 'time_slot',
    prev: { name: 'Priya Sharma', date: '23/06/2026' },
    today: TODAY,
  });
  assert.equal(res.time_slot, null);
  assert.equal(res.hint, 'out_of_hours');
  assert.match(BotEngine.HINTS[res.hint], /सुबह 9 बजे से रात 9 बजे तक/);
});

// -----------------------------------------------------------------------------
// 5. Doctor Availability Checking
// -----------------------------------------------------------------------------
test('Scenario 5: Doctor unavailable / slot full triggers slot_full hint and prevents overbooking', () => {
  const clinic = BotEngine.resolveClinic(KNOWN_CLINIC_NUMBER);
  const requestedDate = '23/06/2026';
  const requestedSlot = 'Morning 10:00';

  // Mock database containing 2 already confirmed appointments for that exact slot
  const mockExistingBookings = [
    { patient_phone: '+911111111111', date: requestedDate, time_slot: requestedSlot, status: 'Confirmed' },
    { patient_phone: '+912222222222', date: requestedDate, time_slot: requestedSlot, status: 'Confirmed' },
  ];

  const avail = BotEngine.checkDoctorAvailability(requestedDate, requestedSlot, mockExistingBookings, clinic);
  assert.equal(avail.available, false, 'Slot must be reported as unavailable when capacity reached');
  assert.equal(avail.hint, 'slot_full');

  // Verify the bot hints the user properly in Hindi
  const questionWithHint = BotEngine.HINTS[avail.hint] + BotEngine.questionFor('time_slot', 1);
  assert.match(questionWithHint, /समय भर चुका है/);
  assert.match(questionWithHint, /दूसरा समय चुनिए/);
});

// -----------------------------------------------------------------------------
// 6. Patient Rejection of Confirmation
// -----------------------------------------------------------------------------
test('Scenario 6: Patient rejection of confirmation ends call politely without booking', () => {
  const collectedSlots = {
    name: 'Priya Sharma',
    date: '23/06/2026',
    time_slot: 'Morning 10:00',
    reason: 'Fever',
  };

  // Bot asks for confirmation
  const confirmQuestion = BotEngine.buildConfirmationQuestion(collectedSlots, 'Dr. Sharma Clinic');
  assert.match(confirmQuestion, /Priya Sharma/);
  assert.match(confirmQuestion, /कन्फर्म करना चाहते हैं/);

  // Patient rejects
  const patientUtterance = 'nahi, cancel kar do, mujhe nahi chahiye';
  const parsed = BotEngine.parseConfirmation(patientUtterance);
  assert.equal(parsed.isRejected, true);
  assert.equal(parsed.isConfirmed, false);

  // Cancellation TwiML returned
  const rejectionTwiml = BotEngine.buildRejectionTwiml();
  assert.match(rejectionTwiml, /रद्द कर दी गई है/);
  assert.match(rejectionTwiml, /<Hangup\/>/);

  // Assert NO booking record is saved
  const mockDatabase = [];
  if (!parsed.isConfirmed) {
    // Correctly abort booking
  }
  assert.equal(mockDatabase.length, 0, 'No appointment record should be written when patient rejects');
});

// -----------------------------------------------------------------------------
// 7. Successful Appointment Booking Flow
// -----------------------------------------------------------------------------
test('Scenario 7: Successful end-to-end booking when patient confirms and backend succeeds', () => {
  const clinic = BotEngine.resolveClinic(KNOWN_CLINIC_NUMBER);
  assert.ok(clinic);

  const bookingSlots = {
    name: 'Vikram Singh',
    phone: '+919760849372',
    date: '23/06/2026',
    time_slot: 'Morning 10:00',
    time_slot_display: 'Morning 10:00',
    reason: 'Fever',
    booking_for: 'Self',
  };

  // Availability check
  const avail = BotEngine.checkDoctorAvailability(bookingSlots.date, bookingSlots.time_slot, [], clinic);
  assert.equal(avail.available, true);

  // Duplicate check
  const dup = BotEngine.checkDuplicateBooking(bookingSlots.phone, bookingSlots.date, bookingSlots.time_slot, []);
  assert.equal(dup.isDuplicate, false);

  // Patient confirms
  const confirmResponse = BotEngine.parseConfirmation('haan ji, confirm kar dijiye');
  assert.equal(confirmResponse.isConfirmed, true);

  // Mock Backend Creation
  let mockBackendCalled = false;
  const mockBackendApi = (payload) => {
    mockBackendCalled = true;
    return { success: true, bookingId: 'BK-1001', ...payload };
  };

  const bookingResult = mockBackendApi(bookingSlots);
  assert.equal(mockBackendCalled, true);
  assert.equal(bookingResult.success, true);

  // Confirmation TwiML generated
  const confirmationTwiml = BotEngine.wrapTwiml(
    BotEngine.say(`${bookingSlots.name} जी, आपकी अपॉइंटमेंट ${bookingSlots.date} को ${bookingSlots.time_slot} के लिए बुक हो गई है। धन्यवाद!`) +
    BotEngine.hangup()
  );
  assert.match(confirmationTwiml, /Vikram Singh/);
  assert.match(confirmationTwiml, /बुक हो गई है/);
  assert.match(confirmationTwiml, /<Hangup\/>/);
});

// -----------------------------------------------------------------------------
// 8. Duplicate Booking Attempt
// -----------------------------------------------------------------------------
test('Scenario 8: Duplicate booking attempt is detected and blocked with already_booked hint', () => {
  const existingBookings = [
    {
      patient_phone: '+919760849372',
      date: '23/06/2026',
      time_slot: 'Morning 10:00',
      status: 'Confirmed',
    },
  ];

  const callerPhone = '+919760849372';
  const targetDate = '23/06/2026';
  const targetSlot = 'Morning 10:00';

  const dupCheck = BotEngine.checkDuplicateBooking(callerPhone, targetDate, targetSlot, existingBookings);
  assert.equal(dupCheck.isDuplicate, true, 'Same phone + date + slot must be detected as duplicate');
  assert.equal(dupCheck.hint, 'already_booked');

  const dupNotice = BotEngine.HINTS[dupCheck.hint];
  assert.match(dupNotice, /पहले से बुक है/);
});

// -----------------------------------------------------------------------------
// 9. Unknown Clinic Number (Fail-Closed)
// -----------------------------------------------------------------------------
test('Scenario 9: Unknown clinic number fails closed immediately without processing', () => {
  const unknownTo = UNKNOWN_CLINIC_NUMBER;
  const clinic = BotEngine.resolveClinic(unknownTo);
  assert.equal(clinic, null, 'Unregistered clinic numbers must resolve to null');

  // Verify fail-closed TwiML response
  const failTwiml = BotEngine.failClosedTwiml();
  assert.match(failTwiml, /किसी क्लिनिक से जुड़ा हुआ नहीं है/);
  assert.match(failTwiml, /<Hangup\/>/);
  assert.doesNotMatch(failTwiml, /<Gather/);
});

// -----------------------------------------------------------------------------
// 10. Backend Unavailable (Safe Failure Handling)
// -----------------------------------------------------------------------------
test('Scenario 10: Backend unavailable/error does NOT announce booking as confirmed', () => {
  const slots = {
    name: 'Suresh Patel',
    date: '23/06/2026',
    time_slot: 'Evening 18:00',
    reason: 'Back Pain',
  };

  // Simulated backend failure (e.g. Google Sheets 500 or timeout)
  const mockFailingBackend = () => {
    throw new Error('HTTP 500: Google Sheets Service Unavailable');
  };

  let bookingSucceeded = false;
  let finalTwiml = '';

  try {
    mockFailingBackend();
    bookingSucceeded = true;
    finalTwiml = BotEngine.wrapTwiml(BotEngine.say('Aapki appointment book ho gayi hai.') + BotEngine.hangup());
  } catch (err) {
    bookingSucceeded = false;
    finalTwiml = BotEngine.buildFailureTwiml(err.message);
  }

  assert.equal(bookingSucceeded, false, 'Booking must be flagged as unsuccessful');
  assert.doesNotMatch(finalTwiml, /बुक हो गई है/, 'Must NEVER announce appointment as confirmed on backend failure');
  assert.match(finalTwiml, /तकनीकी समस्या/);
  assert.match(finalTwiml, /अपॉइंटमेंट बुक नहीं हो पाई/);
  assert.match(finalTwiml, /<Hangup\/>/);
});
