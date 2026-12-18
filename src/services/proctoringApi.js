const LOCAL_STORAGE_KEY = 'proctoring_sessions_v1';
const REVIEWER_TOKEN_KEY = 'proctor_reviewer_token_v1';

export function getReviewerToken() {
  try {
    return window.sessionStorage.getItem(REVIEWER_TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setReviewerToken(token) {
  try {
    if (token) {
      window.sessionStorage.setItem(REVIEWER_TOKEN_KEY, token);
    } else {
      window.sessionStorage.removeItem(REVIEWER_TOKEN_KEY);
    }
  } catch {
    // Ignore storage access errors
  }
}

function getAuthHeaders() {
  const token = getReviewerToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function readLocalSessionsMap() {
  try {
    const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeLocalSessionsMap(map) {
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota errors if localStorage is full
  }
}

function upsertLocalSession(session) {
  if (!session?.sessionId) return;
  const map = readLocalSessionsMap();
  map[session.sessionId] = session;
  writeLocalSessionsMap(map);
}

export async function checkServerHealth() {
  try {
    const res = await fetch('/api/health', { method: 'GET' });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.ok);
  } catch {
    return false;
  }
}

export async function fetchAuthStatus() {
  try {
    const res = await fetch('/api/auth/status', { headers: getAuthHeaders() });
    if (!res.ok) throw new Error('Auth check failed');
    return await res.json();
  } catch {
    return { authRequired: false, authenticated: true, storageMode: 'local' };
  }
}

export async function loginReviewer(passcode) {
  const res = await fetch('/api/reviewer/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) {
    throw new Error(data?.error || 'Invalid reviewer passcode');
  }
  setReviewerToken(data.token);
  return data.token;
}

export function getExportCsvUrl(sessionId) {
  const token = getReviewerToken();
  const base = `/api/logs/${encodeURIComponent(sessionId)}/export?format=csv`;
  return token ? `${base}&token=${encodeURIComponent(token)}` : base;
}

export function subscribeLiveEvents({ onEvent, onStatusChange }) {
  if (typeof window === 'undefined' || typeof window.EventSource !== 'function') {
    onStatusChange?.('unsupported');
    return () => {};
  }

  const token = getReviewerToken();
  const url = token ? `/api/live/events?token=${encodeURIComponent(token)}` : '/api/live/events';
  const source = new window.EventSource(url);

  const eventNames = ['connected', 'session_created', 'session_updated', 'anomaly_logged', 'event_reviewed'];
  const listeners = eventNames.map(name => {
    const handler = msg => {
      try {
        const data = JSON.parse(msg.data);
        if (name === 'connected') {
          onStatusChange?.('connected', data);
        } else {
          onEvent?.(name, data);
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };
    source.addEventListener(name, handler);
    return [name, handler];
  });

  source.onopen = () => onStatusChange?.('connected');
  source.onerror = () => onStatusChange?.('reconnecting');

  return () => {
    for (const [name, handler] of listeners) {
      source.removeEventListener(name, handler);
    }
    source.close();
  };
}

export async function createSession(payload) {
  const fallbackSession = {
    ...payload,
    startedAt: payload.startedAt || new Date().toISOString(),
    endedAt: null,
    status: 'active',
    terminationReason: null,
    warningCount: 0,
    metricsSummary: null,
    examSubmission: null,
    events: [],
    localOnly: true,
  };

  try {
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error('Server rejected session creation');
    const data = await res.json();
    upsertLocalSession({ ...data.session, localOnly: false });
    return { session: data.session, synced: true };
  } catch {
    upsertLocalSession(fallbackSession);
    return { session: fallbackSession, synced: false };
  }
}

export async function updateSession(sessionId, patch) {
  const map = readLocalSessionsMap();
  const localCurrent = map[sessionId] || { sessionId, events: [] };
  const mergedLocal = {
    ...localCurrent,
    ...patch,
    endedAt:
      patch.endedAt ||
      localCurrent.endedAt ||
      (patch.status && patch.status !== 'active' ? new Date().toISOString() : null),
  };
  upsertLocalSession(mergedLocal);

  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error('Failed to update session');
    const data = await res.json();
    upsertLocalSession({ ...data.session, localOnly: false });
    return { session: data.session, synced: true };
  } catch {
    return { session: mergedLocal, synced: false };
  }
}

export async function logAnomaly(payload) {
  try {
    const res = await fetch('/api/log-anomaly', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error('Failed to log anomaly');
    const data = await res.json();

    const map = readLocalSessionsMap();
    const existing = map[payload.sessionId];
    if (existing) {
      existing.events = [...(existing.events || []), data.event];
      existing.warningCount = Math.max(existing.warningCount || 0, data.event.warningNumber || 0);
      upsertLocalSession(existing);
    }

    return { event: data.event, synced: true };
  } catch {
    const localEvent = {
      id: `local_evt_${Date.now()}`,
      timestamp: payload.timestamp || new Date().toISOString(),
      anomalyTypes: payload.anomalyTypes || ['Anomaly Detected'],
      primaryAnomaly: payload.primaryAnomaly || payload.anomalyTypes?.[0] || 'Anomaly Detected',
      warningNumber: payload.warningNumber ?? 1,
      severity: payload.severity || 'warning',
      inferenceMs: payload.inferenceMs ?? null,
      detectionSnapshot: payload.detectionSnapshot || null,
      note: payload.note || '',
      imageFilename: null,
      imageUrl: payload.imageData || null,
      reviewStatus: 'pending',
      reviewerNote: '',
      studentAppealNote: '',
      reviewedAt: null,
    };

    const map = readLocalSessionsMap();
    const existing = map[payload.sessionId] || {
      sessionId: payload.sessionId,
      studentName: payload.studentName || 'Candidate',
      rollNo: payload.rollNo || '',
      examTitle: payload.examTitle || 'Remote Proctored Assessment',
      startedAt: new Date().toISOString(),
      status: 'active',
      events: [],
      localOnly: true,
    };
    existing.events = [...(existing.events || []), localEvent];
    existing.warningCount = Math.max(existing.warningCount || 0, localEvent.warningNumber);
    upsertLocalSession(existing);

    return { event: localEvent, synced: false };
  }
}

export async function fetchSessions() {
  const localMap = readLocalSessionsMap();

  try {
    const res = await fetch('/api/sessions', { headers: getAuthHeaders() });
    if (res.status === 401) {
      return { sessions: [], synced: true, authRequired: true, storageMode: 'unknown' };
    }
    if (!res.ok) throw new Error('Failed to load sessions');
    const data = await res.json();
    const serverSessions = Array.isArray(data.sessions) ? data.sessions : [];
    const seenIds = new Set(serverSessions.map(s => s.sessionId));

    const localOnlySummaries = Object.values(localMap)
      .filter(s => s?.sessionId && !seenIds.has(s.sessionId))
      .map(s => {
        const events = Array.isArray(s.events) ? s.events : [];
        return {
          sessionId: s.sessionId,
          studentName: s.studentName,
          rollNo: s.rollNo,
          examTitle: s.examTitle,
          examMode: s.examMode,
          startedAt: s.startedAt,
          endedAt: s.endedAt,
          status: s.status,
          terminationReason: s.terminationReason,
          warningCount: s.warningCount ?? events.length,
          eventCount: events.length,
          pendingReviews: events.filter(ev => ev.reviewStatus === 'pending').length,
          appealedCount: events.filter(ev => ev.reviewStatus === 'appealed').length,
          metricsSummary: s.metricsSummary,
          localOnly: true,
        };
      });

    const combined = [...serverSessions, ...localOnlySummaries];
    combined.sort((a, b) => new Date(b.startedAt || 0) - new Date(a.startedAt || 0));
    return {
      sessions: combined,
      synced: true,
      authRequired: false,
      storageMode: data.storageMode || 'file',
    };
  } catch {
    const fallback = Object.values(localMap).map(s => {
      const events = Array.isArray(s.events) ? s.events : [];
      return {
        sessionId: s.sessionId,
        studentName: s.studentName,
        rollNo: s.rollNo,
        examTitle: s.examTitle,
        examMode: s.examMode,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        status: s.status,
        terminationReason: s.terminationReason,
        warningCount: s.warningCount ?? events.length,
        eventCount: events.length,
        pendingReviews: events.filter(ev => ev.reviewStatus === 'pending').length,
        appealedCount: events.filter(ev => ev.reviewStatus === 'appealed').length,
        metricsSummary: s.metricsSummary,
        localOnly: true,
      };
    });
    fallback.sort((a, b) => new Date(b.startedAt || 0) - new Date(a.startedAt || 0));
    return { sessions: fallback, synced: false, authRequired: false, storageMode: 'local' };
  }
}

export async function fetchSessionDetail(sessionId) {
  try {
    const res = await fetch(`/api/logs/${encodeURIComponent(sessionId)}`, {
      headers: getAuthHeaders(),
    });
    if (res.status === 401) {
      return { session: null, synced: true, authRequired: true };
    }
    if (!res.ok) throw new Error('Session not found on server');
    const data = await res.json();
    upsertLocalSession({ ...data.session, localOnly: false });
    return { session: data.session, synced: true, authRequired: false };
  } catch {
    const localMap = readLocalSessionsMap();
    const localSession = localMap[sessionId] || null;
    return { session: localSession, synced: false, authRequired: false };
  }
}

export async function reviewAnomalyEvent(sessionId, eventId, update) {
  const map = readLocalSessionsMap();
  const localSession = map[sessionId];
  if (localSession && Array.isArray(localSession.events)) {
    const ev = localSession.events.find(item => item.id === eventId);
    if (ev) {
      if (update.reviewStatus !== undefined) ev.reviewStatus = update.reviewStatus;
      if (typeof update.reviewerNote === 'string') ev.reviewerNote = update.reviewerNote;
      if (typeof update.studentAppealNote === 'string') ev.studentAppealNote = update.studentAppealNote;
      ev.reviewedAt = new Date().toISOString();
      upsertLocalSession(localSession);
    }
  }

  try {
    const res = await fetch(
      `/api/logs/${encodeURIComponent(sessionId)}/${encodeURIComponent(eventId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify(update),
      },
    );
    if (res.status === 401) {
      return { event: null, synced: true, authRequired: true };
    }
    if (!res.ok) throw new Error('Failed to update review');
    const data = await res.json();
    return { event: data.event, synced: true, authRequired: false };
  } catch {
    const updatedLocal =
      readLocalSessionsMap()[sessionId]?.events?.find(item => item.id === eventId) || null;
    return { event: updatedLocal, synced: false, authRequired: false };
  }
}
