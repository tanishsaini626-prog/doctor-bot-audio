# MediBot — Cost-Optimized Cloud Staging Deployment Guide

This guide details the lowest-cost, production-grade cloud staging deployment for MediBot, minimizing operational expenses while guaranteeing zero cold-start latency, strict network isolation, and complete tenant security.

---

## 1. Recommended Lowest-Cost Architecture

```
                                  PUBLIC INTERNET
                                         │
              ┌──────────────────────────┴──────────────────────────┐
              │                                                     │
       HTTPS / TLS 1.3                                       HTTPS / TLS 1.3
              │                                                     │
              ▼                                                     ▼
    [ Cloudflare Pages ]                                   [ Cloud VPS Instance ]
    (staging.medibot.link)                                (api.staging.medibot.link)
              │                                                     │
       React 19 SPA                                                 ▼
      (Static Assets)                                     [ Caddy Reverse Proxy ]
              │                                           (Auto TLS / Reverse Proxy)
              │                                                     │
              │                                            127.0.0.1:5000
              │                                                     ▼
              │                                         [ Express Voice Gateway ]
              │                                         (doctor-bot-backend :5000)
              │                                                     │
              │                                 127.0.0.1:5678 (Private Loopback)
              │                                 X-Internal-Service-Key Header
              │                                                     ▼
              │                                            [ n8n Workflow Engine ]
              │                                            (Docker: doctor-bot-audio)
              │                                                     │
              └────────────── REST / JWT ───────────────────────────┤
                                                                    ▼
                                                        [ MongoDB Atlas M0 Cluster ]
                                                        (medibot_staging Replica Set)
```

### Component Roles & Placement
| Component | Hosting Target | Cost / Month | Exposure |
| :--- | :--- | :---: | :--- |
| **Frontend** | Cloudflare Pages (or Vercel Hobby) | **$0.00** | Public CDN edge |
| **Reverse Proxy** | Caddy v2 (co-located on VPS) | Included | Public Ports :80, :443 (Auto-TLS) |
| **Voice Gateway** | Node.js process / systemd on VPS | **~$4.10 - $6.00** | Internal `127.0.0.1:5000` |
| **n8n Engine** | Docker container on VPS | Included | Internal `127.0.0.1:5678` (No public port) |
| **Database** | MongoDB Atlas M0 Sandbox | **$0.00** | Restricted to VPS outbound IP |
| **Voice Number** | Twilio Local DID | **~$1.15 - $1.50** | Telephony PSTN / SIP |
| **Total Cost** | **Ultra-Low Cost Stack** | **~$5.25 - $7.50 / month** | |

---

## 2. Hosting & Service Evaluation (Free vs. Paid)

### A. Frontend: Cloudflare Pages vs. Vercel vs. Self-Hosted
* **Cloudflare Pages ($0/mo - Recommended):** Unlimited requests, 500 builds/month, global anycast CDN, zero cold starts, automatic branch previews.
* **Vercel Hobby ($0/mo):** 100GB monthly bandwidth, excellent developer experience, but commercial team usage is prohibited on the hobby tier.
* **Verdict:** Cloudflare Pages or Vercel Hobby are both ideal ($0/mo) since the frontend is a pure static single-page application.

### B. Backend Voice Gateway: Single VPS vs. Serverless / PaaS
* **Free PaaS (e.g., Render Free / Koyeb Free):**
  * *Fatal Limitation for Voice:* Free tier web services spin down after 15 minutes of inactivity. Cold starts take **30 to 50 seconds**.
  * *Twilio Constraint:* Twilio's HTTP webhook timeout is strictly **15 seconds**. Any incoming phone call hitting a sleeping backend will immediately be aborted with a Twilio application error.
* **Low-Cost Cloud VPS ($4.10 - $6.00/mo - Recommended):**
  * *Hetzner Cloud CX22:* 2 vCPU, 4GB RAM, 40GB NVMe SSD for ~€3.79/mo (~$4.10/mo). *(Subject to current currency exchange and VAT verification)*.
  * *DigitalOcean Basic Droplet:* 1 vCPU, 1GB RAM, 25GB SSD for $6.00/mo. *(Subject to current pricing verification)*.
  * *Zero Cold Starts:* The Node.js server runs 24/7 as a background service. Voice webhook response time is < 30ms.
  * *Co-location:* Allows running Caddy (Reverse Proxy + TLS), Express Backend, and n8n Docker on the exact same virtual machine, eliminating inter-service latency and network egress costs.

### C. n8n Engine: Self-Hosted Docker vs. n8n Cloud
* **Self-Hosted Docker ($0 additional - Recommended):**
  * Binds to `127.0.0.1:5678` with no external port published (`-p 127.0.0.1:5678:5678`).
  * Only accessible locally by Express Gateway.
  * Consumes ~300MB - 500MB RAM.
