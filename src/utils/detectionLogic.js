export const ANOMALY_RULES = {
  cellphone: {
    key: 'cellphone',
    label: 'Cellphone Detected',
    requiredHits: 2,
    windowMs: 4000,
    severity: 'high',
  },
  extra_device: {
    key: 'extra_device',
    label: 'Unauthorized Screen / Device Detected',
    requiredHits: 2,
    windowMs: 4000,
    severity: 'high',
  },
  multiple_people: {
    key: 'multiple_people',
    label: 'Multiple People Detected',
    requiredHits: 2,
    windowMs: 4000,
    severity: 'high',
  },
  book: {
    key: 'book',
    label: 'Book / Notes Detected',
    requiredHits: 3,
    windowMs: 5000,
    severity: 'medium',
  },
  camera_obstructed: {
    key: 'camera_obstructed',
    label: 'Camera Obstructed or Disabled',
    requiredHits: 3,
    windowMs: 4000,
    severity: 'high',
  },
  no_person: {
    key: 'no_person',
    label: 'No Person Detected',
    requiredHits: 3,
    windowMs: 5000,
    severity: 'medium',
  },
  head_turned: {
    key: 'head_turned',
    label: 'Person Not Centered',
    requiredHits: 3,
    windowMs: 4500,
    severity: 'medium',
  },
  looking_down: {
    key: 'looking_down',
    label: 'Repeated Downward Gaze',
    requiredHits: 3,
    windowMs: 4500,
    severity: 'medium',
  },
  leaning_away: {
    key: 'leaning_away',
    label: 'Leaning Away From Camera',
    requiredHits: 3,
    windowMs: 4500,
    severity: 'low',
  },
};

/**
 * Filter and group COCO-SSD predictions into structured proctoring flags.
 */
export function classifyObjects(predictions = [], options = {}) {
  const {
    personThreshold = 0.45,
    phoneThreshold = 0.28,
    laptopThreshold = 0.42,
    tvThreshold = 0.45,
    remoteThreshold = 0.45,
    bookThreshold = 0.5,
  } = options;

  let cellphoneDetected = false;
  let personCount = 0;
  let laptopCount = 0;
  let extraScreenCount = 0;
  let bookCount = 0;
  let primaryPersonBox = null;
  let maxPersonArea = 0;
  const boxes = [];

  for (const pred of predictions) {
    if (!pred || !Array.isArray(pred.bbox)) continue;
    const [, , w, h] = pred.bbox;

    if (pred.class === 'cell phone' && pred.score >= phoneThreshold) {
      cellphoneDetected = true;
      boxes.push({
        label: `Cellphone (${Math.round(pred.score * 100)}%)`,
        color: '#dc2626',
        bbox: pred.bbox,
        type: 'cellphone',
        score: pred.score,
      });
    } else if (pred.class === 'person' && pred.score >= personThreshold) {
      personCount += 1;
      const area = w * h;
      if (area > maxPersonArea) {
        maxPersonArea = area;
        primaryPersonBox = pred.bbox;
      }
      boxes.push({
        label: `Person (${Math.round(pred.score * 100)}%)`,
        color: '#16a34a',
        bbox: pred.bbox,
        type: 'person',
        score: pred.score,
      });
    } else if (pred.class === 'laptop' && pred.score >= laptopThreshold) {
      laptopCount += 1;
      extraScreenCount += 1;
      boxes.push({
        label: `Extra Laptop (${Math.round(pred.score * 100)}%)`,
        color: '#ea580c',
        bbox: pred.bbox,
        type: 'extra_device',
        score: pred.score,
      });
    } else if (pred.class === 'tv' && pred.score >= tvThreshold) {
      extraScreenCount += 1;
      boxes.push({
        label: `Extra Screen (${Math.round(pred.score * 100)}%)`,
        color: '#ea580c',
        bbox: pred.bbox,
        type: 'extra_device',
        score: pred.score,
      });
    } else if (pred.class === 'remote' && pred.score >= remoteThreshold) {
      extraScreenCount += 1;
      boxes.push({
        label: `Handheld Device (${Math.round(pred.score * 100)}%)`,
        color: '#ea580c',
        bbox: pred.bbox,
        type: 'extra_device',
        score: pred.score,
      });
    } else if (pred.class === 'book' && pred.score >= bookThreshold) {
      bookCount += 1;
      boxes.push({
        label: `Book (${Math.round(pred.score * 100)}%)`,
        color: '#ca8a04',
        bbox: pred.bbox,
        type: 'book',
        score: pred.score,
      });
    }
  }

  return {
    cellphoneDetected,
    personCount,
    laptopCount,
    extraDeviceDetected: extraScreenCount > 0,
    extraLaptopDetected: laptopCount > 1,
    bookCount,
    bookDetected: bookCount > 0,
    primaryPersonBox,
    boxes,
  };
}

