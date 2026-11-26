# MediBot Staging Environment — n8n Workflow Configuration Guide

This guide details the deployment, configuration, and security requirements for running the MediBot n8n voice workflows in an isolated staging environment.

---

## 1. Architecture & Ingress Flow

```
[ Caller ]
    │
    ▼ (PSTN / Mobile Call)
[ Twilio Voice ]
    │
    ▼ (HTTPS POST with X-Twilio-Signature)
[ Express Voice Gateway ]  (Public Ingress: /webhook/doctor-bot & /webhook/gather)
    │  - HMAC-SHA1 Twilio Signature Validation
    │  - Clinic Resolution via 'To' phone number
    │  - Verified Call Session Gate
    │
    ▼ (Private VPC / Localhost HTTP with X-Internal-Service-Key)
[ n8n Workflow Engine ]    (Internal: :5678/webhook/doctor-bot & :5678/webhook/gather)
    │  - Speech extraction & dialogue engine (Hindi / Hinglish)
    │  - Verbal confirmation gate
    │
    ▼ (Private HTTP with X-Internal-Service-Key)
[ Express Backend REST API ] (POST /api/voice/session & POST /api/voice/book)
    │  - Atomic MongoDB slot reservation
    │  - Idempotency & duplicate check
    │  - Clinic WhatsApp notification (sole authority)
```

---

## 2. Environment Variables for n8n

The n8n container or instance requires the following environment variables:

| Variable | Description | Example / Staging Value |
| :--- | :--- | :--- |
| `MEDIBOT_BACKEND_URL` | Base URL of the MediBot Express Backend Gateway | `http://medibot-backend:5000` or `https://api.staging.medibot.link` |
| `INTERNAL_SERVICE_KEY` | Pre-shared secret matching the backend's `INTERNAL_SERVICE_KEY` | `min-32-chars-cryptographically-random-key` |
| `N8N_PORT` | Listening port for n8n service | `5678` |
| `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS` | Restrict n8n configuration file permissions | `true` |
| `EXECUTIONS_DATA_PRUNE` | Auto-prune execution history to prevent disk bloat | `true` |
| `EXECUTIONS_DATA_MAX_AGE` | Retention hours for execution history | `72` |

> [!IMPORTANT]
> `INTERNAL_SERVICE_KEY` must match exactly between Express backend and n8n. If mismatched, both session creation and booking calls will be rejected with HTTP 401 Unauthorized.

---

## 3. Network Isolation & Security Requirements

1. **Private Network Binding:**
   * n8n must **never** be exposed directly to the public internet without authentication.
   * Bind n8n to `127.0.0.1` or deploy inside an internal Docker network / VPC subnet without public ingress.
   * External Twilio webhooks are routed exclusively to the Express gateway, which validates Twilio signatures before forwarding.
2. **Internal Key Enforcement:**
   * All incoming webhooks forwarded from Express carry header `X-Internal-Service-Key`.
   * Outbound calls from n8n to backend (`/api/voice/session` and `/api/voice/book`) carry `X-Internal-Service-Key`.
3. **No Direct External Dependencies:**
   * **Sarvam TTS:** Disabled. Uses Twilio native `<Say language="hi-IN">`.
   * **Google Sheets:** Disabled. All records persist to MongoDB via backend REST API.
   * **WhatsApp Notifications:** Disabled in n8n. Notifications are triggered solely by Express backend after successful booking.

---

## 4. Workflow Import & Setup Instructions

1. **Build Latest n8n Code Nodes:**
   Inside `doctor-bot-audio`, ensure code nodes are compiled from `lib/bot-engine.js`:
   ```bash
   node scripts/build-n8n-code.js
   ```
2. **Import Workflow Definitions into n8n:**
   * Import `workflows/doctor-appointment-bot.json` (Incoming Call flow).
   * Import `workflows/bot-gather-handle.json` (Gather turn & verbal confirmation flow).
3. **Activate Workflows:**
   * Ensure both workflows are switched to **Active**.
   * Webhook paths:
     - Incoming Call: `/webhook/doctor-bot`
     - Gather Turn: `/webhook/gather`
4. **Backend Gateway Configuration:**
   Configure the Express backend to point to n8n's webhook endpoints:
   ```env
   N8N_INCOMING_URL=http://<n8n-internal-host>:5678/webhook/doctor-bot
   N8N_GATHER_URL=http://<n8n-internal-host>:5678/webhook/gather
   ```

---

## 5. Verification & Health Monitoring

* **Health Check Endpoint:**
  n8n provides built-in health checks at:
  `GET http://<n8n-internal-host>:5678/healthz`
* **Test Forwarding Flow:**
  Verify internal forwarding from the Express gateway:
  ```bash
  curl -X POST http://<n8n-internal-host>:5678/webhook/doctor-bot \
    -H "X-Internal-Service-Key: <your-key>" \
    -d "CallSid=CA_TEST&To=%2B919111111111&From=%2B919876543210"
  ```
  Expected: HTTP 200 with valid TwiML `<Response><Gather ...><Say language="hi-IN">...</Say></Gather></Response>`.
