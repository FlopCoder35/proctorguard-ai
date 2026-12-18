import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDefaultSession, createStorage } from './storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_EVIDENCE_DIR = path.join(__dirname, 'evidence');
const DEFAULT_DIST_DIR = path.join(__dirname, 'dist');
const PORT = Number(process.env.PORT || 5001);

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const SAFE_IMAGE_FILE_RE = /^[a-zA-Z0-9_-]+\.(png|jpg)$/;
const VALID_REVIEW_STATUSES = new Set(['pending', 'confirmed', 'dismissed', 'appealed']);
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function isSafeId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

function csvEscape(value) {
  const str = String(value ?? '');
  const guarded = /^[=+\-@]/.test(str) ? `'${str}` : str;
  return `"${guarded.replaceAll('"', '""')}"`;
}

function timingSafeMatch(input, expected) {
  const a = Buffer.from(String(input || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function signReviewerToken(secret, role = 'reviewer') {
  const payload = Buffer.from(
    JSON.stringify({ role, exp: Date.now() + TOKEN_TTL_MS }),
    'utf8',
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyReviewerToken(token, secret) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!timingSafeMatch(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed?.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (typeof req.query?.token === 'string') {
    return req.query.token.trim();
  }
  return '';
}

function createRateLimiter({ windowMs = 60_000, maxRequests = 300 } = {}) {
  const hits = new Map();
  return function rateLimitMiddleware(req, res, next) {
    if (!req.path.startsWith('/api') || req.path === '/api/health') {
      return next();
    }
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const record = hits.get(key);
    if (!record || now - record.windowStart > windowMs) {
      hits.set(key, { windowStart: now, count: 1 });
      return next();
    }
    record.count += 1;
    if (record.count > maxRequests) {
      return res.status(429).json({ error: 'Too many requests, please slow down.' });
    }
    return next();
  };
}

/**
 * Create the Express application for anomaly logging, SSE live monitoring, and evidence review.
 */
export function createApp({
  evidenceDir = DEFAULT_EVIDENCE_DIR,
  distDir = DEFAULT_DIST_DIR,
  databaseUrl = process.env.DATABASE_URL || '',
  reviewerPasscode = process.env.REVIEWER_PASSCODE || '',
  requireReviewerAuth = Boolean(process.env.REVIEWER_PASSCODE),
  authSecret =
    process.env.AUTH_SECRET ||
    process.env.REVIEWER_PASSCODE ||
    crypto.randomBytes(24).toString('hex'),
  corsOrigin = process.env.CORS_ORIGIN || '*',
  rateLimitMax = 300,
} = {}) {
  const app = express();
  const storage = createStorage({ evidenceDir, databaseUrl, safeIdRe: SAFE_ID_RE });
  const liveClients = new Set();
  const effectivePasscode = reviewerPasscode;

  function broadcastLiveEvent(eventType, payload) {
    const serialized = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of liveClients) {
      try {
        clientRes.write(serialized);
      } catch {
        liveClients.delete(clientRes);
      }
    }
  }

  function requireReviewer(req, res, next) {
    if (!requireReviewerAuth) return next();
    const decoded = verifyReviewerToken(extractToken(req), authSecret);
    if (!decoded) {
      return res.status(401).json({ error: 'Reviewer authentication required' });
    }
    req.reviewer = decoded;
    return next();
  }

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    return next();
  });

  app.use(createRateLimiter({ maxRequests: rateLimitMax }));
  app.use(express.json({ limit: '12mb' }));
  app.use(express.urlencoded({ extended: true, limit: '12mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'proctoring-evidence-api',
      storageMode: storage.mode,
      authRequired: requireReviewerAuth,
      activeLiveClients: liveClients.size,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/auth/status', (req, res) => {
    const decoded = verifyReviewerToken(extractToken(req), authSecret);
    res.json({
      authRequired: requireReviewerAuth,
      authenticated: !requireReviewerAuth || Boolean(decoded),
      storageMode: storage.mode,
    });
  });

  app.post('/api/reviewer/login', (req, res) => {
    if (!effectivePasscode) {
      return res.status(400).json({ error: 'Reviewer passcode is not configured on this server' });
    }
    const passcode = req.body?.passcode;
    if (!timingSafeMatch(passcode, effectivePasscode)) {
      return res.status(401).json({ error: 'Invalid reviewer passcode' });
    }
    const token = signReviewerToken(authSecret);
    return res.json({ success: true, token, expiresInMs: TOKEN_TTL_MS });
  });

  app.get('/api/live/events', requireReviewer, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(
      `event: connected\ndata: ${JSON.stringify({
        storageMode: storage.mode,
        timestamp: new Date().toISOString(),
      })}\n\n`,
    );

    liveClients.add(res);
    const keepalive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 25_000);
    keepalive.unref?.();

    req.on('close', () => {
      clearInterval(keepalive);
      liveClients.delete(res);
    });
  });

  app.post('/api/sessions', async (req, res) => {
    try {
      const requestedId = req.body?.sessionId;
      const sessionId = isSafeId(requestedId)
        ? requestedId
        : `session_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

      const saved = await storage.upsertSession(sessionId, existing =>
        existing
          ? {
              ...existing,
              studentName: req.body?.studentName?.trim() || existing.studentName,
              rollNo: req.body?.rollNo?.trim() ?? existing.rollNo,
              examTitle: req.body?.examTitle?.trim() || existing.examTitle,
              examMode: req.body?.examMode || existing.examMode,
              consentGiven: req.body?.consentGiven ?? existing.consentGiven,
              saveFramesAllowed: req.body?.saveFramesAllowed ?? existing.saveFramesAllowed,
            }
          : buildDefaultSession(sessionId, req.body),
      );

      broadcastLiveEvent('session_created', {
        sessionId: saved.sessionId,
        studentName: saved.studentName,
        examTitle: saved.examTitle,
        status: saved.status,
      });

      return res.status(201).json({ success: true, session: saved });
    } catch (error) {
      console.error('Failed to create session:', error);
      return res.status(500).json({ error: 'Failed to initialize session' });
    }
  });

  app.patch('/api/sessions/:sessionId', async (req, res) => {
    const { sessionId } = req.params;
    if (!isSafeId(sessionId)) {
      return res.status(400).json({ error: 'Invalid sessionId' });
    }

    try {
      const updated = await storage.upsertSession(sessionId, existing => {
        const base = existing || buildDefaultSession(sessionId, req.body);
        const nextStatus = ['active', 'completed', 'terminated'].includes(req.body?.status)
          ? req.body.status
          : base.status;

        return {
          ...base,
          status: nextStatus,
          endedAt:
            req.body?.endedAt ||
            base.endedAt ||
            (nextStatus !== 'active' ? new Date().toISOString() : null),
          terminationReason: req.body?.terminationReason ?? base.terminationReason,
          warningCount:
            typeof req.body?.warningCount === 'number' ? req.body.warningCount : base.warningCount,
          metricsSummary: req.body?.metricsSummary ?? base.metricsSummary,
          examSubmission: req.body?.examSubmission ?? base.examSubmission,
        };
      });

      broadcastLiveEvent('session_updated', {
        sessionId: updated.sessionId,
        studentName: updated.studentName,
        status: updated.status,
        warningCount: updated.warningCount,
      });

      return res.json({ success: true, session: updated });
    } catch (error) {
      console.error('Failed to update session:', error);
      return res.status(500).json({ error: 'Failed to update session' });
    }
  });

  app.get('/api/sessions', requireReviewer, async (_req, res) => {
    try {
      const sessions = await storage.listSessions();
      return res.json({ sessions, storageMode: storage.mode });
    } catch (error) {
      console.error('Failed to list sessions:', error);
      return res.status(500).json({ error: 'Failed to list sessions' });
    }
  });

  async function handleLogAnomaly(req, res) {
    const body = req.body || {};
    const requestedSessionId = body.sessionId;
    const sessionId = isSafeId(requestedSessionId) ? requestedSessionId : 'default_session';

    if (requestedSessionId !== undefined && !isSafeId(requestedSessionId)) {
      return res.status(400).json({ error: 'Invalid sessionId' });
    }

    const anomalyTypes = Array.isArray(body.anomalyTypes)
      ? body.anomalyTypes.map(item => String(item)).filter(Boolean)
      : body.primaryAnomaly
        ? [String(body.primaryAnomaly)]
        : ['Snapshot Capture'];

    let imageExt = null;
    let imageMime = null;
    let imageBuffer = null;

    if (typeof body.imageData === 'string' && body.imageData.length > 0) {
      const matches = body.imageData.match(/^data:image\/(png|jpeg);base64,(.+)$/);
      if (!matches) {
        return res.status(400).json({ error: 'Invalid image data format' });
      }
      imageExt = matches[1] === 'jpeg' ? 'jpg' : matches[1];
      imageMime = matches[1] === 'jpeg' ? 'image/jpeg' : 'image/png';
      imageBuffer = Buffer.from(matches[2], 'base64');
    } else if (req.path === '/api/save-frame') {
      return res.status(400).json({ error: 'No image data provided' });
    }

    try {
      const eventId = `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const imageFilename = imageBuffer && imageExt ? `${eventId}.${imageExt}` : null;
      const event = {
        id: eventId,
        timestamp: body.timestamp || new Date().toISOString(),
        anomalyTypes,
        primaryAnomaly: body.primaryAnomaly || anomalyTypes[0],
        warningNumber: typeof body.warningNumber === 'number' ? body.warningNumber : 1,
        severity: body.severity || 'warning',
        inferenceMs: typeof body.inferenceMs === 'number' ? Math.round(body.inferenceMs) : null,
        detectionSnapshot: body.detectionSnapshot || null,
        note: typeof body.note === 'string' ? body.note : '',
        imageFilename,
        imageUrl: imageFilename ? `/api/evidence/${sessionId}/${imageFilename}` : null,
        reviewStatus: 'pending',
        reviewerNote: '',
        studentAppealNote: '',
        reviewedAt: null,
      };

      const saved = await storage.appendEvent(sessionId, body, event, imageBuffer, imageMime);

      broadcastLiveEvent('anomaly_logged', {
        sessionId,
        studentName: saved.session.studentName,
        primaryAnomaly: saved.event.primaryAnomaly,
        warningNumber: saved.event.warningNumber,
        severity: saved.event.severity,
        timestamp: saved.event.timestamp,
      });

      return res.status(201).json({
        success: true,
        filename: imageFilename,
        event: saved.event,
      });
    } catch (error) {
      console.error('Error logging anomaly:', error);
      return res.status(500).json({ error: 'Failed to log anomaly' });
    }
  }

  app.post('/api/log-anomaly', handleLogAnomaly);
  app.post('/api/save-frame', handleLogAnomaly);

  app.get('/api/logs/:sessionId', requireReviewer, async (req, res) => {
    const { sessionId } = req.params;
    if (!isSafeId(sessionId)) {
      return res.status(400).json({ error: 'Invalid sessionId' });
    }

    try {
      const session = await storage.getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }
      return res.json({ session });
    } catch (error) {
      console.error('Failed to read session logs:', error);
      return res.status(500).json({ error: 'Failed to read session logs' });
    }
  });

  app.patch('/api/logs/:sessionId/:eventId', async (req, res) => {
    const { sessionId, eventId } = req.params;
    if (!isSafeId(sessionId) || !isSafeId(eventId)) {
      return res.status(400).json({ error: 'Invalid sessionId or eventId' });
    }

    const { reviewStatus, reviewerNote, studentAppealNote } = req.body || {};
    if (reviewStatus !== undefined && !VALID_REVIEW_STATUSES.has(reviewStatus)) {
      return res.status(400).json({ error: 'Invalid reviewStatus' });
    }

    // Reviewer verdicts (confirmed/dismissed) require auth when enabled; student appeals remain accessible.
    if (requireReviewerAuth && reviewStatus !== 'appealed') {
      const decoded = verifyReviewerToken(extractToken(req), authSecret);
      if (!decoded) {
        return res.status(401).json({ error: 'Reviewer authentication required for verdict updates' });
      }
    }

    try {
      const outcome = await storage.updateEventReview(sessionId, eventId, {
        reviewStatus,
        reviewerNote,
        studentAppealNote,
      });

      if (outcome.status === 'no_session') {
        return res.status(404).json({ error: 'Session not found' });
      }
      if (outcome.status === 'no_event') {
        return res.status(404).json({ error: 'Event not found' });
      }

      broadcastLiveEvent('event_reviewed', {
        sessionId,
        eventId,
        reviewStatus: outcome.event.reviewStatus,
      });

      return res.json({ success: true, event: outcome.event });
    } catch (error) {
      console.error('Failed to update event review:', error);
      return res.status(500).json({ error: 'Failed to update event review' });
    }
  });

  app.get('/api/logs/:sessionId/export', requireReviewer, async (req, res) => {
    const { sessionId } = req.params;
    if (!isSafeId(sessionId)) {
      return res.status(400).json({ error: 'Invalid sessionId' });
    }

    try {
      const session = await storage.getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const format = String(req.query.format || 'json').toLowerCase();
      if (format === 'csv') {
        const headers = [
          'Session ID',
          'Student Name',
          'Roll No',
          'Exam Title',
          'Event ID',
          'Timestamp',
          'Warning #',
          'Primary Anomaly',
          'All Anomalies',
          'Inference (ms)',
          'Review Status',
          'Reviewer Note',
          'Student Appeal Note',
          'Evidence File',
        ];
        const rows = session.events.map(ev => [
          session.sessionId,
          session.studentName,
          session.rollNo,
          session.examTitle,
          ev.id,
          ev.timestamp,
          ev.warningNumber,
          ev.primaryAnomaly,
          (ev.anomalyTypes || []).join(' | '),
          ev.inferenceMs ?? '',
          ev.reviewStatus,
          ev.reviewerNote || '',
          ev.studentAppealNote || '',
          ev.imageFilename || '',
        ]);
        const csvBody = [headers, ...rows].map(row => row.map(csvEscape).join(',')).join('\r\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${sessionId}_proctoring_audit.csv"`,
        );
        return res.send(csvBody);
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${sessionId}_proctoring_audit.json"`,
      );
      return res.send(JSON.stringify(session, null, 2));
    } catch (error) {
      console.error('Failed to export session logs:', error);
      return res.status(500).json({ error: 'Failed to export session logs' });
    }
  });

  app.get('/api/evidence/:sessionId/:filename', async (req, res) => {
    const { sessionId, filename } = req.params;
    if (!isSafeId(sessionId) || !SAFE_IMAGE_FILE_RE.test(filename)) {
      return res.status(400).json({ error: 'Invalid evidence path' });
    }

    try {
      const image = await storage.getEvidenceImage(sessionId, filename);
      if (!image) {
        return res.status(404).json({ error: 'Evidence file not found' });
      }
      if (image.filePath) {
        return res.sendFile(image.filePath);
      }
      res.setHeader('Content-Type', image.mimeType);
      return res.send(image.buffer);
    } catch (error) {
      console.error('Failed to read evidence image:', error);
      return res.status(500).json({ error: 'Failed to load evidence image' });
    }
  });

  // Serve built frontend bundle when running in production (`npm start`)
  app.use(express.static(distDir));
  app.use(async (req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) {
      return next();
    }
    const indexPath = path.join(distDir, 'index.html');
    try {
      await fs.access(indexPath);
      return res.sendFile(indexPath);
    } catch {
      return next();
    }
  });

  app.locals.storage = storage;
  app.locals.close = async () => {
    for (const clientRes of liveClients) {
      clientRes.end?.();
    }
    liveClients.clear();
    await storage.close();
  };

  return app;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

async function initStorageWithRetry(storage, maxAttempts = 5, delayMs = 2000) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await storage.init();
      return;
    } catch (error) {
      if (attempt === maxAttempts) throw error;
      console.warn(`Storage init attempt ${attempt} failed (${error.message}); retrying in ${delayMs}ms...`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

if (isMainModule) {
  const app = createApp();
  initStorageWithRetry(app.locals.storage)
    .then(() => {
      app.listen(PORT, () => {
        console.log(
          `Proctoring server running on http://localhost:${PORT} (storage: ${app.locals.storage.mode})`,
        );
      });
    })
    .catch(error => {
      console.error('Failed to initialize storage:', error);
      process.exit(1);
    });
}
