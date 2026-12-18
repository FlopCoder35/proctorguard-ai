# ProctorGuard

Privacy-first remote exam proctoring system built with React, TensorFlow.js, Express, PostgreSQL, and Server-Sent Events (SSE).

All computer vision inference runs locally in the candidate's browser using `COCO-SSD` and `PoseNet`, so raw video streams are never uploaded to a server. Only structured telemetry and flagged event snapshots are persisted for human review.

## Features

- **In-Browser Computer Vision:** Evaluates webcam frames every `400 ms` using `COCO-SSD` (mobile phones, extra screens, books, multiple people) and `PoseNet` (head yaw, downward gaze, leaning away, camera obstruction).
- **Temporal Debouncing:** `SuspicionTracker` (`src/utils/detectionLogic.js`) applies an N-in-M sliding time window across 9 anomaly rules to suppress single-frame jitter before issuing warnings.
- **Tab-Switch Enforcement:** Detects `visibilitychange` and window focus loss during active assessments.
- **Live Proctor Telemetry:** Streams `session_created`, `session_updated`, `anomaly_logged`, and `event_reviewed` events over SSE (`GET /api/live/events`) to the Reviewer Dashboard.
- **Dual Storage Adapter (`storage.js`):**
  - Uses PostgreSQL (`proctor_sessions` and `proctor_events` with `BYTEA` image storage, `FOR UPDATE` row locks, and `LEFT JOIN` session aggregation) when `DATABASE_URL` is configured.
  - Falls back to serialized per-session JSON storage under `./evidence/` for local development and tests.
- **Security & Audit Exports:** Supports optional HMAC-SHA256 reviewer authentication (`REVIEWER_PASSCODE`), sliding-window API rate limiting, and formula-escaped CSV (`csvEscape`) / JSON audit exports.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Candidate Client (React + Vite)"]
    CAM["Webcam (480x360 @ 400ms)"] --> TF["TensorFlow.js\nCOCO-SSD + PoseNet"]
    TF --> BUF["SuspicionTracker (N-in-M)"]
    TAB["Tab / Focus Guard"] --> API["REST Client"]
    BUF --> API
  end

  subgraph Backend["Express 5 Server"]
    RL["Rate Limiter"] --> ROUTES["Session & Review APIs"]
    AUTH["HMAC-SHA256 Auth"] --> ROUTES
    ROUTES --> SSE["SSE Stream (/api/live/events)"]
    ROUTES --> STORE["Storage Adapter (storage.js)"]
  end

  subgraph DB["Persistence"]
    PG["PostgreSQL (sessions + events BYTEA)"]
    FS["Local File Store (./evidence)"]
  end

  subgraph Proctor["Reviewer Dashboard"]
    LIVE["EventSource Listener"]
    AUDIT["Confirm / Dismiss / Appeal / Export"]
  end

  API --> RL
  STORE --> PG
  STORE -. "Fallback" .-> FS
  SSE --> LIVE
  AUDIT --> AUTH
```

## API Endpoints

| Method & Path | Access | Description |
| :--- | :--- | :--- |
| `GET /api/health` | Public | Health check, storage mode (`postgres` / `file`), active SSE clients |
| `GET /api/auth/status` | Public | Returns reviewer authentication status |
| `POST /api/reviewer/login` | Public | Issues signed HMAC-SHA256 token for reviewer passcode |
| `POST /api/sessions` | Candidate | Initializes or resumes an exam session |
| `PATCH /api/sessions/:sessionId` | Candidate | Updates session status (`completed` / `terminated`) and metrics |
| `POST /api/log-anomaly` | Candidate | Logs anomaly metadata and optional evidence frame |
| `GET /api/live/events` | Reviewer | Real-time SSE stream for active sessions and warnings |
| `GET /api/sessions` | Reviewer | Lists sessions with event and review counts |
| `GET /api/logs/:sessionId` | Reviewer | Fetches full session timeline and event metadata |
| `PATCH /api/logs/:sessionId/:eventId` | Mixed | Reviewer verdict (`confirmed` / `dismissed`) or student appeal (`appealed`) |
| `GET /api/logs/:sessionId/export` | Reviewer | Exports audit trail (`?format=csv` or `json`) |

## Local Development

```bash
npm install
npm run dev:full
```

- Frontend dev server: `http://localhost:5173` (`/api` proxied to `:5001`)
- Backend server: `http://localhost:5001`

### Production Build & Tests

```bash
npm run lint
npm test
npm run build
npm start
```

## Environment Variables & Deployment

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PORT` | HTTP server port | `5001` |
| `DATABASE_URL` | PostgreSQL connection string (uses `./evidence/` if omitted) | `""` |
| `REVIEWER_PASSCODE` | Enables reviewer login gate on proctor endpoints when set | `""` |
| `AUTH_SECRET` | HMAC signing secret for reviewer tokens | Random per-process |
| `CORS_ORIGIN` | Allowed CORS origin | `*` |

Includes [`Dockerfile`](./Dockerfile) and [`render.yaml`](./render.yaml) for single-service deployment with PostgreSQL.
