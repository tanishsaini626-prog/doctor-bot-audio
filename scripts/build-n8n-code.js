#!/usr/bin/env node
/* ==========================================================================
 * build-n8n-code.js
 * --------------------------------------------------------------------------
 * Turns lib/bot-engine.js into the self-contained JavaScript that lives inside
 * the n8n Code nodes, writes it to code/*.js and injects it into the two
 * workflow JSON files.
 *
 *   node scripts/build-n8n-code.js
 *
 * Run this every time you edit lib/bot-engine.js. Never hand-edit code/*.js.
 * ========================================================================== */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ENGINE_PATH = path.join(ROOT, 'lib', 'bot-engine.js');

// ---------------------------------------------------------------- engine src
const engineFile = fs.readFileSync(ENGINE_PATH, 'utf8');
const footerAt = engineFile.indexOf('if (typeof module !==');
if (footerAt === -1) throw new Error('Could not find the module.exports footer in lib/bot-engine.js');
const ENGINE_SRC = engineFile
  .slice(0, footerAt)
  .replace(/^'use strict';\s*/m, '')
  .replace(/\n{3,}/g, '\n\n')
  .trimEnd();

const BANNER = (nodeName) => `/* ============================================================================
 * AUTO-GENERATED FILE - DO NOT EDIT BY HAND
 * Source : lib/bot-engine.js
 * Node   : ${nodeName}
 * Rebuild: node scripts/build-n8n-code.js
 * ========================================================================== */

${ENGINE_SRC}
`;

// ------------------------------------------------------------- node 1: slots
const SLOT_EXTRACTION = `${BANNER('Code in JavaScript / slot extraction')}
/* ---------------------------------------------------------------------------
 * n8n Code node: turn the Twilio speech result + previous answers into slots.
 * Input  (from "Edit Fields"): final_transcript, patient_phone, call_sid,
 *        prev_name, prev_date, prev_time_slot, prev_reason, prev_booking_for,
 *        attempt, asked_field, prev_missing_count
 * Output: every slot + missing[] + all_collected + flags (wrong number,
 *        emergency, noise) + hint when the last answer was rejected.
 * ------------------------------------------------------------------------- */

const __in = $input.first().json;

function __pick() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

const __prev = {
  name:               __pick(__in.prev_name),
  date:               __pick(__in.prev_date),
  time_slot:          __pick(__in.prev_time_slot),
  time_slot_display:  __pick(__in.prev_time_slot_display),
  reason:             __pick(__in.prev_reason),
  booking_for:        __pick(__in.prev_booking_for),
};

const __out = BotEngine.extract({
  transcript:         __pick(__in.final_transcript, __in.twilio_transcript, __in.SpeechResult, ''),
  phone:              __pick(__in.patient_phone, __in.From, ''),
  call_sid:           __pick(__in.call_sid, __in.CallSid, ''),
  attempt:            __pick(__in.attempt, '0'),
  asked_field:        __pick(__in.asked_field),
  prev_missing_count: __in.prev_missing_count,
  prev:               __prev,
  today:              new Date(),
});

return [{ json: __out }];
`;

