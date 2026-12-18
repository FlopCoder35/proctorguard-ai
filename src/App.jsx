import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as cocoSsd from '@tensorflow-models/coco-ssd';
import * as posenet from '@tensorflow-models/posenet';
import '@tensorflow/tfjs';
import { SetupScreen } from './components/SetupScreen';
import { ReviewerDashboard } from './components/ReviewerDashboard';
import { DEFAULT_GOOGLE_FORM_URL, SAMPLE_EXAM_QUESTIONS } from './data/sampleExam';
import {
  checkServerHealth,
  createSession,
  logAnomaly,
  updateSession,
} from './services/proctoringApi';
import {
  SuspicionTracker,
  analyzePose,
  classifyObjects,
  isFrameObstructed,
} from './utils/detectionLogic';
import './App.css';

const MAX_WARNINGS = 4;
const DETECTION_PAUSE_MS = 80;
const CAPTURE_WIDTH = 480;
const CAPTURE_HEIGHT = 360;

let sharedModelsPromise = null;

function loadModelsOnce() {
  if (!sharedModelsPromise) {
    const cocoPromise = cocoSsd
      .load({ base: 'mobilenet_v2' })
      .catch(() => cocoSsd.load());
    sharedModelsPromise = Promise.all([cocoPromise, posenet.load()])
      .then(([cocoModel, posenetModel]) => ({ cocoModel, posenetModel }))
      .catch(error => {
        sharedModelsPromise = null;
        throw error;
      });
  }
  return sharedModelsPromise;
}

function drawPoseOverlay(ctx, keypoints, scaleX, scaleY) {
  const byPart = new Map();
  for (const kp of keypoints) {
    byPart.set(kp.part, kp);
  }

  const pairs = [
    ['leftEye', 'nose'],
    ['rightEye', 'nose'],
    ['leftEar', 'leftEye'],
    ['rightEar', 'rightEye'],
    ['leftShoulder', 'rightShoulder'],
  ];

  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2;
  for (const [aName, bName] of pairs) {
    const a = byPart.get(aName);
    const b = byPart.get(bName);
    if (a && b && a.score >= 0.4 && b.score >= 0.4) {
      ctx.beginPath();
      ctx.moveTo(a.position.x * scaleX, a.position.y * scaleY);
      ctx.lineTo(b.position.x * scaleX, b.position.y * scaleY);
      ctx.stroke();
    }
  }

  const keyParts = ['nose', 'leftEye', 'rightEye', 'leftEar', 'rightEar', 'leftShoulder', 'rightShoulder'];
  for (const part of keyParts) {
    const kp = byPart.get(part);
    if (kp && kp.score >= 0.4) {
      ctx.beginPath();
      ctx.arc(kp.position.x * scaleX, kp.position.y * scaleY, 3.5, 0, 2 * Math.PI);
      ctx.fillStyle = '#0284c7';
      ctx.fill();
    }
  }
}