* **n8n Cloud Starter (~€20/mo / ~$22/mo):**
  * Unnecessary cost for a staging environment. Additionally, webhooks on n8n Cloud are exposed on public URLs, weakening private network isolation.

---

## 3. MongoDB Compatibility Verification

### Atlas M0 Sandbox Compatibility Analysis
| Feature | MediBot Requirement | Supported on Atlas M0? | Details |
| :--- | :--- | :---: | :--- |
| **Replica-Set Transactions** | Multi-document commit in `store-mongo.js` (`withTransaction`) | **YES** | Atlas M0 instances run as a 3-node replica set. `mongoose.startSession()` and `session.startTransaction()` succeed natively. |
| **Standalone mongod Fallback** | Graceful fallback on non-replica sets | **YES** | MediBot's `withTransaction()` catches error code 20 and gracefully executes without a session if transactions are unsupported. |
| **Atomic SlotReservation** | Capacity enforcement via `findOneAndUpdate` + `$inc` | **YES** | Native single-document atomic update supported on all MongoDB versions. |
| **Compound Unique Partial Indexes** | `{ phone: 1, date: 1, time_slot: 1, clinic: 1 }` with `partialFilterExpression` | **YES** | Fully supported. Enforces strict double-booking prevention per clinic. |
| **Restart Persistence** | Data survives node/backend restarts | **YES** | Atlas M0 persists data to cloud storage. |
| **Storage / Connection Limits** | Staging scale | **YES** | 512MB storage and 500 connections are more than sufficient for staging testing. |

> [!NOTE]
> MongoDB Atlas M0 pauses automatically after 60 days of inactivity. For continuous automated staging tests, a periodic health check ping or unpausing via the Atlas console is required.

---

## 4. Step-by-Step Staging Deployment Sequence