// --------------------------------------------------------------- node 2: ask
const ASK_MISSING_SLOT = `${BANNER('Code in JavaScript1 / ask next question')}
/* ---------------------------------------------------------------------------
 * n8n Code node: ask the next missing slot, or end the call politely.
 * Ends the call on: wrong number, emergency, "call me later", or 3 turns in a
 * row without progress (then the partial row is saved as Incomplete).
 * ------------------------------------------------------------------------- */

const __in = $input.first().json;

/* Build the <Gather action="..."> URL. The host is taken from the incoming
 * webhook, so switching between ngrok and n8n Cloud never breaks the call. */
function __gatherUrl(field, nextAttempt, slots) {
  let base = '';
  try { base = ($('Webhook').first().json.query || {}).gather_url || ''; } catch (e) { base = ''; }
  if (!base) {
    try {
      base = ($('Webhook').first().json.webhookUrl || '').replace(/\\/doctor-bot\\/?$/, '/gather');
    } catch (e) { base = ''; }
  }
  if (!base) base = 'https://YOUR-N8N-DOMAIN/webhook/gather';

  const q = [
    ['prev_name', slots.name || ''],
    ['prev_date', slots.date || ''],
    ['prev_time_slot', slots.time_slot || ''],
    ['prev_time_slot_display', slots.time_slot_display || ''],
    ['prev_reason', slots.reason || ''],
    ['prev_booking_for', slots.booking_for || 'Self'],
    ['prev_missing_count', String((slots.missing || []).length)],
    ['attempt', String(nextAttempt)],
    ['asked_field', field || ''],
    ['call_sid', slots.call_sid || __in.call_sid || ''],
  ].map(function (pair) { return pair[0] + '=' + encodeURIComponent(pair[1]); }).join('&');

  return base + (base.indexOf('?') === -1 ? '?' : '&') + q;
}

function __endCall(speech, extra) {
  const twiml = BotEngine.wrapTwiml(BotEngine.say(speech) + BotEngine.hangup());
  return Object.assign({ twiml: twiml, gave_up: true, end_call: true }, extra || {});
}

const __max = BotEngine.CONFIG.maxAttemptsPerQuestion;
const __attempt = parseInt(__in.attempt || '0', 10) || 0;
const __nextAttempt = __in.progressed ? 1 : __attempt + 1;

/* ---- 1. call must end right now ---- */
if (__in.is_emergency) {
  return [{ json: __endCall(
    'Yeh emergency ho sakti hai. Kripya turant 108 par call karein ya nazdeeki hospital jayein. Dhanyavaad!',
    { status: 'Emergency', priority: 'URGENT' }
  ) }];
}
if (__in.is_wrong_number) {
  return [{ json: __endCall(
    'Koi baat nahi. Agar aapko appointment chahiye ho to dobara call karein. Dhanyavaad!',
    { status: 'Wrong Number', gave_up: false }   // do not save a row for wrong numbers
  ) }];
}
if (__in.is_callback) {
  return [{ json: __endCall(
    'Theek hai, jab aap free hon tab call karein. Dhanyavaad!',
    { status: 'Callback', gave_up: false }       // do not save a row either
  ) }];
}
if (__in.rejected_by_caller) {
  return [{ json: __endCall(
    'आपकी अपॉइंटमेंट रद्द कर दी गई है। कोई बुकिंग नहीं की गई। धन्यवाद!',
    { status: 'Cancelled' }
  ) }];
}

/* ---- 2. missing slots remain: ask next missing slot ---- */
const __field = BotEngine.nextField(__in.missing);
if (__field) {
  if (__nextAttempt > __max) {
    return [{ json: __endCall(
      'Kshama karein, main samajh nahi paaya. Aap thodi der baad dobara call karein. Dhanyavaad!',
      { status: 'Incomplete' }
    ) }];
  }

  let question = BotEngine.questionFor(__field, __nextAttempt);
  if (__in.hint && BotEngine.HINTS[__in.hint]) question = BotEngine.HINTS[__in.hint] + question;
  if (__in.is_noise) question = 'क्षमा करें, मुझे कुछ सुनाई नहीं दिया। ' + question;

  const __url = __gatherUrl(__field, __nextAttempt, __in);
  const __twiml = BotEngine.wrapTwiml(
    BotEngine.gather(question, __url) +
    BotEngine.say('Kripya baad mein call karein.')
  );

  return [{ json: Object.assign({}, __in, {
    twiml: __twiml,
    question_asked: question,
    asked_field: __field,
    attempt: __nextAttempt,
    gave_up: false,
    end_call: false,
  }) }];
}

/* ---- 3. all slots collected: verbal confirmation read-back turn ---- */
if (__in.confirm_unclear) {
  if (__nextAttempt > __max) {
    return [{ json: __endCall(
      'Kshama karein, main samajh nahi paaya. Aap thodi der baad dobara call karein. Dhanyavaad!',
      { status: 'Incomplete' }
    ) }];
  }
  let question = 'क्षमा करें, मुझे समझ नहीं आया। ' + BotEngine.buildConfirmationQuestion(__in);
  const __url = __gatherUrl('confirm', __nextAttempt, __in);
  const __twiml = BotEngine.wrapTwiml(
    BotEngine.gather(question, __url) +
    BotEngine.say('Kripya baad mein call karein.')
  );
  return [{ json: Object.assign({}, __in, {
    twiml: __twiml,
    question_asked: question,
    asked_field: 'confirm',
    attempt: __nextAttempt,
    gave_up: false,
    end_call: false,
  }) }];
}

// First time all details are collected: ask caller to confirm or reject
let question = BotEngine.buildConfirmationQuestion(__in);
const __url = __gatherUrl('confirm', 1, __in);
const __twiml = BotEngine.wrapTwiml(
  BotEngine.gather(question, __url) +
  BotEngine.say('Kripya baad mein call karein.')
);

return [{ json: Object.assign({}, __in, {
  twiml: __twiml,
  question_asked: question,
  asked_field: 'confirm',
  attempt: 1,
  gave_up: false,
  end_call: false,
}) }];
`;

