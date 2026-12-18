import React from 'react';
import { DEFAULT_GOOGLE_FORM_URL } from '../data/sampleExam';

export function SetupScreen({
  studentName,
  setStudentName,
  rollNo,
  setRollNo,
  examTitle,
  setExamTitle,
  examMode,
  setExamMode,
  googleFormUrl,
  setGoogleFormUrl,
  consentGiven,
  setConsentGiven,
  saveFramesAllowed,
  setSaveFramesAllowed,
  showPoseOverlay,
  setShowPoseOverlay,
  modelsState,
  onRetryModels,
  cameraPreviewRef,
  cameraReady,
  cameraError,
  onRequestCamera,
  onStartExam,
}) {
  const canStart =
    studentName.trim().length > 0 &&
    consentGiven &&
    modelsState.ready &&
    cameraReady &&
    (examMode === 'built-in' || googleFormUrl.trim().startsWith('https://'));

  return (
    <div className="setup-grid">
      <section className="panel-card">
        <div className="panel-header">
          <div>
            <h2>Candidate &amp; Exam Configuration</h2>
            <p className="muted-text">
              Verify your camera alignment and choose an assessment mode before proctoring starts.
            </p>
          </div>
          <span className={`pill ${modelsState.ready ? 'pill-success' : modelsState.error ? 'pill-danger' : 'pill-info'}`}>
            {modelsState.ready
              ? 'AI Models Ready'
              : modelsState.error
                ? 'Model Load Failed'
                : 'Loading TensorFlow.js Models...'}
          </span>
        </div>

        {modelsState.error && (
          <div className="inline-alert inline-alert-danger">
            <span>{modelsState.error}</span>
            <button type="button" className="btn btn-sm btn-secondary" onClick={onRetryModels}>
              Retry Model Load
            </button>
          </div>
        )}

        <div className="form-grid">
          <label className="field">
            <span>Candidate Name *</span>
            <input
              type="text"
              value={studentName}
              onChange={e => setStudentName(e.target.value)}
              placeholder="e.g., Alex Morgan"
              maxLength={80}
            />
          </label>
          <label className="field">
            <span>Roll Number / ID</span>
            <input
              type="text"
              value={rollNo}
              onChange={e => setRollNo(e.target.value)}
              placeholder="e.g., CS2026-001"
              maxLength={40}
            />
          </label>
        </div>

        <label className="field">
          <span>Assessment Title</span>
          <input
            type="text"
            value={examTitle}
            onChange={e => setExamTitle(e.target.value)}
            placeholder="Remote End-Term Evaluation"
            maxLength={100}
          />
        </label>

        <div className="field">
          <span>Assessment Interface Mode</span>
          <div className="mode-toggle-row">
            <button
              type="button"
              className={`mode-btn ${examMode === 'built-in' ? 'active' : ''}`}
              onClick={() => setExamMode('built-in')}
            >
              <strong>Built-in Sample Exam</strong>
              <small>Works offline with live MCQ grading &amp; response log</small>
            </button>
            <button
              type="button"
              className={`mode-btn ${examMode === 'google-form' ? 'active' : ''}`}
              onClick={() => setExamMode('google-form')}
            >
              <strong>Google Form Embed</strong>
              <small>Embeds any external HTTPS Google Form alongside monitor</small>
            </button>
          </div>
        </div>

        {examMode === 'google-form' && (
          <label className="field">
            <span>Google Form View URL (HTTPS)</span>
            <div className="url-input-row">
              <input
                type="url"
                value={googleFormUrl}
                onChange={e => setGoogleFormUrl(e.target.value)}
                placeholder="https://docs.google.com/forms/d/e/.../viewform"
              />
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => setGoogleFormUrl(DEFAULT_GOOGLE_FORM_URL)}
              >
                Default
              </button>
            </div>
          </label>
        )}

        <div className="camera-preview-box">
          <div className="camera-preview-header">
            <span>Pre-Exam Camera Check</span>
            <span className={`pill ${cameraReady ? 'pill-success' : cameraError ? 'pill-danger' : 'pill-warn'}`}>
              {cameraReady ? 'Camera Active' : cameraError ? 'Permission Needed' : 'Not Started'}
            </span>
          </div>
          <div className="preview-video-wrap">
            <video
              ref={cameraPreviewRef}
              autoPlay
              muted
              playsInline
              className="preview-video"
            />
            {!cameraReady && (
              <div className="preview-placeholder">
                <p>{cameraError || 'Click "Enable Camera Preview" after reviewing privacy consent.'}</p>
                <button type="button" className="btn btn-secondary" onClick={onRequestCamera}>
                  Enable Camera Preview
                </button>
              </div>
            )}
          </div>
          <p className="muted-text small-note">
            Keep your face centered in normal lighting during the first few seconds to calibrate baseline posture.
          </p>
        </div>
      </section>

      <section className="panel-card consent-card">
        <h2>Privacy &amp; Monitoring Consent</h2>
        <p className="muted-text">
          This system runs AI inference locally inside your browser using TensorFlow.js (COCO-SSD &amp; PoseNet).
          Continuous video is never recorded or uploaded.
        </p>

        <div className="monitored-list">
          <h3>What is Monitored Locally</h3>
          <ul>
            <li><strong>Presence &amp; Multi-Person:</strong> Detects face absence or additional people in frame.</li>
            <li><strong>Unauthorized Devices:</strong> Flags visible mobile phones and multiple laptops.</li>
            <li><strong>Head &amp; Gaze Posture:</strong> Tracks side head turns, downward gaze, and leaning away.</li>
            <li><strong>Camera Obstruction:</strong> Detects covered or disconnected webcam streams.</li>
            <li><strong>Tab Visibility:</strong> Terminates the exam session if you switch tabs or minimize the window.</li>
            <li><strong>Suspicion Buffer:</strong> Uses an N-in-M sliding window so brief fidgeting does not trigger false warnings.</li>
          </ul>
        </div>

        <div className="consent-controls">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={consentGiven}
              onChange={e => setConsentGiven(e.target.checked)}
            />
            <span>
              <strong>Required:</strong> I have read what is monitored and consent to local browser AI proctoring during this exam.
            </span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={saveFramesAllowed}
              onChange={e => setSaveFramesAllowed(e.target.checked)}
            />
            <span>
              <strong>Optional Evidence Logging:</strong> Capture a single timestamped frame when a formal warning occurs so a human reviewer can verify flags and I can appeal false alerts.
            </span>
          </label>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={showPoseOverlay}
              onChange={e => setShowPoseOverlay(e.target.checked)}
            />
            <span>
              Show live bounding boxes and PoseNet facial/shoulder overlay on my preview feed.
            </span>
          </label>
        </div>

        <div className="setup-actions">
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={!canStart}
            onClick={onStartExam}
          >
            Start Proctored Exam
          </button>
          {!canStart && (
            <p className="muted-text small-note">
              {!modelsState.ready
                ? 'Waiting for AI models to finish loading...'
                : !cameraReady
                  ? 'Enable the camera preview above to continue.'
                  : !consentGiven
                    ? 'Please check the required consent box.'
                    : 'Enter your name (and valid HTTPS Form URL if using Google Form mode).'}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