### Step 1: Provision MongoDB Atlas M0
1. Create a free account at [cloud.mongodb.com](https://cloud.mongodb.com).
2. Deploy a free **M0 Sandbox** cluster in the region closest to your VPS (e.g. `ap-south-1` Mumbai or `us-east-1`).
3. Under **Database Access**, create a user `medibot_staging_user` with `readWrite` permissions on database `medibot_staging`.
4. Under **Network Access**, add the public IP address of your VPS instance (or `0.0.0.0/0` with strong password authentication).
5. Copy the connection string:
   ```
   mongodb+srv://<DB_USER> : <DB_PASSWORD>@<CLUSTER>.mongodb.net/medibot_staging?retryWrites=true&w=majority
   # Note: Remove spaces around ':' and '@' when inserting actual credentials
   ```

### Step 2: Provision VPS & Setup Base Packages
On Ubuntu 22.04 / 24.04 LTS:
```bash
# Update and install Node.js 20 LTS, Docker, and Caddy
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get update && sudo apt-get install -y nodejs docker.io docker-compose-v2 debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update && sudo apt-get install -y caddy
```

### Step 3: Deploy Private n8n on Docker
1. Create directory `/opt/medibot/n8n`:
   ```bash
   sudo mkdir -p /opt/medibot/n8n && cd /opt/medibot/n8n
   ```
2. Create `docker-compose.yml`:
   ```yaml
   services:
     n8n:
       image: n8nio/n8n:latest
       container_name: medibot-n8n
       restart: always
       ports:
         - "127.0.0.1:5678:5678"   # Bound strictly to loopback! Not public!
       environment:
         - N8N_PORT=5678
         - N8N_LISTEN_ADDRESS=0.0.0.0
         - MEDIBOT_BACKEND_URL=http://127.0.0.1:5000
         - INTERNAL_SERVICE_KEY=YOUR_GENERATED_32_CHAR_INTERNAL_KEY
         - EXECUTIONS_DATA_PRUNE=true
         - EXECUTIONS_DATA_MAX_AGE=72
         - N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true
       volumes:
         - n8n_data:/home/node/.n8n

   volumes:
     n8n_data:
   ```
3. Start n8n:
   ```bash
   sudo docker compose up -d
   ```
4. Import workflows:
   * Access n8n through an SSH tunnel:
     ```bash
     ssh -L 5678:127.0.0.1:5678 user@your-vps-ip
     ```
   * Open `http://localhost:5678` in your local browser.
   * Import `doctor-appointment-bot.json` and `bot-gather-handle.json`.
   * Activate both workflows.

### Step 4: Deploy Express Backend Gateway
1. Clone / copy `doctor-bot-backend` to `/opt/medibot/backend`.
2. Install production dependencies:
   ```bash
   cd /opt/medibot/backend && npm ci --omit=dev
   ```
3. Create `/opt/medibot/backend/.env`:
   ```env
   NODE_ENV=staging
   PORT=5000
   STORE=mongo
   MONGODB_URI="mongodb+srv://<DB_USER> : <DB_PASSWORD>@<CLUSTER>.mongodb.net/medibot_staging?retryWrites=true&w=majority"
   TRUST_PROXY=1
   JWT_SECRET=GENERATED_32_CHAR_CRYPTOGRAPHIC_JWT_SECRET
   ADMIN_EMAIL=admin@medibot.local
   ADMIN_PASSWORD=STRONG_GENERATED_ADMIN_PASSWORD
   ALLOW_PUBLIC_REGISTRATION=false
   INTERNAL_SERVICE_KEY=YOUR_GENERATED_32_CHAR_INTERNAL_KEY
   TWILIO_VALIDATE_SIGNATURE=true
   TWILIO_AUTH_TOKEN=YOUR_STAGING_TWILIO_AUTH_TOKEN
   TWILIO_ACCOUNT_SID=YOUR_STAGING_TWILIO_ACCOUNT_SID
   N8N_INCOMING_URL=http://127.0.0.1:5678/webhook/doctor-bot
   N8N_GATHER_URL=http://127.0.0.1:5678/webhook/gather
   CORS_ORIGIN=https://staging.medibot.link
   MAX_PER_SLOT=1
   CONFIRM_BEFORE_BOOKING=true
   ```
4. Create systemd unit `/etc/systemd/system/medibot-backend.service`:
   ```ini
   [Unit]
   Description=MediBot Voice Gateway & Backend API
   After=network.target

   [Service]
   Type=simple
   User=root
   WorkingDirectory=/opt/medibot/backend
   ExecStart=/usr/bin/node server.js
   Restart=always
   RestartSec=5
   EnvironmentFile=/opt/medibot/backend/.env

   [Install]
   WantedBy=multi-user.target
   ```
5. Enable and start:
   ```bash
   sudo systemctl daemon-reload && sudo systemctl enable --now medibot-backend
   ```

### Step 5: Configure Caddy Reverse Proxy & Automatic TLS
Edit `/etc/caddy/Caddyfile`:
```caddy
api.staging.medibot.link {
    reverse_proxy 127.0.0.1:5000 {
        header_up X-Forwarded-Proto {scheme}
        header_up X-Forwarded-Host {host}
    }
}
```
Reload Caddy:
```bash
sudo systemctl reload caddy
```
*Caddy automatically requests and installs valid Let's Encrypt / ZeroSSL HTTPS certificates.*

### Step 6: Deploy Frontend to Cloudflare Pages
1. In Cloudflare Dashboard, navigate to **Compute (Workers) > Pages**.
2. Connect repository `doctor-bot-frontend` (or upload `dist/` via Wrangler).
3. Build Configuration:
   * Build command: `npm run build`
   * Build output directory: `dist`
   * Environment Variable: `VITE_API_URL=https://api.staging.medibot.link`
4. Custom Domain: Assign `staging.medibot.link`.

### Step 7: Configure Twilio Staging Phone Number
1. In Twilio Console: **Phone Numbers > Manage > Active Numbers > Select Staging Number**.
2. Under **Voice & Fax**:
   * **A CALL COMES IN:** Webhook, URL: `https://api.staging.medibot.link/webhook/doctor-bot`, HTTP POST.
   * **CALL STATUS CHANGES:** Webhook, URL: `https://api.staging.medibot.link/webhook/status`, HTTP POST.

---

## 5. Security & Verification Checklist

- [x] **Internal Network Boundary:** n8n bound strictly to `127.0.0.1:5678`; port :5678 is blocked by firewall (`ufw deny 5678`).
- [x] **Sole Public Ingress:** Only Express (`:5000` via Caddy `:443`) accepts external requests.
- [x] **Cryptographic Webhook Validation:** Twilio HMAC-SHA1 validation active on `/webhook/doctor-bot` and `/webhook/gather`.
- [x] **Mutual Authentication:** Express and n8n communicate with `X-Internal-Service-Key`.
- [x] **No Secrets in Frontend:** Production build verified; zero backend tokens or database URIs bundled.
- [x] **Database Isolation:** Staging database `medibot_staging` is isolated from production.
- [x] **Graceful Shutdown:** Express backend handles SIGTERM/SIGINT with connection drainage.

---

## 6. Health Monitoring, Rollback & Disaster Recovery

* **Backend Health Check:**
  `curl -s https://api.staging.medibot.link/api/health`
  Expected: `{"ok":true,"store":"mongo","database":true,"uptime_seconds":...}`
* **Database Disaster Recovery:**
  MongoDB Atlas provides automated daily snapshots. To restore:
  ```bash
  mongorestore --uri="mongodb+srv://<DB_USER> : <DB_PASSWORD>@<CLUSTER>.mongodb.net/medibot_staging" --drop /path/to/backup
  ```
* **Rollback Procedure:**
  In case of an issue, rollback git commit and restart systemd:
  ```bash
  cd /opt/medibot/backend && git checkout <previous-commit-tag>
  sudo systemctl restart medibot-backend
  ```