// ------------------------------------------------------- node 3: confirmation
const RELATION_HINDI = `{
  Mother: 'माँ के लिए', Father: 'पापा के लिए', Daughter: 'बेटी के लिए', Son: 'बेटे के लिए',
  Child: 'बच्चे के लिए', Grandmother: 'दादी के लिए', Grandfather: 'दादा के लिए', Wife: 'पत्नी के लिए',
  Husband: 'पति के लिए', Brother: 'भाई के लिए', Sister: 'बहन के लिए', 'Nephew/Niece': 'भतीजे के लिए',
  Relative: 'परिवार के लिए', Self: ''
}`;

const CONFIRMATION = `${BANNER('Code in JavaScript2 / confirmation')}
/* ---------------------------------------------------------------------------
 * n8n Code node: build the Hindi voice confirmation + the clinic WhatsApp.
 * Every user-supplied value is XML-escaped, so a name like "R&D" can never
 * break the TwiML.
 * ------------------------------------------------------------------------- */

let __in = {};
try { __in = $('Code in JavaScript').first().json; } catch (e) { __in = $input.first().json; }
if (!__in || !__in.name) __in = Object.assign({}, $input.first().json, __in || {});

// Inspect backend booking response if Book Appointment in Backend ran
let __backendResp = null;
try { __backendResp = $('Book Appointment in Backend').first().json; } catch (e) { __backendResp = null; }
if (!__backendResp && $input.first().json && typeof $input.first().json.statusCode === 'number') {
  __backendResp = $input.first().json;
}
if (__backendResp && typeof __backendResp.statusCode === 'number') {
  const __handled = BotEngine.handleBackendResponse(
    __backendResp.statusCode,
    __backendResp.body || __backendResp,
    __in,
    { gatherUrl: __in.gather_url || '' }
  );
  if (!__handled.success) {
    return [{ json: Object.assign({}, __in, {
      twiml: __handled.twiml,
      voice_confirmation: 'Appointment booking failed in backend',
      booking_failed: true,
      backend_error: true,
      error: __handled.error || __handled.conflict || 'backend_error',
      status: __handled.status || 'BackendError',
      statusCode: __backendResp.statusCode,
    }) }];
  }
  __in = Object.assign({}, __in, {
    status: __handled.idempotent ? 'Confirmed (Existing)' : 'Confirmed',
    appointment: __handled.appointment || null,
    idempotent: !!__handled.idempotent,
  });
}

// If backend appointment booking failed, NEVER announce success!
if (__in.backend_error || __in.error || __in.status === 'BackendError' || __in.status === 'SlotFull' || __in.status === 'Duplicate' || __in.booking_failed) {
  const __failTwiml = __in.twiml || BotEngine.buildFailureTwiml(__in.error || 'backend_error');
  return [{ json: Object.assign({}, __in, {
    twiml: __failTwiml,
    voice_confirmation: 'Appointment booking failed in backend',
    booking_failed: true,
  }) }];
}

const RELATION_HINDI = ${RELATION_HINDI};

const __name = __in.name || 'Unknown';
const __date = __in.date_speech || __in.date || 'Not provided';
const __time = __in.time_slot_speech || __in.time_slot_display || __in.time_slot || 'Not provided';
const __reason = __in.reason || 'Not provided';
const __phone = __in.phone || 'Not provided';
const __bookingFor = __in.booking_for || 'Self';
const __forSpeech = RELATION_HINDI[__bookingFor] || (__bookingFor + ' के लिए');

const __voice = __name + ' जी, आपकी अपॉइंटमेंट ' + __date + ' को ' + __time +
  ' के लिए बुक हो गई है। ' + (__forSpeech ? __forSpeech + ' ' : '') +
  'क्लिनिक पहुँचने से 10 मिनट पहले आ जाइए। धन्यवाद!';

const __twiml = BotEngine.wrapTwiml(BotEngine.say(__voice) + BotEngine.hangup());

const __message = 'New Appointment Booking\\n\\n' +
  'Patient Name: ' + __name + '\\n' +
  'Phone Number: ' + __phone + '\\n' +
  'Appointment Date: ' + (__in.date || __date) + '\\n' +
  'Time Slot: ' + (__in.time_slot_display || __in.time_slot || __time) + '\\n' +
  'Medical Reason: ' + __reason + '\\n' +
  'Booking For: ' + (__bookingFor === 'Self' ? 'Self' : __bookingFor) + '\\n' +
  'Status: ' + (__in.status || 'Confirmed') + '\\n\\n' +
  'Booked via AI Voice Bot\\n' +
  'Time: ' + new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

return [{ json: Object.assign({}, __in, {
  voice_confirmation: __voice,
  whatsapp_message: __message,
  twiml: __twiml,
}) }];
`;