function formatDuration(seconds) {
  const mins = String(Math.floor(seconds / 60)).padStart(2, '0');
  const secs = String(seconds % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export function App() {
  const [stage, setStage] = useState('setup'); // 'setup' | 'exam' | 'review'
  const [serverOnline, setServerOnline] = useState(null);

  // Setup & Consent state
  const [studentName, setStudentName] = useState('');
  const [rollNo, setRollNo] = useState('');
  const [examTitle, setExamTitle] = useState('Remote Proctored Assessment');
  const [examMode, setExamMode] = useState('built-in');
  const [googleFormUrl, setGoogleFormUrl] = useState(DEFAULT_GOOGLE_FORM_URL);
  const [consentGiven, setConsentGiven] = useState(false);
  const [saveFramesAllowed, setSaveFramesAllowed] = useState(true);
  const [showPoseOverlay, setShowPoseOverlay] = useState(true);

  // Models & Camera state
  const [modelsState, setModelsState] = useState({ ready: false, error: '' });
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState('');

  // Active exam state
  const [sessionId, setSessionId] = useState(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [warningCount, setWarningCount] = useState(0);
  const [warningOverlay, setWarningOverlay] = useState(null);
  const [examTerminated, setExamTerminated] = useState(false);
  const [terminationReason, setTerminationReason] = useState('');
  const [examCompleted, setExamCompleted] = useState(false);
  const [examScoreSummary, setExamScoreSummary] = useState(null);
  const [answers, setAnswers] = useState({});
  const [recentWarnings, setRecentWarnings] = useState([]);
  const [detection, setDetection] = useState({
    cellphoneDetected: false,
    extraDeviceDetected: false,
    bookDetected: false,
    personCount: 0,
    laptopCount: 0,
    headDirection: 'Unknown',
    isLeaningAway: false,
    cameraObstructed: false,
    inferenceMs: 0,
    avgInferenceMs: 0,
    softCues: [],
  });

  // Refs for stable loop & zero stale closures
  const modelsRef = useRef(null);
  const streamRef = useRef(null);
  const cameraPreviewRef = useRef(null);
  const examVideoRef = useRef(null);
  const canvasRef = useRef(null);
  const rawCanvasRef = useRef(null);
  const trackerRef = useRef(new SuspicionTracker());
  const baselineEyeDistRef = useRef(null);
  const calibrationSamplesRef = useRef([]);
  const examTerminatedRef = useRef(false);
  const examCompletedRef = useRef(false);
  const warningCountRef = useRef(0);
  const sessionIdRef = useRef(null);
  const saveFramesAllowedRef = useRef(saveFramesAllowed);
  const showPoseOverlayRef = useRef(showPoseOverlay);
  const cameraTrackLostRef = useRef(false);
  const latencySamplesRef = useRef([]);
  const overlayTimerRef = useRef(null);
  const latestDetectionRef = useRef({
    personCount: 0,
    cellphoneDetected: false,
    headDirection: 'Unknown',
  });
  const studentMetaRef = useRef({
    studentName: '',
    rollNo: '',
    examTitle: 'Remote Proctored Assessment',
  });

  useEffect(() => {
    saveFramesAllowedRef.current = saveFramesAllowed;
  }, [saveFramesAllowed]);

  useEffect(() => {
    showPoseOverlayRef.current = showPoseOverlay;
  }, [showPoseOverlay]);

  useEffect(() => {
    studentMetaRef.current = { studentName, rollNo, examTitle };
  }, [studentName, rollNo, examTitle]);

  const stopCameraStream = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setCameraReady(false);
  }, []);

  const fetchHealth = useCallback(async () => {
    const ok = await checkServerHealth();
    setServerOnline(ok);
  }, []);

  useEffect(() => {
    fetchHealth();
    const timer = setInterval(fetchHealth, 15000);
    return () => clearInterval(timer);
  }, [fetchHealth]);

  const initModels = useCallback(() => {
    let cancelled = false;
    setModelsState({ ready: false, error: '' });
    loadModelsOnce()
      .then(loaded => {
        if (!cancelled) {
          modelsRef.current = loaded;
          setModelsState({ ready: true, error: '' });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setModelsState({
            ready: false,
            error: 'Could not download TensorFlow.js models. Check your internet connection and retry.',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const cleanup = initModels();
    return () => {
      cleanup();
      stopCameraStream();
    };
  }, [initModels, stopCameraStream]);

  const requestCamera = useCallback(async () => {
    setCameraError('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraError('Webcam API (getUserMedia) is not supported in this browser.');
      return;
    }

    try {
      stopCameraStream();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false,
      });
      streamRef.current = stream;
      cameraTrackLostRef.current = false;
      setCameraReady(true);

      if (cameraPreviewRef.current) {
        cameraPreviewRef.current.srcObject = stream;
        cameraPreviewRef.current.play().catch(() => {});
      }
    } catch {
      setCameraError('Camera access denied or webcam is busy in another application.');
      setCameraReady(false);
    }
  }, [stopCameraStream]);

  useEffect(() => {
    if (stage === 'setup' && streamRef.current && cameraPreviewRef.current) {
      cameraPreviewRef.current.srcObject = streamRef.current;
      cameraPreviewRef.current.play().catch(() => {});
    }
  }, [stage, cameraReady]);

  const getAverageLatencyMs = useCallback(() => {
    const samples = latencySamplesRef.current;
    if (samples.length === 0) return 0;
    const total = samples.reduce((acc, val) => acc + val, 0);
    return Math.round(total / samples.length);
  }, []);

  const terminateExam = useCallback(
    async reason => {
      if (examTerminatedRef.current || examCompletedRef.current) return;
      examTerminatedRef.current = true;
      if (overlayTimerRef.current) {
        clearTimeout(overlayTimerRef.current);
        overlayTimerRef.current = null;
      }

      setExamTerminated(true);
      setTerminationReason(reason);
      setWarningOverlay(null);

      let snapshotData = null;
      if (saveFramesAllowedRef.current && canvasRef.current) {
        try {
          snapshotData = canvasRef.current.toDataURL('image/png');
        } catch {
          snapshotData = null;
        }
      }

      const activeSessionId = sessionIdRef.current;
      const meta = studentMetaRef.current;
      const snapshot = latestDetectionRef.current;
      stopCameraStream();

      if (activeSessionId) {
        if (reason.toLowerCase().includes('tab')) {
          const { event, synced } = await logAnomaly({
            sessionId: activeSessionId,
            studentName: meta.studentName,
            rollNo: meta.rollNo,
            examTitle: meta.examTitle,
            timestamp: new Date().toISOString(),
            anomalyTypes: [reason],
            primaryAnomaly: reason,
            warningNumber: warningCountRef.current + 1,
            severity: 'high',
            inferenceMs: getAverageLatencyMs() || null,
            detectionSnapshot: {
              personCount: snapshot.personCount,
              cellphoneDetected: snapshot.cellphoneDetected,
              headDirection: snapshot.headDirection,
            },
            imageData: snapshotData,
          });
          setServerOnline(synced);
          setRecentWarnings(prev => [event, ...prev].slice(0, 6));
        }

        const { synced } = await updateSession(activeSessionId, {
          status: 'terminated',
          endedAt: new Date().toISOString(),
          terminationReason: reason,
          warningCount: warningCountRef.current,
          metricsSummary: {
            avgInferenceMs: getAverageLatencyMs(),
          },
        });
        setServerOnline(synced);
      }
    },
    [getAverageLatencyMs, stopCameraStream],
  );

  // Elapsed timer during active exam
  useEffect(() => {
    if (stage !== 'exam' || examTerminated || examCompleted) return undefined;
    const interval = setInterval(() => {
      setElapsedSeconds(prev => prev + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, [stage, examTerminated, examCompleted]);

  // Tab switch / window minimization enforcement
  useEffect(() => {
    if (stage !== 'exam') return undefined;
    function handleVisibilityChange() {
      if (document.hidden && !examTerminatedRef.current && !examCompletedRef.current) {
        terminateExam('Tab Switched or Window Minimized');
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [stage, terminateExam]);

  // Attach webcam stream + run controlled detection loop while in exam stage
  useEffect(() => {
    if (stage !== 'exam' || examTerminated || examCompleted) return undefined;

    let cancelled = false;
    let timeoutId = null;

    const stream = streamRef.current;
    const videoEl = examVideoRef.current;
    if (!stream || !videoEl || !modelsRef.current) return undefined;

    videoEl.srcObject = stream;
    videoEl.play().catch(() => {});

    const [videoTrack] = stream.getVideoTracks();
    function handleTrackLost() {
      cameraTrackLostRef.current = true;
    }
    if (videoTrack) {
      videoTrack.addEventListener('ended', handleTrackLost);
      videoTrack.addEventListener('mute', handleTrackLost);
    }

    async function runDetectionCycle() {
      if (cancelled || examTerminatedRef.current || examCompletedRef.current) return;

      const video = examVideoRef.current;
      const canvas = canvasRef.current;
      const loadedModels = modelsRef.current;

      if (!video || !canvas || !loadedModels || video.readyState < 2 || video.videoWidth === 0) {
        timeoutId = setTimeout(runDetectionCycle, 150);
        return;
      }

      if (!rawCanvasRef.current) {
        rawCanvasRef.current = document.createElement('canvas');
      }
      const rawCanvas = rawCanvasRef.current;
      if (rawCanvas.width !== CAPTURE_WIDTH || rawCanvas.height !== CAPTURE_HEIGHT) {
        rawCanvas.width = CAPTURE_WIDTH;
        rawCanvas.height = CAPTURE_HEIGHT;
      }

      const rawCtx = rawCanvas.getContext('2d', { willReadFrequently: true });
      rawCtx.drawImage(video, 0, 0, CAPTURE_WIDTH, CAPTURE_HEIGHT);

      const ctx = canvas.getContext('2d');
      const canvasWidth = canvas.width;
      const canvasHeight = canvas.height;
      ctx.clearRect(0, 0, canvasWidth, canvasHeight);
      ctx.drawImage(rawCanvas, 0, 0, canvasWidth, canvasHeight);

      // Check clean camera frame for obstruction before drawing overlays
      const rawPixels = rawCtx.getImageData(0, 0, CAPTURE_WIDTH, CAPTURE_HEIGHT).data;
      const obstruction = isFrameObstructed(rawPixels);
      const isCameraObstructed = obstruction.obstructed || cameraTrackLostRef.current;

      // Run COCO-SSD and PoseNet sequentially because coco-ssd toggles TF.js backend during NMS
      const t0 = performance.now();
      let predictions = [];
      let pose = null;
      try {
        predictions = await loadedModels.cocoModel.detect(rawCanvas, 20, 0.25);
      } catch {
        predictions = [];
      }
      try {
        pose = await loadedModels.posenetModel.estimateSinglePose(rawCanvas, {
          flipHorizontal: false,
        });
      } catch {
        pose = null;
      }
      const inferenceMs = Math.round(performance.now() - t0);

      if (cancelled || examTerminatedRef.current || examCompletedRef.current) return;

      latencySamplesRef.current.push(inferenceMs);
      if (latencySamplesRef.current.length > 30) {
        latencySamplesRef.current.shift();
      }
      const avgInferenceMs = getAverageLatencyMs();

      const objSummary = classifyObjects(predictions);
      const poseAnalysis = analyzePose(pose, {
        videoWidth: CAPTURE_WIDTH,
        videoHeight: CAPTURE_HEIGHT,
        baselineEyeDist: baselineEyeDistRef.current,
      });

      // Calibrate baseline eye distance on initial centered frames
      if (
        poseAnalysis.headDirection === 'Looking Center' &&
        poseAnalysis.eyeDist &&
        calibrationSamplesRef.current.length < 5
      ) {
        calibrationSamplesRef.current.push(poseAnalysis.eyeDist);
        const sum = calibrationSamplesRef.current.reduce((a, b) => a + b, 0);
        baselineEyeDistRef.current = sum / calibrationSamplesRef.current.length;
      }

      const scaleX = canvasWidth / CAPTURE_WIDTH;
      const scaleY = canvasHeight / CAPTURE_HEIGHT;

      for (const box of objSummary.boxes) {
        const [bx, by, bw, bh] = box.bbox;
        const sx = bx * scaleX;
        const sy = by * scaleY;
        const sw = bw * scaleX;
        const sh = bh * scaleY;
        ctx.strokeStyle = box.color;
        ctx.lineWidth = 2.5;
        ctx.strokeRect(sx, sy, sw, sh);
        ctx.font = 'bold 12px Segoe UI, sans-serif';
        ctx.fillStyle = box.color;
        ctx.fillText(box.label, sx + 2, Math.max(14, sy - 4));
      }

      if (showPoseOverlayRef.current && poseAnalysis.keypoints.length > 0) {
        drawPoseOverlay(ctx, poseAnalysis.keypoints, scaleX, scaleY);
      }

      // If a person is present in frame but PoseNet cannot see their face at all, they turned far away
      const turnedCompletelyAway =
        objSummary.personCount >= 1 &&
        poseAnalysis.headDirection === 'Unknown' &&
        !isCameraObstructed;
      const effectiveHeadDirection = turnedCompletelyAway
        ? 'Looking Away'
        : poseAnalysis.headDirection;

      const activeCueKeys = [];
      if (isCameraObstructed) {
        activeCueKeys.push('camera_obstructed');
      } else {
        if (objSummary.cellphoneDetected) activeCueKeys.push('cellphone');
        if (objSummary.extraDeviceDetected) activeCueKeys.push('extra_device');
        if (objSummary.bookDetected) activeCueKeys.push('book');
        if (objSummary.personCount === 0) activeCueKeys.push('no_person');
        if (objSummary.personCount > 1) activeCueKeys.push('multiple_people');
        if (poseAnalysis.isTurned || turnedCompletelyAway) activeCueKeys.push('head_turned');
        if (poseAnalysis.isLookingDown) activeCueKeys.push('looking_down');
        if (poseAnalysis.isLeaningAway) activeCueKeys.push('leaning_away');
      }

      const evaluation = trackerRef.current.evaluate(activeCueKeys, Date.now());

      latestDetectionRef.current = {
        personCount: objSummary.personCount,
        cellphoneDetected: objSummary.cellphoneDetected,
        headDirection: effectiveHeadDirection,
      };

      setDetection({
        cellphoneDetected: objSummary.cellphoneDetected,
        extraDeviceDetected: objSummary.extraDeviceDetected,
        bookDetected: objSummary.bookDetected,
        personCount: objSummary.personCount,
        laptopCount: objSummary.laptopCount,
        headDirection: effectiveHeadDirection,
        isLeaningAway: poseAnalysis.isLeaningAway,
        cameraObstructed: isCameraObstructed,
        inferenceMs,
        avgInferenceMs,
        softCues: evaluation.softCues,
      });

      if (evaluation.triggered && !examTerminatedRef.current) {
        const nextCount = warningCountRef.current + 1;
        warningCountRef.current = nextCount;
        setWarningCount(nextCount);

        let imageData = null;
        if (saveFramesAllowedRef.current) {
          try {
            imageData = canvas.toDataURL('image/png');
          } catch {
            imageData = null;
          }
        }

        const activeSessionId = sessionIdRef.current;
        const meta = studentMetaRef.current;
        if (activeSessionId) {
          logAnomaly({
            sessionId: activeSessionId,
            studentName: meta.studentName,
            rollNo: meta.rollNo,
            examTitle: meta.examTitle,
            timestamp: new Date().toISOString(),
            anomalyTypes: evaluation.warningTypes,
            primaryAnomaly: evaluation.primaryAnomaly,
            warningNumber: nextCount,
            severity: evaluation.severity,
            inferenceMs,
            detectionSnapshot: {
              personCount: objSummary.personCount,
              cellphoneDetected: objSummary.cellphoneDetected,
              extraDeviceDetected: objSummary.extraDeviceDetected,
              laptopCount: objSummary.laptopCount,
              headDirection: effectiveHeadDirection,
              cameraObstructed: isCameraObstructed,
            },
            imageData,
          }).then(({ event, synced }) => {
            setServerOnline(synced);
            setRecentWarnings(prev => [event, ...prev].slice(0, 6));
          });
        }

        if (nextCount >= MAX_WARNINGS) {
          terminateExam(`Maximum warnings exceeded (${evaluation.primaryAnomaly})`);
          return;
        }

        setWarningOverlay({
          message: evaluation.warningTypes.join(' | '),
          warningNumber: nextCount,
        });
        if (overlayTimerRef.current) {
          clearTimeout(overlayTimerRef.current);
        }
        overlayTimerRef.current = setTimeout(() => {
          if (!examTerminatedRef.current) {
            setWarningOverlay(null);
          }
        }, 2000);
      }

      if (!cancelled && !examTerminatedRef.current && !examCompletedRef.current) {
        timeoutId = setTimeout(runDetectionCycle, DETECTION_PAUSE_MS);
      }
    }

    timeoutId = setTimeout(runDetectionCycle, 250);

    return () => {
      cancelled = true;
      if (timeoutId) clearTimeout(timeoutId);
      if (videoTrack) {
        videoTrack.removeEventListener('ended', handleTrackLost);
        videoTrack.removeEventListener('mute', handleTrackLost);
      }
    };
  }, [
    stage,
    examTerminated,
    examCompleted,
    getAverageLatencyMs,
    terminateExam,
  ]);

  async function handleStartExam() {
    const newSessionId = `session_${Date.now()}`;
    sessionIdRef.current = newSessionId;
    examTerminatedRef.current = false;
    examCompletedRef.current = false;
    warningCountRef.current = 0;
    baselineEyeDistRef.current = null;
    calibrationSamplesRef.current = [];
    latencySamplesRef.current = [];
    trackerRef.current.reset();

    setSessionId(newSessionId);
    setElapsedSeconds(0);
    setWarningCount(0);
    setWarningOverlay(null);
    setExamTerminated(false);
    setTerminationReason('');
    setExamCompleted(false);
    setExamScoreSummary(null);
    setAnswers({});
    setRecentWarnings([]);

    const { synced } = await createSession({
      sessionId: newSessionId,
      studentName: studentName.trim(),
      rollNo: rollNo.trim(),
      examTitle: examTitle.trim() || 'Remote Proctored Assessment',
      examMode,
      consentGiven,
      saveFramesAllowed,
    });
    setServerOnline(synced);
    setStage('exam');
  }

  async function handleFinishExam() {
    if (examTerminatedRef.current || examCompletedRef.current) return;
    examCompletedRef.current = true;
    setExamCompleted(true);

    let submission = null;
    if (examMode === 'built-in') {
      let score = 0;
      for (const q of SAMPLE_EXAM_QUESTIONS) {
        if (answers[q.id] === q.correctIndex) {
          score += 1;
        }
      }
      submission = {
        score,
        total: SAMPLE_EXAM_QUESTIONS.length,
        answeredCount: Object.keys(answers).length,
        submittedAt: new Date().toISOString(),
      };
      setExamScoreSummary(submission);
    }

    stopCameraStream();

    if (sessionIdRef.current) {
      const { synced } = await updateSession(sessionIdRef.current, {
        status: 'completed',
        endedAt: new Date().toISOString(),
        warningCount: warningCountRef.current,
        metricsSummary: {
          avgInferenceMs: getAverageLatencyMs(),
        },
        examSubmission: submission,
      });
      setServerOnline(synced);
    }
  }

  function handleResetToSetup() {
    stopCameraStream();
    examTerminatedRef.current = false;
    examCompletedRef.current = false;
    setExamTerminated(false);
    setExamCompleted(false);
    setWarningOverlay(null);
    setStage('setup');
  }

  function handleOpenReviewer() {
    if (stage === 'exam' && !examTerminated && !examCompleted) return;
    stopCameraStream();
    setStage('review');
  }

  const examActive = stage === 'exam' && !examTerminated && !examCompleted;

  return (
    <div className="app-shell">
      <header className="top-nav">
        <div className="brand-block">
          <div className="brand-mark">AI</div>
          <div>
            <h1>Remote Exam Proctoring System</h1>
            <p className="brand-subtitle">
              Client-Side Anomaly Detection &amp; Evidence Review
            </p>
          </div>
        </div>

        <nav className="nav-actions">
          <span
            className={`pill ${
              serverOnline === true ? 'pill-success' : serverOnline === false ? 'pill-warn' : 'pill-info'
            }`}
          >
            {serverOnline === true
              ? 'Evidence Server Connected'
              : serverOnline === false
                ? 'Offline (Local Cache Mode)'
                : 'Checking Server...'}
          </span>

          <button
            type="button"
            className={`nav-tab ${stage !== 'review' ? 'active' : ''}`}
            disabled={examActive}
            onClick={() => (stage === 'review' ? handleResetToSetup() : null)}
          >
            Exam Workspace
          </button>

          <button
            type="button"
            className={`nav-tab ${stage === 'review' ? 'active' : ''}`}
            disabled={examActive}
            onClick={handleOpenReviewer}
            title={examActive ? 'Finish or end the exam before opening reviewer mode' : 'Open evidence review'}
          >
            Reviewer Dashboard
          </button>
        </nav>
      </header>

      <main className="app-main">
        {stage === 'setup' && (
          <SetupScreen
            studentName={studentName}
            setStudentName={setStudentName}
            rollNo={rollNo}
            setRollNo={setRollNo}
            examTitle={examTitle}
            setExamTitle={setExamTitle}
            examMode={examMode}
            setExamMode={setExamMode}
            googleFormUrl={googleFormUrl}
            setGoogleFormUrl={setGoogleFormUrl}
            consentGiven={consentGiven}
            setConsentGiven={setConsentGiven}
            saveFramesAllowed={saveFramesAllowed}
            setSaveFramesAllowed={setSaveFramesAllowed}
            showPoseOverlay={showPoseOverlay}
            setShowPoseOverlay={setShowPoseOverlay}
            modelsState={modelsState}
            onRetryModels={initModels}
            cameraPreviewRef={cameraPreviewRef}
            cameraReady={cameraReady}
            cameraError={cameraError}
            onRequestCamera={requestCamera}
            onStartExam={handleStartExam}
          />
        )}

        {stage === 'exam' && (
          <div className="exam-wrapper">
            <div className="exam-status-bar">
              <div className="status-group">
                <span><strong>Candidate:</strong> {studentName} {rollNo ? `(${rollNo})` : ''}</span>
                <span><strong>Time:</strong> {formatDuration(elapsedSeconds)}</span>
                <span><strong>Latency:</strong> {detection.avgInferenceMs || detection.inferenceMs} ms</span>
              </div>
              <div className="status-group">
                <span className={`pill ${warningCount >= 3 ? 'pill-danger' : warningCount > 0 ? 'pill-warn' : 'pill-success'}`}>
                  Warnings: {warningCount} / {MAX_WARNINGS}
                </span>
                {!examTerminated && !examCompleted && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleFinishExam}>
                    Finish &amp; Submit Exam
                  </button>
                )}
              </div>
            </div>

            {detection.softCues.length > 0 && !examTerminated && !examCompleted && (
              <div className="live-alert-banner">
                <strong>Live Alert:</strong>{' '}
                {detection.softCues
                  .map(cue => `${cue.label} (${cue.hits}/${cue.requiredHits})`)
                  .join(' • ')}
              </div>
            )}

            <div className="exam-workspace">
              <section className="panel-card monitor-card">
                <div className="panel-header">
                  <h2>Live AI Monitor</h2>
                  <label className="inline-toggle">
                    <input
                      type="checkbox"
                      checked={showPoseOverlay}
                      onChange={e => setShowPoseOverlay(e.target.checked)}
                    />
                    <span>Pose Overlay</span>
                  </label>
                </div>

                <video
                  ref={examVideoRef}
                  width={CAPTURE_WIDTH}
                  height={CAPTURE_HEIGHT}
                  className="hidden-video"
                  autoPlay
                  muted
                  playsInline
                />
                <canvas ref={canvasRef} width={360} height={270} className="monitor-canvas" />

                <div className="telemetry-grid">
                  <div className="telemetry-item">
                    <span>People</span>
                    <strong className={detection.personCount !== 1 ? 'text-danger' : ''}>
                      {detection.personCount}
                    </strong>
                  </div>
                  <div className="telemetry-item">
                    <span>Phone / Device</span>
                    <strong className={detection.cellphoneDetected || detection.extraDeviceDetected || detection.bookDetected ? 'text-danger' : ''}>
                      {detection.cellphoneDetected
                        ? 'Cellphone'
                        : detection.extraDeviceDetected
                          ? 'Extra Screen'
                          : detection.bookDetected
                            ? 'Book'
                            : 'None'}
                    </strong>
                  </div>
                  <div className="telemetry-item">
                    <span>Head Posture</span>
                    <strong className={detection.headDirection !== 'Looking Center' ? 'text-warn' : ''}>
                      {detection.headDirection}
                    </strong>
                  </div>
                  <div className="telemetry-item">
                    <span>Camera Feed</span>
                    <strong className={detection.cameraObstructed ? 'text-danger' : ''}>
                      {detection.cameraObstructed ? 'Obstructed' : 'Clear'}
                    </strong>
                  </div>
                </div>

                <div className="mini-log">
                  <h3>Formal Warnings Logged ({recentWarnings.length})</h3>
                  {recentWarnings.length === 0 ? (
                    <p className="muted-text small-note">No formal warnings triggered yet.</p>
                  ) : (
                    <ul>
                      {recentWarnings.map(ev => (
                        <li key={ev.id}>
                          <span>#{ev.warningNumber} {ev.primaryAnomaly}</span>
                          <small>{new Date(ev.timestamp).toLocaleTimeString()}</small>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>

              <section className="panel-card exam-paper-card">
                {warningOverlay && !examTerminated && (
                  <div className="exam-overlay warning-overlay">
                    <span className="overlay-badge">Warning {warningOverlay.warningNumber} / {MAX_WARNINGS}</span>
                    <h3>{warningOverlay.message}</h3>
                    <p>
                      {saveFramesAllowed
                        ? 'Timestamped snapshot logged for post-exam review.'
                        : 'Warning logged (frame capture disabled by user).'}
                    </p>
                  </div>
                )}

                {examTerminated && (
                  <div className="exam-overlay terminated-overlay">
                    <span className="overlay-badge">Session Terminated</span>
                    <h3>Exam Terminated</h3>
                    <p>{terminationReason}</p>
                    <div className="overlay-actions">
                      <button type="button" className="btn btn-light" onClick={handleOpenReviewer}>
                        Open Evidence &amp; Appeal Review
                      </button>
                      <button type="button" className="btn btn-outline-light" onClick={handleResetToSetup}>
                        New Session
                      </button>
                    </div>
                  </div>
                )}

                {examCompleted && !examTerminated && (
                  <div className="exam-completed-panel">
                    <span className="pill pill-success">Submitted Cleanly</span>
                    <h2>Assessment Completed</h2>
                    {examScoreSummary && (
                      <p className="score-highlight">
                        Score: <strong>{examScoreSummary.score} / {examScoreSummary.total}</strong>{' '}
                        ({examScoreSummary.answeredCount} answered)
                      </p>
                    )}
                    <p className="muted-text">
                      Session ID: <code>{sessionId}</code> &bull; Total Warnings: {warningCount}
                    </p>
                    <div className="overlay-actions">
                      <button type="button" className="btn btn-primary" onClick={handleOpenReviewer}>
                        Open Reviewer Dashboard
                      </button>
                      <button type="button" className="btn btn-secondary" onClick={handleResetToSetup}>
                        Start New Session
                      </button>
                    </div>
                  </div>
                )}

                {!examTerminated && !examCompleted && examMode === 'google-form' && (
                  <iframe
                    src={googleFormUrl}
                    className="exam-iframe"
                    allowFullScreen
                    title="Embedded Assessment Form"
                  />
                )}

                {!examTerminated && !examCompleted && examMode === 'built-in' && (
                  <div className="builtin-exam">
                    <div className="builtin-exam-header">
                      <div>
                        <h2>{examTitle}</h2>
                        <p className="muted-text small-note">
                          Answered {Object.keys(answers).length} of {SAMPLE_EXAM_QUESTIONS.length} questions
                        </p>
                      </div>
                      <button type="button" className="btn btn-primary" onClick={handleFinishExam}>
                        Submit Answers
                      </button>
                    </div>

                    <div className="questions-list">
                      {SAMPLE_EXAM_QUESTIONS.map((q, index) => (
                        <fieldset key={q.id} className="question-card">
                          <legend>
                            Q{index + 1}. {q.question}
                          </legend>
                          <div className="options-stack">
                            {q.options.map((opt, optIdx) => (
                              <label key={opt} className="option-row">
                                <input
                                  type="radio"
                                  name={q.id}
                                  checked={answers[q.id] === optIdx}
                                  onChange={() =>
                                    setAnswers(prev => ({
                                      ...prev,
                                      [q.id]: optIdx,
                                    }))
                                  }
                                />
                                <span>{opt}</span>
                              </label>
                            ))}
                          </div>
                        </fieldset>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            </div>
          </div>
        )}

        {stage === 'review' && <ReviewerDashboard initialSessionId={sessionId} />}
      </main>

      <footer className="app-footer">
        Privacy-Aware Browser AI Proctoring System &bull; Client-Side Inference with TensorFlow.js (COCO-SSD &amp; PoseNet)
      </footer>
    </div>
  );
}

export default App;