/**
 * Analyze PoseNet single-pose keypoints for head turning, downward gaze, and leaning away.
 * Handles both-eyes-visible yaws AND strong profile head turns where one eye becomes occluded.
 */
export function analyzePose(pose, options = {}) {
  const {
    videoWidth = 480,
    videoHeight = 360,
    baselineEyeDist = null,
    minKeypointScore = 0.32,
  } = options;

  const fallback = {
    headDirection: 'Unknown',
    isTurned: false,
    isLookingDown: false,
    isLeaningAway: false,
    eyeDist: null,
    keypoints: [],
  };

  if (!pose || !Array.isArray(pose.keypoints)) {
    return fallback;
  }

  const byPart = new Map();
  for (const kp of pose.keypoints) {
    byPart.set(kp.part, kp);
  }

  const nose = byPart.get('nose');
  const leftEye = byPart.get('leftEye');
  const rightEye = byPart.get('rightEye');
  const leftEar = byPart.get('leftEar');
  const rightEar = byPart.get('rightEar');
  const leftShoulder = byPart.get('leftShoulder');
  const rightShoulder = byPart.get('rightShoulder');

  const hasNose = Boolean(nose && nose.score >= minKeypointScore);
  const hasLeftEye = Boolean(leftEye && leftEye.score >= minKeypointScore);
  const hasRightEye = Boolean(rightEye && rightEye.score >= minKeypointScore);

  // Profile turn: nose and only one eye are clearly visible while the far eye is occluded
  if (hasNose && (hasLeftEye !== hasRightEye)) {
    const visibleEye = hasLeftEye ? leftEye : rightEye;
    const headDirection = nose.position.x < visibleEye.position.x ? 'Looking Left' : 'Looking Right';
    return {
      headDirection,
      isTurned: true,
      isLookingDown: false,
      isLeaningAway: false,
      eyeDist: null,
      keypoints: pose.keypoints,
    };
  }

  if (!hasNose || !hasLeftEye || !hasRightEye) {
    return {
      ...fallback,
      keypoints: pose.keypoints,
    };
  }

  const eyeDist = Math.hypot(
    leftEye.position.x - rightEye.position.x,
    leftEye.position.y - rightEye.position.y,
  );

  if (eyeDist < 8) {
    return {
      ...fallback,
      eyeDist,
      keypoints: pose.keypoints,
    };
  }

  const eyeMidX = (leftEye.position.x + rightEye.position.x) / 2;
  const eyeMidY = (leftEye.position.y + rightEye.position.y) / 2;
  const minEyeX = Math.min(leftEye.position.x, rightEye.position.x);
  const maxEyeX = Math.max(leftEye.position.x, rightEye.position.x);
  const yawOffset = (nose.position.x - eyeMidX) / eyeDist;

  let headDirection = 'Looking Center';
  let isTurned = false;
  let isLookingDown = false;
  let isLeaningAway = false;

  if (nose.position.x <= minEyeX + eyeDist * 0.08 || yawOffset < -0.3) {
    headDirection = 'Looking Left';
    isTurned = true;
  } else if (nose.position.x >= maxEyeX - eyeDist * 0.08 || yawOffset > 0.3) {
    headDirection = 'Looking Right';
    isTurned = true;
  }

  const earsValid = leftEar && rightEar && leftEar.score >= 0.3 && rightEar.score >= 0.3;
  if (earsValid) {
    const earMidY = (leftEar.position.y + rightEar.position.y) / 2;
    const pitchRatio = (eyeMidY - earMidY) / eyeDist;
    if (pitchRatio > 0.38) {
      isLookingDown = true;
    }
  }

  const shouldersValid =
    leftShoulder &&
    rightShoulder &&
    leftShoulder.score >= 0.35 &&
    rightShoulder.score >= 0.35;
  if (shouldersValid) {
    const shoulderMidY = (leftShoulder.position.y + rightShoulder.position.y) / 2;
    const shoulderWidth = Math.hypot(
      leftShoulder.position.x - rightShoulder.position.x,
      leftShoulder.position.y - rightShoulder.position.y,
    );
    if (shoulderWidth > 20) {
      const noseToShoulderRatio = (shoulderMidY - nose.position.y) / shoulderWidth;
      if (noseToShoulderRatio < 0.25) {
        isLookingDown = true;
      }
    }
  }

  if (isLookingDown && !isTurned) {
    headDirection = 'Looking Down';
  }

  if (baselineEyeDist && baselineEyeDist > 16 && eyeDist < baselineEyeDist * 0.55) {
    isLeaningAway = true;
  } else if (
    videoWidth > 0 &&
    videoHeight > 0 &&
    (nose.position.x < videoWidth * 0.1 ||
      nose.position.x > videoWidth * 0.9 ||
      nose.position.y > videoHeight * 0.88)
  ) {
    isLeaningAway = true;
  }

  return {
    headDirection,
    isTurned,
    isLookingDown,
    isLeaningAway,
    eyeDist,
    keypoints: pose.keypoints,
  };
}