// --------------------------------------------------------------------- write
const outputs = [
  ['code/slot-extraction.js', SLOT_EXTRACTION],
  ['code/ask-missing-slot.js', ASK_MISSING_SLOT],
  ['code/confirmation-message.js', CONFIRMATION],
];

for (const [rel, content] of outputs) {
  fs.writeFileSync(path.join(ROOT, rel), content, 'utf8');
  console.log('wrote', rel, `(${content.length} chars)`);
}

// ------------------------------------------------------------ patch workflows
const CODE_KEY = {
  'Code in JavaScript': SLOT_EXTRACTION,
  'Code in JavaScript1': ASK_MISSING_SLOT,
  'Code in JavaScript2': CONFIRMATION,
};

/** Extra parameters we want in the "Edit Fields" node. */
const EXTRA_SET_FIELDS = [
  { name: 'patient_phone', value: '={{ $json.body.From || $json.query.patient_phone || $json.body.patient_phone || "" }}' },
  { name: 'call_sid', value: '={{ $json.body.CallSid || $json.query.call_sid || $json.body.call_sid || "" }}' },
  { name: 'attempt', value: '={{ $json.query.attempt || $json.body.attempt || "0" }}' },
  { name: 'asked_field', value: '={{ $json.query.asked_field || $json.body.asked_field || "" }}' },
  { name: 'prev_missing_count', value: '={{ $json.query.prev_missing_count || $json.body.prev_missing_count || "" }}' },
  { name: 'prev_time_slot_display', value: '={{ $json.query.prev_time_slot_display || $json.body.prev_time_slot_display || "" }}' },
  { name: 'gather_url', value: '={{ $json.query.gather_url || $json.body.gather_url || "" }}' },
  { name: 'clinic_phone', value: '={{ $json.body.To || $json.query.clinic_phone || "" }}' },
  { name: 'internal_service_key', value: '={{ $json.headers["x-internal-service-key"] || $json.body.internal_key || $json.query.internal_key || "" }}' },
];

