import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchAuthStatus,
  fetchSessionDetail,
  fetchSessions,
  getExportCsvUrl,
  getReviewerToken,
  loginReviewer,
  reviewAnomalyEvent,
  setReviewerToken,
  subscribeLiveEvents,
} from '../services/proctoringApi';

const STATUS_LABELS = {
  pending: 'Pending Review',
  confirmed: 'Confirmed Violation',
  dismissed: 'Dismissed (False Positive)',
  appealed: 'Student Appealed',
};

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function ReviewerDashboard({ initialSessionId = null }) {
  const [sessions, setSessions] = useState([]);
  const [selectedId, setSelectedId] = useState(initialSessionId);
  const [sessionDetail, setSessionDetail] = useState(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [synced, setSynced] = useState(true);
  const [storageMode, setStorageMode] = useState('file');
  const [liveStatus, setLiveStatus] = useState('connecting');
  const [liveBanner, setLiveBanner] = useState('');
  const [noteDrafts, setNoteDrafts] = useState({});
  const [savingEventId, setSavingEventId] = useState(null);

  // Optional Reviewer Auth state (active when REVIEWER_PASSCODE is configured on server)
  const [authState, setAuthState] = useState({ authRequired: false, authenticated: true });
  const [passcodeInput, setPasscodeInput] = useState('');
  const [authError, setAuthError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  const loadSessions = useCallback(async (preferredId = null) => {
    setLoadingList(true);
    const result = await fetchSessions();
    if (result.authRequired) {
      setAuthState({ authRequired: true, authenticated: false });
      setSessions([]);
      setLoadingList(false);
      return;
    }

    setSessions(result.sessions);
    setSynced(result.synced);
    setStorageMode(result.storageMode || 'file');
    setLoadingList(false);

    const nextId = preferredId || selectedIdRef.current || result.sessions[0]?.sessionId || null;
    if (nextId) {
      setSelectedId(nextId);
    }
  }, []);

  const loadSessionDetail = useCallback(async targetId => {
    if (!targetId) {
      setSessionDetail(null);
      return;
    }
    setLoadingDetail(true);
    const result = await fetchSessionDetail(targetId);
    if (result.authRequired) {
      setAuthState({ authRequired: true, authenticated: false });
      setSessionDetail(null);
      setLoadingDetail(false);
      return;
    }
    setSessionDetail(result.session);
    setSynced(result.synced);
    setLoadingDetail(false);
  }, []);

  useEffect(() => {
    let active = true;
    async function initialize() {
      const status = await fetchAuthStatus();
      if (!active) return;
      setAuthState({
        authRequired: Boolean(status.authRequired),
        authenticated: Boolean(status.authenticated),
      });
      setStorageMode(status.storageMode || 'file');
      if (!status.authRequired || status.authenticated) {
        await loadSessions(initialSessionId);
      } else {
        setLoadingList(false);
      }
    }
    initialize();
    return () => {
      active = false;
    };
  }, [initialSessionId, loadSessions]);

  useEffect(() => {
    if (authState.authRequired && !authState.authenticated) return;
    loadSessionDetail(selectedId);
  }, [selectedId, authState.authRequired, authState.authenticated, loadSessionDetail]);

  useEffect(() => {
    if (authState.authRequired && !authState.authenticated) {
      setLiveStatus('locked');
      return undefined;
    }

    const unsubscribe = subscribeLiveEvents({
      onStatusChange: (status, info) => {
        setLiveStatus(status);
        if (info?.storageMode) setStorageMode(info.storageMode);
      },
      onEvent: (eventType, data) => {
        if (eventType === 'anomaly_logged') {
          setLiveBanner(
            `Live Alert: ${data.primaryAnomaly} — ${data.studentName || data.sessionId} (Warning #${data.warningNumber})`,
          );
        } else if (eventType === 'session_created') {
          setLiveBanner(`New Active Exam Session: ${data.studentName} (${data.examTitle})`);
        } else if (eventType === 'session_updated' && data.status !== 'active') {
          setLiveBanner(`Session ${data.status.toUpperCase()}: ${data.studentName}`);
        }

        loadSessions(selectedIdRef.current);
        if (data?.sessionId && data.sessionId === selectedIdRef.current) {
          loadSessionDetail(data.sessionId);
        }
      },
    });

    return unsubscribe;
  }, [authState.authRequired, authState.authenticated, loadSessions, loadSessionDetail]);

  async function handleReviewerLogin(e) {
    e.preventDefault();
    setAuthError('');
    setLoggingIn(true);
    try {
      await loginReviewer(passcodeInput);
      setPasscodeInput('');
      setAuthState({ authRequired: true, authenticated: true });
      await loadSessions(initialSessionId);
    } catch (err) {
      setAuthError(err.message || 'Authentication failed');
    } finally {
      setLoggingIn(false);
    }
  }

  function handleReviewerLogout() {
    setReviewerToken('');
    setSessionDetail(null);
    setSessions([]);
    setAuthState(prev => ({ ...prev, authenticated: false }));
  }

  async function handleReviewAction(event, reviewStatus) {
    if (!sessionDetail) return;
    setSavingEventId(event.id);
    const draft = noteDrafts[event.id] ?? {};
    const update = {
      reviewStatus,
      reviewerNote: draft.reviewerNote ?? event.reviewerNote ?? '',
      studentAppealNote: draft.studentAppealNote ?? event.studentAppealNote ?? '',
    };
    const result = await reviewAnomalyEvent(sessionDetail.sessionId, event.id, update);
    if (result.authRequired) {
      setAuthState({ authRequired: true, authenticated: false });
      setSavingEventId(null);
      return;
    }
    if (result.event) {
      setSessionDetail(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          events: prev.events.map(item => (item.id === event.id ? result.event : item)),
        };
      });
      await loadSessions(sessionDetail.sessionId);
    }
    setSavingEventId(null);
  }

  function handleExportCsv() {
    if (!sessionDetail) return;
    if (!sessionDetail.localOnly && synced) {
      window.open(getExportCsvUrl(sessionDetail.sessionId), '_blank');
      return;
    }
    const headers = [
      'Session ID',
      'Student Name',
      'Roll No',
      'Timestamp',
      'Warning #',
      'Primary Anomaly',
      'Review Status',
      'Reviewer Note',
      'Appeal Note',
    ];
    const rows = (sessionDetail.events || []).map(ev => [
      sessionDetail.sessionId,
      sessionDetail.studentName,
      sessionDetail.rollNo || '',
      ev.timestamp,
      ev.warningNumber,
      ev.primaryAnomaly,
      ev.reviewStatus,
      ev.reviewerNote || '',
      ev.studentAppealNote || '',
    ]);
    const csv = [headers, ...rows]
      .map(row => row.map(cell => `"${String(cell ?? '').replaceAll('"', '""')}"`).join(','))
      .join('\r\n');
    downloadFile(`${sessionDetail.sessionId}_audit.csv`, csv, 'text/csv;charset=utf-8');
  }

  function handleExportJson() {
    if (!sessionDetail) return;
    downloadFile(
      `${sessionDetail.sessionId}_audit.json`,
      JSON.stringify(sessionDetail, null, 2),
      'application/json',
    );
  }

  if (authState.authRequired && !authState.authenticated) {
    return (
      <div className="panel-card auth-gate-card">
        <h2>Proctor / Reviewer Authentication</h2>
        <p className="muted-text">
          Reviewer passcode protection is enabled on this server. Sign in to inspect recorded sessions, live SSE feeds, and evidence exports.
        </p>
        {authError && (
          <div className="inline-alert inline-alert-danger">
            <span>{authError}</span>
          </div>
        )}
        <form onSubmit={handleReviewerLogin} className="auth-gate-form">
          <label className="field">
            <span>Reviewer Passcode</span>
            <input
              type="password"
              value={passcodeInput}
              onChange={e => setPasscodeInput(e.target.value)}
              placeholder="Enter reviewer passcode"
              required
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={loggingIn}>
            {loggingIn ? 'Verifying...' : 'Unlock Reviewer Dashboard'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="review-wrapper">
      {liveBanner && (
        <div className="inline-alert inline-alert-info live-toast-banner">
          <span>{liveBanner}</span>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => setLiveBanner('')}>
            Dismiss
          </button>
        </div>
      )}

      <div className="review-layout">
        <aside className="panel-card sessions-sidebar">
          <div className="panel-header">
            <div>
              <h2>Recorded Sessions</h2>
              <div className="status-badges-row">
                <span className={`pill ${liveStatus === 'connected' ? 'pill-success' : 'pill-warn'}`}>
                  {liveStatus === 'connected' ? 'Live SSE Feed' : 'Reconnecting'}
                </span>
                <span className="pill pill-info">
                  {storageMode === 'postgres' ? 'PostgreSQL' : synced ? 'File Store' : 'Local Cache'}
                </span>
              </div>
            </div>
            <div className="sidebar-actions">
              <button type="button" className="btn btn-sm btn-secondary" onClick={() => loadSessions()}>
                Refresh
              </button>
              {authState.authRequired && getReviewerToken() && (
                <button type="button" className="btn btn-sm btn-secondary" onClick={handleReviewerLogout}>
                  Lock
                </button>
              )}
            </div>
          </div>

          {loadingList ? (
            <p className="muted-text">Loading sessions...</p>
          ) : sessions.length === 0 ? (
            <div className="empty-state">
              <p>No exam sessions recorded yet.</p>
              <small className="muted-text">
                Start an exam session and trigger a test warning to inspect timestamped evidence frames here.
              </small>
            </div>
          ) : (
            <ul className="session-list">
              {sessions.map(session => (
                <li key={session.sessionId}>
                  <button
                    type="button"
                    className={`session-item ${selectedId === session.sessionId ? 'active' : ''}`}
                    onClick={() => setSelectedId(session.sessionId)}
                  >
                    <div className="session-item-top">
                      <strong>{session.studentName}</strong>
                      <span
                        className={`pill ${
                          session.status === 'terminated'
                            ? 'pill-danger'
                            : session.status === 'completed'
                              ? 'pill-success'
                              : 'pill-warn'
                        }`}
                      >
                        {session.status}
                      </span>
                    </div>
                    <div className="session-item-meta">
                      <span>{session.rollNo || 'No Roll ID'}</span>
                      <span>{session.eventCount} events</span>
                    </div>
                    <div className="session-item-date">
                      {session.startedAt ? new Date(session.startedAt).toLocaleString() : 'Unknown time'}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        <section className="panel-card review-main">
          {loadingDetail ? (
            <p className="muted-text">Loading evidence timeline...</p>
          ) : !sessionDetail ? (
            <div className="empty-state">
              <h3>Select a Session to Review</h3>
              <p className="muted-text">
                Human reviewers can confirm violations, dismiss false positives, or record student appeals using saved evidence frames.
              </p>
            </div>
          ) : (
            <>
              <div className="review-summary-header">
                <div>
                  <h2>
                    {sessionDetail.studentName} {sessionDetail.rollNo ? `(${sessionDetail.rollNo})` : ''}
                  </h2>
                  <p className="muted-text">
                    {sessionDetail.examTitle} &bull; Session ID: <code>{sessionDetail.sessionId}</code>
                  </p>
                </div>
                <div className="export-actions">
                  <button type="button" className="btn btn-sm btn-secondary" onClick={handleExportCsv}>
                    Export CSV
                  </button>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={handleExportJson}>
                    Export JSON
                  </button>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => window.print()}>
                    Print Report
                  </button>
                </div>
              </div>

              <div className="metrics-strip">
                <div className="metric-box">
                  <span className="metric-label">Status</span>
                  <strong className={sessionDetail.status === 'terminated' ? 'text-danger' : 'text-success'}>
                    {sessionDetail.status?.toUpperCase()}
                  </strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Warnings</span>
                  <strong>{sessionDetail.warningCount ?? (sessionDetail.events?.length || 0)} / 4</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Avg Latency</span>
                  <strong>
                    {sessionDetail.metricsSummary?.avgInferenceMs
                      ? `${sessionDetail.metricsSummary.avgInferenceMs} ms`
                      : 'N/A'}
                  </strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Exam Score</span>
                  <strong>
                    {sessionDetail.examSubmission
                      ? `${sessionDetail.examSubmission.score}/${sessionDetail.examSubmission.total}`
                      : sessionDetail.examMode === 'google-form'
                        ? 'Google Form'
                        : 'Not Submitted'}
                  </strong>
                </div>
              </div>

              {sessionDetail.terminationReason && (
                <div className="inline-alert inline-alert-danger">
                  <span>
                    <strong>Termination Reason:</strong> {sessionDetail.terminationReason}
                  </span>
                </div>
              )}

              <h3 className="section-subtitle">
                Flagged Anomaly Evidence ({sessionDetail.events?.length || 0})
              </h3>

              {!sessionDetail.events || sessionDetail.events.length === 0 ? (
                <div className="empty-state clean-run">
                  <p>No anomalies were triggered during this session.</p>
                </div>
              ) : (
                <div className="evidence-list">
                  {sessionDetail.events.map(ev => {
                    const draft = noteDrafts[ev.id] || {};
                    const reviewerNote = draft.reviewerNote ?? ev.reviewerNote ?? '';
                    const studentAppealNote = draft.studentAppealNote ?? ev.studentAppealNote ?? '';
                    return (
                      <article key={ev.id} className="evidence-card">
                        <div className="evidence-thumb">
                          {ev.imageUrl ? (
                            <img src={ev.imageUrl} alt={`Evidence for ${ev.primaryAnomaly}`} />
                          ) : (
                            <div className="no-image-box">
                              Snapshot not captured (logging disabled or unavailable)
                            </div>
                          )}
                        </div>
                        <div className="evidence-body">
                          <div className="evidence-top">
                            <div>
                              <span className="pill pill-warn">Warning #{ev.warningNumber}</span>
                              <h4>{ev.primaryAnomaly}</h4>
                            </div>
                            <span
                              className={`pill ${
                                ev.reviewStatus === 'confirmed'
                                  ? 'pill-danger'
                                  : ev.reviewStatus === 'dismissed'
                                    ? 'pill-success'
                                    : ev.reviewStatus === 'appealed'
                                      ? 'pill-info'
                                      : 'pill-warn'
                              }`}
                            >
                              {STATUS_LABELS[ev.reviewStatus] || ev.reviewStatus}
                            </span>
                          </div>

                          <div className="evidence-meta">
                            <span>Time: {new Date(ev.timestamp).toLocaleString()}</span>
                            {ev.inferenceMs !== null && <span>Latency: {ev.inferenceMs} ms</span>}
                            {ev.detectionSnapshot && (
                              <span>
                                People: {ev.detectionSnapshot.personCount} | Head:{' '}
                                {ev.detectionSnapshot.headDirection}
                              </span>
                            )}
                          </div>

                          {ev.anomalyTypes?.length > 1 && (
                            <p className="small-note muted-text">
                              All triggered cues: {ev.anomalyTypes.join(', ')}
                            </p>
                          )}

                          <div className="review-notes-grid">
                            <label className="field">
                              <span>Reviewer Note</span>
                              <input
                                type="text"
                                value={reviewerNote}
                                placeholder="Add proctor verification note..."
                                onChange={e =>
                                  setNoteDrafts(prev => ({
                                    ...prev,
                                    [ev.id]: { ...prev[ev.id], reviewerNote: e.target.value },
                                  }))
                                }
                              />
                            </label>
                            <label className="field">
                              <span>Student Appeal Justification</span>
                              <input
                                type="text"
                                value={studentAppealNote}
                                placeholder="Student explanation for contesting flag..."
                                onChange={e =>
                                  setNoteDrafts(prev => ({
                                    ...prev,
                                    [ev.id]: { ...prev[ev.id], studentAppealNote: e.target.value },
                                  }))
                                }
                              />
                            </label>
                          </div>

                          <div className="review-actions-row">
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={savingEventId === ev.id}
                              onClick={() => handleReviewAction(ev, 'confirmed')}
                            >
                              Confirm Violation
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-success"
                              disabled={savingEventId === ev.id}
                              onClick={() => handleReviewAction(ev, 'dismissed')}
                            >
                              Dismiss (False Positive)
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-secondary"
                              disabled={savingEventId === ev.id}
                              onClick={() => handleReviewAction(ev, 'appealed')}
                            >
                              Submit Student Appeal
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