/**
 * Sample RGBA image pixels to detect a covered, dark, or uniformly blocked webcam lens.
 */
export function isFrameObstructed(rgbaPixels, options = {}) {
  const { darkThreshold = 18, stdThreshold = 6, stride = 17 } = options;
  if (!rgbaPixels || rgbaPixels.length < 4) {
    return { obstructed: false, meanBrightness: 0, stdDev: 0 };
  }

  let sum = 0;
  let sumSq = 0;
  let count = 0;
  const step = Math.max(1, stride) * 4;

  for (let i = 0; i + 2 < rgbaPixels.length; i += step) {
    const lum = 0.299 * rgbaPixels[i] + 0.587 * rgbaPixels[i + 1] + 0.114 * rgbaPixels[i + 2];
    sum += lum;
    sumSq += lum * lum;
    count += 1;
  }

  if (count === 0) {
    return { obstructed: false, meanBrightness: 0, stdDev: 0 };
  }

  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);
  const stdDev = Math.sqrt(variance);
  const obstructed = mean < darkThreshold || stdDev < stdThreshold;

  return {
    obstructed,
    meanBrightness: Math.round(mean * 10) / 10,
    stdDev: Math.round(stdDev * 10) / 10,
  };
}

/**
 * Sliding-window N-in-M suspicion buffer to suppress single-frame jitter and avoid false positives.
 */
export class SuspicionTracker {
  constructor(options = {}) {
    this.rules = options.rules || ANOMALY_RULES;
    this.cooldownMs = options.cooldownMs ?? 3000;
    this.lastWarningAt = -Infinity;
    this.buffers = new Map();
  }

  reset() {
    this.lastWarningAt = -Infinity;
    this.buffers.clear();
  }

  evaluate(activeCueKeys = [], now = Date.now()) {
    const activeSet = new Set(activeCueKeys);
    const softCues = [];
    const triggeredRules = [];
    const inCooldown = now - this.lastWarningAt < this.cooldownMs;

    for (const [key, rule] of Object.entries(this.rules)) {
      const existing = this.buffers.get(key) || [];
      const pruned = existing.filter(ts => now - ts <= rule.windowMs);

      if (!inCooldown && activeSet.has(key)) {
        pruned.push(now);
      }

      if (pruned.length > 0) {
        this.buffers.set(key, pruned);
      } else {
        this.buffers.delete(key);
      }

      if (activeSet.has(key)) {
        softCues.push({
          key,
          label: rule.label,
          hits: Math.max(1, pruned.length),
          requiredHits: rule.requiredHits,
        });
      }

      if (!inCooldown && activeSet.has(key) && pruned.length >= rule.requiredHits) {
        triggeredRules.push(rule);
      }
    }

    if (triggeredRules.length > 0 && !inCooldown) {
      this.lastWarningAt = now;
      for (const rule of triggeredRules) {
        this.buffers.delete(rule.key);
      }
      return {
        triggered: true,
        warningTypes: triggeredRules.map(rule => rule.label),
        primaryAnomaly: triggeredRules[0].label,
        severity: triggeredRules.some(r => r.severity === 'high') ? 'high' : 'medium',
        softCues,
        inCooldown: false,
      };
    }

    return {
      triggered: false,
      warningTypes: [],
      primaryAnomaly: null,
      severity: null,
      softCues,
      inCooldown,
    };
  }
}
