import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server.js';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=';

async function startTestServer(t, appOptions = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'proctor-test-'));
  const app = createApp({
    evidenceDir: tempDir,
    distDir: path.join(tempDir, 'nonexistent-dist'),
    ...appOptions,
  });
  await app.locals.storage.init();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await app.locals.close();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  return { app, baseUrl };
}

test('Express evidence API supports full session lifecycle, frame logging, review, export, and rejects unsafe IDs', async t => {
  const { baseUrl } = await startTestServer(t);

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.storageMode, 'file');

  // 2. Create session
  const sessionId = 'session_test_101';
  const createRes = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      studentName: 'Alex Morgan',
      rollNo: 'CS2026-001',
      examTitle: 'Final Demo Quiz',
      consentGiven: true,
      saveFramesAllowed: true,
    }),
  });
  assert.equal(createRes.status, 201);

  // 3. Log anomaly with snapshot image
  const logRes = await fetch(`${baseUrl}/api/log-anomaly`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      anomalyTypes: ['Cellphone Detected'],
      primaryAnomaly: 'Cellphone Detected',
      warningNumber: 1,
      inferenceMs: 185,
      detectionSnapshot: { personCount: 1, cellphoneDetected: true, headDirection: 'Looking Center' },
      imageData: TINY_PNG_DATA_URL,
    }),
  });
  assert.equal(logRes.status, 201);
  const logged = await logRes.json();
  assert.equal(logged.success, true);
  assert.ok(logged.event.imageUrl);

  // 4. Backward-compatible /api/save-frame route works too
  const legacyRes = await fetch(`${baseUrl}/api/save-frame`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, imageData: TINY_PNG_DATA_URL }),
  });
  assert.equal(legacyRes.status, 201);

  // 5. Fetch saved evidence image
  const imgRes = await fetch(`${baseUrl}${logged.event.imageUrl}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');

  // 6. Review / Appeal update
  const reviewRes = await fetch(`${baseUrl}/api/logs/${sessionId}/${logged.event.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reviewStatus: 'dismissed',
      reviewerNote: '=cmd|calc false positive check',
      studentAppealNote: 'Calculator allowed on desk',
    }),
  });
  assert.equal(reviewRes.status, 200);
  const reviewed = await reviewRes.json();
  assert.equal(reviewed.event.reviewStatus, 'dismissed');

  // 7. Export CSV safely escapes leading formula character
  const csvRes = await fetch(`${baseUrl}/api/logs/${sessionId}/export?format=csv`);
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.ok(csvText.includes('Cellphone Detected'));
  assert.ok(csvText.includes("'=cmd|calc false positive check"));

  // 8. List sessions and update completion
  const completeRes = await fetch(`${baseUrl}/api/sessions/${sessionId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'completed',
      warningCount: 1,
      examSubmission: { score: 5, total: 5 },
    }),
  });
  assert.equal(completeRes.status, 200);

  const listRes = await fetch(`${baseUrl}/api/sessions`);
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.sessions.length, 1);
  assert.equal(listData.sessions[0].status, 'completed');

  // 9. Reject invalid / path-traversal IDs
  const badRes = await fetch(`${baseUrl}/api/logs/..%2Fetc`);
  assert.equal(badRes.status, 400);
});

test('SSE live feed streams real-time anomaly events to connected proctors', async t => {
  const { baseUrl } = await startTestServer(t);
  const abortController = new AbortController();
  t.after(() => abortController.abort());

  const sseRes = await fetch(`${baseUrl}/api/live/events`, {
    signal: abortController.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();

  const firstChunk = await reader.read();
  const helloText = decoder.decode(firstChunk.value);
  assert.ok(helloText.includes('event: connected'));

  await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'live_sess_1', studentName: 'Live Candidate' }),
  });

  await fetch(`${baseUrl}/api/log-anomaly`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'live_sess_1',
      primaryAnomaly: 'Multiple People Detected',
      warningNumber: 1,
    }),
  });

  let streamBuffer = '';
  for (let i = 0; i < 6; i += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    streamBuffer += decoder.decode(chunk.value);
    if (streamBuffer.includes('event: anomaly_logged')) break;
  }

  assert.ok(streamBuffer.includes('event: anomaly_logged'));
  assert.ok(streamBuffer.includes('Multiple People Detected'));
  await reader.cancel();
});

test('Reviewer authentication protects proctor endpoints while allowing candidate exam flow', async t => {
  const { baseUrl } = await startTestServer(t, {
    requireReviewerAuth: true,
    reviewerPasscode: 'secret-pass-2026',
    authSecret: 'unit-test-hmac-secret',
  });

  // Unauthenticated reviewer read is rejected
  const unauthSessions = await fetch(`${baseUrl}/api/sessions`);
  assert.equal(unauthSessions.status, 401);

  // Wrong passcode is rejected
  const badLogin = await fetch(`${baseUrl}/api/reviewer/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: 'wrong-pass' }),
  });
  assert.equal(badLogin.status, 401);

  // Candidate session creation & anomaly logging work without reviewer token
  await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'auth_sess_1', studentName: 'Test Candidate' }),
  });
  const logRes = await fetch(`${baseUrl}/api/log-anomaly`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'auth_sess_1', primaryAnomaly: 'Head Turned' }),
  });
  const { event } = await logRes.json();

  // Student appeal works without reviewer token
  const appealRes = await fetch(`${baseUrl}/api/logs/auth_sess_1/${event.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reviewStatus: 'appealed', studentAppealNote: 'Checking dual monitor' }),
  });
  assert.equal(appealRes.status, 200);

  // Reviewer confirm without token is blocked
  const unauthConfirm = await fetch(`${baseUrl}/api/logs/auth_sess_1/${event.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reviewStatus: 'confirmed' }),
  });
  assert.equal(unauthConfirm.status, 401);

  // Login and confirm with Bearer token succeeds
  const loginRes = await fetch(`${baseUrl}/api/reviewer/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: 'secret-pass-2026' }),
  });
  assert.equal(loginRes.status, 200);
  const { token } = await loginRes.json();

  const authSessions = await fetch(`${baseUrl}/api/sessions`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(authSessions.status, 200);

  const authConfirm = await fetch(`${baseUrl}/api/logs/auth_sess_1/${event.id}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ reviewStatus: 'confirmed', reviewerNote: 'Verified off-screen look' }),
  });
  assert.equal(authConfirm.status, 200);
});

test('Rate limiter throttles excessive API traffic', async t => {
  const { baseUrl } = await startTestServer(t, { rateLimitMax: 2 });

  const r1 = await fetch(`${baseUrl}/api/sessions`);
  const r2 = await fetch(`${baseUrl}/api/sessions`);
  const r3 = await fetch(`${baseUrl}/api/sessions`);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
});
