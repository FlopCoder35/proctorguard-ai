import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';

export function buildDefaultSession(sessionId, body = {}) {
  return {
    sessionId,
    studentName:
      typeof body.studentName === 'string' && body.studentName.trim()
        ? body.studentName.trim()
        : 'Anonymous Candidate',
    rollNo: typeof body.rollNo === 'string' ? body.rollNo.trim() : '',
    examTitle:
      typeof body.examTitle === 'string' && body.examTitle.trim()
        ? body.examTitle.trim()
        : 'Remote Proctored Assessment',
    examMode: body.examMode === 'google-form' ? 'google-form' : 'built-in',
    consentGiven: Boolean(body.consentGiven),
    saveFramesAllowed: body.saveFramesAllowed !== false,
    startedAt: body.startedAt || new Date().toISOString(),
    endedAt: null,
    status: 'active',
    terminationReason: null,
    warningCount: 0,
    metricsSummary: null,
    examSubmission: null,
    events: [],
  };
}

function summarizeSession(session, events = session.events || []) {
  return {
    sessionId: session.sessionId,
    studentName: session.studentName,
    rollNo: session.rollNo,
    examTitle: session.examTitle,
    examMode: session.examMode,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    status: session.status,
    terminationReason: session.terminationReason,
    warningCount: session.warningCount ?? events.length,
    eventCount: events.length,
    pendingReviews: events.filter(ev => ev.reviewStatus === 'pending').length,
    appealedCount: events.filter(ev => ev.reviewStatus === 'appealed').length,
    metricsSummary: session.metricsSummary,
  };
}