function patchWorkflow(relPath) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) { console.log('skip (missing)', relPath); return; }
  const raw = fs.readFileSync(abs, 'utf8');
  const wf = JSON.parse(raw);
  let touched = 0;

  for (const node of wf.nodes || []) {
    // 1. drop in the freshly generated code
    if (CODE_KEY[node.name] && node.type === 'n8n-nodes-base.code') {
      node.parameters.jsCode = CODE_KEY[node.name];
      touched++;
      continue;
    }

    // 2. Edit Fields: add or update the bookkeeping fields
    if (node.name === 'Edit Fields' && node.type === 'n8n-nodes-base.set') {
      const list = node.parameters.assignments.assignments;
      for (const extra of EXTRA_SET_FIELDS) {
        const existing = list.find(a => a.name === extra.name);
        if (!existing) {
          list.push({ id: extra.name, name: extra.name, value: extra.value, type: 'string' });
        } else {
          existing.value = extra.value;
        }
      }
      touched++;
      continue;
    }

    // 3. the "If" node currently compares true == true; make it meaningful
    if (node.name === 'If' && node.type === 'n8n-nodes-base.if') {
      node.parameters.conditions = {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 3 },
        conditions: [{
          id: 'transcript-present',
          leftValue: '={{ $json.final_transcript }}',
          rightValue: '',
          operator: { type: 'string', operation: 'notEmpty', singleValue: true },
        }],
        combinator: 'and',
      };
      touched++;
      continue;
    }

    // 3b. If1: gate backend booking strictly on verbal confirmation (ready_to_book === true)
    if (node.name === 'If1' && node.type === 'n8n-nodes-base.if') {
      node.parameters.conditions = {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 3 },
        conditions: [{
          id: 'ready-to-book-gate',
          leftValue: '={{ Boolean($json.ready_to_book) }}',
          rightValue: true,
          operator: { type: 'boolean', operation: 'true', singleValue: true },
        }],
        combinator: 'and',
      };
      touched++;
      continue;
    }

    // 4. partial-save sheet: keep the display values + real status
    if (node.name === 'Append row in sheet1' && node.type === 'n8n-nodes-base.googleSheets') {
      const v = node.parameters.columns.value;
      v['Time Slot'] = "={{ $json.time_slot_display || $json.time_slot }}";
      v['Status'] = '={{ $json.status }}';
      touched++;
      continue;
    }

    // 5. confirmed sheet: time slot already uses the display value
    if (node.name === 'Append row in sheet' && node.type === 'n8n-nodes-base.googleSheets') {
      const v = node.parameters.columns.value;
      v['Time Slot'] = "={{ $json.time_slot_display || $json.time_slot }}";
      v['Status'] = "={{ $json.status || 'Confirmed' }}";
      touched++;
      continue;
    }

    // 6. Respond to Webhook1: ensure proper XML response body
    if (node.name === 'Respond to Webhook1' && node.type === 'n8n-nodes-base.respondToWebhook') {
      node.parameters.respondWith = 'text';
      node.parameters.responseBody = "={{ $json.twiml || $('Code in JavaScript1').first().json.twiml }}";
      touched++;
      continue;
    }

    // 6b. WhatsApp HTTP Request: ensure neverError is enabled so notification issues never crash the voice turn
    if (node.name === 'HTTP Request' && node.type === 'n8n-nodes-base.httpRequest') {
      node.parameters.options = Object.assign({}, node.parameters.options || {}, {
        response: { response: { neverError: true } },
      });
      touched++;
      continue;
    }
  }

  // 7. Ensure If2 false output connects to Respond to Webhook1 (so missing-slot questions return TwiML)
  if (wf.connections && wf.connections['If2']) {
    if (!wf.connections['If2'].main[1] || wf.connections['If2'].main[1].length === 0) {
      wf.connections['If2'].main[1] = [
        { node: 'Respond to Webhook1', type: 'main', index: 0 }
      ];
      touched++;
    }
  }

  // 8. Ensure Book Appointment in Backend HTTP Request node exists and is wired before Code in JavaScript2
  const bookingNodeSpec = {
    parameters: {
      method: 'POST',
      url: "={{ ($env.MEDIBOT_BACKEND_URL || 'http://localhost:5000') + '/api/voice/book' }}",
      sendHeaders: true,
      headerParameters: {
        parameters: [
          {
            name: 'X-Internal-Service-Key',
            value: "={{ $('Edit Fields').first().json.internal_service_key || $env.INTERNAL_SERVICE_KEY || '' }}",
          },
        ],
      },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: "={{ JSON.stringify({ call_sid: $json.call_sid || '', name: $json.name || '', phone: $json.phone || '', date: $json.date || '', time_slot: $json.time_slot_display || $json.time_slot || '', reason: $json.reason || '' }) }}",
      options: {
        timeout: 8000,
        response: {
          response: {
            fullResponse: true,
            neverError: true,
          },
        },
      },
    },
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.4,
    position: [1300, 120],
    id: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
    name: 'Book Appointment in Backend',
  };
  const existingBookIdx = (wf.nodes || []).findIndex(n => n.name === 'Book Appointment in Backend');
  if (existingBookIdx === -1) {
    wf.nodes.push(bookingNodeSpec);
  } else {
    wf.nodes[existingBookIdx].parameters = bookingNodeSpec.parameters;
  }
  touched++;

  // 9. Gate clinic notification (HTTP Request) and optional Google Sheets logging on If Booking Confirmed
  const ifBookedSpec = {
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 3 },
        conditions: [
          {
            id: 'booking-confirmed-gate',
            leftValue: '={{ !$json.booking_failed && !$json.backend_error }}',
            rightValue: true,
            operator: { type: 'boolean', operation: 'true', singleValue: true },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
    type: 'n8n-nodes-base.if',
    typeVersion: 2.3,
    position: [1640, 120],
    id: 'e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b',
    name: 'If Booking Confirmed',
  };
  const existingIfBookedIdx = (wf.nodes || []).findIndex(n => n.name === 'If Booking Confirmed');
  if (existingIfBookedIdx === -1) {
    wf.nodes.push(ifBookedSpec);
  } else {
    wf.nodes[existingIfBookedIdx].parameters = ifBookedSpec.parameters;
  }
  touched++;

  // Step 3 & 4: Disable duplicate WhatsApp node and dead Google Sheets nodes
  for (const n of (wf.nodes || [])) {
    if (n.name === 'HTTP Request') {
      n.disabled = true;
      if (n.parameters) {
        n.parameters.url = '={{ ($env.MEDIBOT_BACKEND_URL || "http://localhost:5000") + "/api/voice/notify-noop" }}';
      }
    }
    if (n.name === 'Append row in sheet' || n.name === 'Append row in sheet1') {
      n.disabled = true;
    }
  }

  if (wf.connections && wf.connections['If1'] && Array.isArray(wf.connections['If1'].main)) {
    wf.connections['If1'].main[0] = [
      { node: 'Book Appointment in Backend', type: 'main', index: 0 },
    ];
    wf.connections['Book Appointment in Backend'] = {
      main: [[{ node: 'Code in JavaScript2', type: 'main', index: 0 }]],
    };
    wf.connections['Code in JavaScript2'] = {
      main: [[{ node: 'If Booking Confirmed', type: 'main', index: 0 }]],
    };
    const confirmedTargets = [{ node: 'HTTP Request', type: 'main', index: 0 }];
    if ((wf.nodes || []).some(n => n.name === 'Append row in sheet')) {
      confirmedTargets.push({ node: 'Append row in sheet', type: 'main', index: 0 });
    }
    wf.connections['If Booking Confirmed'] = {
      main: [
        confirmedTargets,
        [{ node: 'Edit Fields1', type: 'main', index: 0 }],
      ],
    };
    // Detach Append row in sheet -> Code in JavaScript2 loop if present
    if (wf.connections['Append row in sheet']) {
      wf.connections['Append row in sheet'] = { main: [[]] };
    }
    touched++;
  }

  // 6. every hardcoded host becomes the n8n Cloud host (no more dead ngrok URL)
  let out = JSON.stringify(wf, null, 2).replace(/https:\/\/grope-tanned-overcook\.ngrok-free\.dev/g, 'https://tannish13.app.n8n.cloud');
  fs.writeFileSync(abs, out + '\n', 'utf8');
  console.log('patched', relPath, `(${touched} nodes)`);
}

patchWorkflow('Bot Gather Handle.json');
patchWorkflow('workflows/bot-gather-handle.json');

console.log('\nDone. Import the workflow JSON into n8n (or copy the code/*.js files into the Code nodes).');