function createFileStorage({ evidenceDir, safeIdRe }) {
  const sessionQueues = new Map();

  function runSerialized(sessionId, task) {
    const previous = sessionQueues.get(sessionId) || Promise.resolve();
    const next = previous.then(task, task);
    const cleanup = next.finally(() => {
      if (sessionQueues.get(sessionId) === cleanup) {
        sessionQueues.delete(sessionId);
      }
    });
    sessionQueues.set(sessionId, cleanup);
    return next;
  }

  function getSessionDir(sessionId) {
    return path.join(evidenceDir, sessionId);
  }

  function getSessionFile(sessionId) {
    return path.join(getSessionDir(sessionId), 'session.json');
  }

  async function readSessionFile(sessionId) {
    try {
      const raw = await fs.readFile(getSessionFile(sessionId), 'utf8');
      return JSON.parse(raw);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function writeSessionFile(session) {
    const sessionDir = getSessionDir(session.sessionId);
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(getSessionFile(session.sessionId), JSON.stringify(session, null, 2), 'utf8');
  }

  return {
    mode: 'file',

    async init() {
      await fs.mkdir(evidenceDir, { recursive: true });
    },

    async upsertSession(sessionId, updater) {
      return runSerialized(sessionId, async () => {
        const existing = await readSessionFile(sessionId);
        const nextSession = updater(existing);
        await writeSessionFile(nextSession);
        return nextSession;
      });
    },

    async listSessions() {
      await fs.mkdir(evidenceDir, { recursive: true });
      const entries = await fs.readdir(evidenceDir, { withFileTypes: true });
      const sessions = [];

      for (const entry of entries) {
        if (!entry.isDirectory() || !safeIdRe.test(entry.name)) continue;
        const session = await readSessionFile(entry.name);
        if (!session) continue;
        sessions.push(summarizeSession(session));
      }

      sessions.sort((a, b) => new Date(b.startedAt || 0) - new Date(a.startedAt || 0));
      return sessions;
    },

    async getSession(sessionId) {
      return readSessionFile(sessionId);
    },

    async appendEvent(sessionId, body, event, imageBuffer) {
      return runSerialized(sessionId, async () => {
        const session = (await readSessionFile(sessionId)) || buildDefaultSession(sessionId, body);
        if (imageBuffer && event.imageFilename) {
          await fs.mkdir(getSessionDir(sessionId), { recursive: true });
          await fs.writeFile(path.join(getSessionDir(sessionId), event.imageFilename), imageBuffer);
        }
        session.events.push(event);
        session.warningCount =
          typeof body.warningNumber === 'number'
            ? Math.max(session.warningCount || 0, body.warningNumber)
            : session.events.length;
        await writeSessionFile(session);
        return { session, event };
      });
    },

    async updateEventReview(sessionId, eventId, update) {
      return runSerialized(sessionId, async () => {
        const session = await readSessionFile(sessionId);
        if (!session) return { status: 'no_session' };
        const target = session.events.find(ev => ev.id === eventId);
        if (!target) return { status: 'no_event' };

        if (update.reviewStatus !== undefined) target.reviewStatus = update.reviewStatus;
        if (typeof update.reviewerNote === 'string') target.reviewerNote = update.reviewerNote;
        if (typeof update.studentAppealNote === 'string') {
          target.studentAppealNote = update.studentAppealNote;
        }
        target.reviewedAt = new Date().toISOString();

        await writeSessionFile(session);
        return { status: 'ok', event: target };
      });
    },

    async getEvidenceImage(sessionId, filename) {
      const filePath = path.join(getSessionDir(sessionId), filename);
      try {
        await fs.access(filePath);
        return { filePath };
      } catch {
        return null;
      }
    },

    async close() {},
  };
}

function mapSessionRow(row, events = []) {
  return {
    sessionId: row.session_id,
    studentName: row.student_name,
    rollNo: row.roll_no || '',
    examTitle: row.exam_title,
    examMode: row.exam_mode,
    consentGiven: Boolean(row.consent_given),
    saveFramesAllowed: Boolean(row.save_frames_allowed),
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
    status: row.status,
    terminationReason: row.termination_reason,
    warningCount: Number(row.warning_count || 0),
    metricsSummary: row.metrics_summary || null,
    examSubmission: row.exam_submission || null,
    events,
  };
}

function mapEventRow(row) {
  return {
    id: row.id,
    timestamp: row.timestamp ? new Date(row.timestamp).toISOString() : null,
    anomalyTypes: Array.isArray(row.anomaly_types) ? row.anomaly_types : [],
    primaryAnomaly: row.primary_anomaly,
    warningNumber: Number(row.warning_number || 1),
    severity: row.severity || 'warning',
    inferenceMs: row.inference_ms === null || row.inference_ms === undefined ? null : Number(row.inference_ms),
    detectionSnapshot: row.detection_snapshot || null,
    note: row.note || '',
    imageFilename: row.image_filename || null,
    imageUrl: row.image_filename ? `/api/evidence/${row.session_id}/${row.image_filename}` : null,
    reviewStatus: row.review_status || 'pending',
    reviewerNote: row.reviewer_note || '',
    studentAppealNote: row.student_appeal_note || '',
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
  };
}

function shouldUseSsl(databaseUrl) {
  if (process.env.PGSSLMODE === 'disable') return false;
  return !/localhost|127\.0\.0\.1/.test(databaseUrl);
}

function createPostgresStorage({ databaseUrl }) {
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: shouldUseSsl(databaseUrl) ? { rejectUnauthorized: false } : false,
  });

  let initialized = false;
  let initPromise = null;

  async function ensureInit() {
    if (initialized) return;
    if (!initPromise) {
      initPromise = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS proctor_sessions (
            session_id TEXT PRIMARY KEY,
            student_name TEXT NOT NULL,
            roll_no TEXT NOT NULL DEFAULT '',
            exam_title TEXT NOT NULL,
            exam_mode TEXT NOT NULL DEFAULT 'built-in',
            consent_given BOOLEAN NOT NULL DEFAULT FALSE,
            save_frames_allowed BOOLEAN NOT NULL DEFAULT TRUE,
            started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            ended_at TIMESTAMPTZ NULL,
            status TEXT NOT NULL DEFAULT 'active',
            termination_reason TEXT NULL,
            warning_count INTEGER NOT NULL DEFAULT 0,
            metrics_summary JSONB NULL,
            exam_submission JSONB NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS proctor_events (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES proctor_sessions(session_id) ON DELETE CASCADE,
            timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            anomaly_types JSONB NOT NULL DEFAULT '[]'::jsonb,
            primary_anomaly TEXT NOT NULL,
            warning_number INTEGER NOT NULL DEFAULT 1,
            severity TEXT NOT NULL DEFAULT 'warning',
            inference_ms INTEGER NULL,
            detection_snapshot JSONB NULL,
            note TEXT NOT NULL DEFAULT '',
            image_filename TEXT NULL,
            image_mime TEXT NULL,
            image_data BYTEA NULL,
            review_status TEXT NOT NULL DEFAULT 'pending',
            reviewer_note TEXT NOT NULL DEFAULT '',
            student_appeal_note TEXT NOT NULL DEFAULT '',
            reviewed_at TIMESTAMPTZ NULL
          );
        `);
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_proctor_events_session_ts
          ON proctor_events (session_id, timestamp ASC);
        `);
        initialized = true;
      })().catch(error => {
        initPromise = null;
        throw error;
      });
    }
    await initPromise;
  }

  async function saveSessionRow(client, session) {
    await client.query(
      `
        INSERT INTO proctor_sessions (
          session_id, student_name, roll_no, exam_title, exam_mode,
          consent_given, save_frames_allowed, started_at, ended_at,
          status, termination_reason, warning_count, metrics_summary,
          exam_submission, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
        ON CONFLICT (session_id) DO UPDATE SET
          student_name = EXCLUDED.student_name,
          roll_no = EXCLUDED.roll_no,
          exam_title = EXCLUDED.exam_title,
          exam_mode = EXCLUDED.exam_mode,
          consent_given = EXCLUDED.consent_given,
          save_frames_allowed = EXCLUDED.save_frames_allowed,
          ended_at = EXCLUDED.ended_at,
          status = EXCLUDED.status,
          termination_reason = EXCLUDED.termination_reason,
          warning_count = EXCLUDED.warning_count,
          metrics_summary = EXCLUDED.metrics_summary,
          exam_submission = EXCLUDED.exam_submission,
          updated_at = NOW();
      `,
      [
        session.sessionId,
        session.studentName,
        session.rollNo || '',
        session.examTitle,
        session.examMode || 'built-in',
        Boolean(session.consentGiven),
        session.saveFramesAllowed !== false,
        session.startedAt || new Date().toISOString(),
        session.endedAt || null,
        session.status || 'active',
        session.terminationReason || null,
        Number(session.warningCount || 0),
        session.metricsSummary ? JSON.stringify(session.metricsSummary) : null,
        session.examSubmission ? JSON.stringify(session.examSubmission) : null,
      ],
    );
  }

  return {
    mode: 'postgres',

    async init() {
      await ensureInit();
    },

    async upsertSession(sessionId, updater) {
      await ensureInit();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          'SELECT * FROM proctor_sessions WHERE session_id = $1 FOR UPDATE',
          [sessionId],
        );
        const existing = rows[0] ? mapSessionRow(rows[0]) : null;
        const nextSession = updater(existing);
        await saveSessionRow(client, nextSession);
        await client.query('COMMIT');
        return nextSession;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async listSessions() {
      await ensureInit();
      const { rows } = await pool.query(`
        SELECT
          s.session_id,
          s.student_name,
          s.roll_no,
          s.exam_title,
          s.exam_mode,
          s.started_at,
          s.ended_at,
          s.status,
          s.termination_reason,
          s.warning_count,
          s.metrics_summary,
          COUNT(e.id)::int AS event_count,
          COUNT(e.id) FILTER (WHERE e.review_status = 'pending')::int AS pending_reviews,
          COUNT(e.id) FILTER (WHERE e.review_status = 'appealed')::int AS appealed_count
        FROM proctor_sessions s
        LEFT JOIN proctor_events e ON e.session_id = s.session_id
        GROUP BY s.session_id
        ORDER BY s.started_at DESC;
      `);

      return rows.map(row => ({
        sessionId: row.session_id,
        studentName: row.student_name,
        rollNo: row.roll_no || '',
        examTitle: row.exam_title,
        examMode: row.exam_mode,
        startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
        endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
        status: row.status,
        terminationReason: row.termination_reason,
        warningCount: Math.max(Number(row.warning_count || 0), Number(row.event_count || 0)),
        eventCount: Number(row.event_count || 0),
        pendingReviews: Number(row.pending_reviews || 0),
        appealedCount: Number(row.appealed_count || 0),
        metricsSummary: row.metrics_summary || null,
      }));
    },

    async getSession(sessionId) {
      await ensureInit();
      const sessionRes = await pool.query(
        'SELECT * FROM proctor_sessions WHERE session_id = $1',
        [sessionId],
      );
      if (sessionRes.rows.length === 0) return null;

      const eventsRes = await pool.query(
        `
          SELECT
            id, session_id, timestamp, anomaly_types, primary_anomaly,
            warning_number, severity, inference_ms, detection_snapshot,
            note, image_filename, review_status, reviewer_note,
            student_appeal_note, reviewed_at
          FROM proctor_events
          WHERE session_id = $1
          ORDER BY timestamp ASC;
        `,
        [sessionId],
      );

      return mapSessionRow(sessionRes.rows[0], eventsRes.rows.map(mapEventRow));
    },

    async appendEvent(sessionId, body, event, imageBuffer, imageMime) {
      await ensureInit();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          'SELECT * FROM proctor_sessions WHERE session_id = $1 FOR UPDATE',
          [sessionId],
        );
        const existing = rows[0] ? mapSessionRow(rows[0]) : buildDefaultSession(sessionId, body);
        const countRes = await client.query(
          'SELECT COUNT(*)::int AS cnt FROM proctor_events WHERE session_id = $1',
          [sessionId],
        );
        const nextCount = Number(countRes.rows[0]?.cnt || 0) + 1;
        existing.warningCount =
          typeof body.warningNumber === 'number'
            ? Math.max(existing.warningCount || 0, body.warningNumber)
            : Math.max(existing.warningCount || 0, nextCount);
        await saveSessionRow(client, existing);

        await client.query(
          `
            INSERT INTO proctor_events (
              id, session_id, timestamp, anomaly_types, primary_anomaly,
              warning_number, severity, inference_ms, detection_snapshot,
              note, image_filename, image_mime, image_data,
              review_status, reviewer_note, student_appeal_note, reviewed_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17);
          `,
          [
            event.id,
            sessionId,
            event.timestamp,
            JSON.stringify(event.anomalyTypes || []),
            event.primaryAnomaly,
            event.warningNumber,
            event.severity,
            event.inferenceMs,
            event.detectionSnapshot ? JSON.stringify(event.detectionSnapshot) : null,
            event.note || '',
            event.imageFilename,
            imageMime || null,
            imageBuffer || null,
            event.reviewStatus,
            event.reviewerNote || '',
            event.studentAppealNote || '',
            event.reviewedAt || null,
          ],
        );

        await client.query('COMMIT');
        return { session: existing, event };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async updateEventReview(sessionId, eventId, update) {
      await ensureInit();
      const sessionCheck = await pool.query(
        'SELECT 1 FROM proctor_sessions WHERE session_id = $1',
        [sessionId],
      );
      if (sessionCheck.rows.length === 0) return { status: 'no_session' };

      const existingRes = await pool.query(
        'SELECT * FROM proctor_events WHERE session_id = $1 AND id = $2',
        [sessionId, eventId],
      );
      if (existingRes.rows.length === 0) return { status: 'no_event' };

      const current = existingRes.rows[0];
      const nextStatus = update.reviewStatus !== undefined ? update.reviewStatus : current.review_status;
      const nextReviewerNote =
        typeof update.reviewerNote === 'string' ? update.reviewerNote : current.reviewer_note;
      const nextAppealNote =
        typeof update.studentAppealNote === 'string'
          ? update.studentAppealNote
          : current.student_appeal_note;

      const updatedRes = await pool.query(
        `
          UPDATE proctor_events
          SET review_status = $1, reviewer_note = $2, student_appeal_note = $3, reviewed_at = NOW()
          WHERE session_id = $4 AND id = $5
          RETURNING
            id, session_id, timestamp, anomaly_types, primary_anomaly,
            warning_number, severity, inference_ms, detection_snapshot,
            note, image_filename, review_status, reviewer_note,
            student_appeal_note, reviewed_at;
        `,
        [nextStatus, nextReviewerNote, nextAppealNote, sessionId, eventId],
      );

      return { status: 'ok', event: mapEventRow(updatedRes.rows[0]) };
    },

    async getEvidenceImage(sessionId, filename) {
      await ensureInit();
      const { rows } = await pool.query(
        `
          SELECT image_data, image_mime
          FROM proctor_events
          WHERE session_id = $1 AND image_filename = $2
          LIMIT 1;
        `,
        [sessionId, filename],
      );
      if (!rows[0] || !rows[0].image_data) return null;
      return {
        buffer: rows[0].image_data,
        mimeType: rows[0].image_mime || (filename.endsWith('.png') ? 'image/png' : 'image/jpeg'),
      };
    },

    async close() {
      await pool.end();
    },
  };
}

export function createStorage({ evidenceDir, databaseUrl, safeIdRe }) {
  if (databaseUrl && String(databaseUrl).trim()) {
    return createPostgresStorage({ databaseUrl: String(databaseUrl).trim() });
  }
  return createFileStorage({ evidenceDir, safeIdRe });
}
