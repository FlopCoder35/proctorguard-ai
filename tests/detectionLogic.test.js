import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SuspicionTracker,
  analyzePose,
  classifyObjects,
  isFrameObstructed,
} from '../src/utils/detectionLogic.js';

test('classifyObjects catches mobile phones, extra screens/laptops, books, and people', () => {
  const result = classifyObjects([
    { class: 'person', score: 0.91, bbox: [100, 40, 200, 300] },
    { class: 'cell phone', score: 0.34, bbox: [150, 180, 40, 80] },
    { class: 'laptop', score: 0.55, bbox: [80, 220, 120, 90] },
    { class: 'book', score: 0.62, bbox: [10, 240, 90, 60] },
    { class: 'cell phone', score: 0.15, bbox: [10, 10, 20, 20] },
  ]);

  assert.equal(result.personCount, 1);
  assert.equal(result.cellphoneDetected, true);
  assert.equal(result.laptopCount, 1);
  assert.equal(result.extraDeviceDetected, true);
  assert.equal(result.bookDetected, true);

  const tvScreen = classifyObjects([{ class: 'tv', score: 0.51, bbox: [40, 60, 150, 120] }]);
  assert.equal(tvScreen.extraDeviceDetected, true);
});

test('analyzePose detects centered, left/right yaw, one-eye profile turns, downward gaze, and leaning away', () => {
  const centeredPose = {
    keypoints: [
      { part: 'nose', score: 0.95, position: { x: 240, y: 150 } },
      { part: 'leftEye', score: 0.95, position: { x: 270, y: 120 } },
      { part: 'rightEye', score: 0.95, position: { x: 210, y: 120 } },
      { part: 'leftEar', score: 0.9, position: { x: 295, y: 122 } },
      { part: 'rightEar', score: 0.9, position: { x: 185, y: 122 } },
      { part: 'leftShoulder', score: 0.9, position: { x: 340, y: 260 } },
      { part: 'rightShoulder', score: 0.9, position: { x: 140, y: 260 } },
    ],
  };

  const centered = analyzePose(centeredPose, { videoWidth: 480, videoHeight: 360, baselineEyeDist: 60 });
  assert.equal(centered.headDirection, 'Looking Center');
  assert.equal(centered.isTurned, false);
  assert.equal(centered.isLookingDown, false);
  assert.equal(centered.isLeaningAway, false);

  // Profile turn: one eye becomes occluded while turning left
  const profileLeft = analyzePose({
    keypoints: [
      { part: 'nose', score: 0.85, position: { x: 170, y: 150 } },
      { part: 'leftEye', score: 0.85, position: { x: 220, y: 125 } },
      { part: 'rightEye', score: 0.12, position: { x: 155, y: 125 } },
    ],
  });
  assert.equal(profileLeft.headDirection, 'Looking Left');
  assert.equal(profileLeft.isTurned, true);

  // Profile turn right
  const profileRight = analyzePose({
    keypoints: [
      { part: 'nose', score: 0.85, position: { x: 310, y: 150 } },
      { part: 'leftEye', score: 0.15, position: { x: 320, y: 125 } },
      { part: 'rightEye', score: 0.85, position: { x: 255, y: 125 } },
    ],
  });
  assert.equal(profileRight.headDirection, 'Looking Right');
  assert.equal(profileRight.isTurned, true);

  const lookingDown = analyzePose({
    keypoints: [
      { part: 'nose', score: 0.95, position: { x: 240, y: 210 } },
      { part: 'leftEye', score: 0.95, position: { x: 270, y: 180 } },
      { part: 'rightEye', score: 0.95, position: { x: 210, y: 180 } },
      { part: 'leftEar', score: 0.9, position: { x: 295, y: 135 } },
      { part: 'rightEar', score: 0.9, position: { x: 185, y: 135 } },
    ],
  });
  assert.equal(lookingDown.isLookingDown, true);
  assert.equal(lookingDown.headDirection, 'Looking Down');

  const leanedBack = analyzePose(
    {
      keypoints: [
        { part: 'nose', score: 0.95, position: { x: 240, y: 150 } },
        { part: 'leftEye', score: 0.95, position: { x: 252, y: 138 } },
        { part: 'rightEye', score: 0.95, position: { x: 228, y: 138 } },
      ],
    },
    { videoWidth: 480, videoHeight: 360, baselineEyeDist: 60 },
  );
  assert.equal(leanedBack.isLeaningAway, true);
});

test('isFrameObstructed flags black or uniform frames and allows normal contrast', () => {
  const darkPixels = new Uint8ClampedArray(64 * 4).fill(0);
  assert.equal(isFrameObstructed(darkPixels).obstructed, true);

  const uniformGray = new Uint8ClampedArray(64 * 4);
  for (let i = 0; i < uniformGray.length; i += 4) {
    uniformGray[i] = 120;
    uniformGray[i + 1] = 120;
    uniformGray[i + 2] = 120;
    uniformGray[i + 3] = 255;
  }
  assert.equal(isFrameObstructed(uniformGray).obstructed, true);

  const textured = new Uint8ClampedArray(64 * 4);
  for (let i = 0; i < textured.length; i += 4) {
    const val = (i / 4) % 2 === 0 ? 40 : 210;
    textured[i] = val;
    textured[i + 1] = val;
    textured[i + 2] = val;
    textured[i + 3] = 255;
  }
  assert.equal(isFrameObstructed(textured).obstructed, false);
});

test('SuspicionTracker filters single-frame jitter and triggers fast on repeated phone/device/head cues', () => {
  const tracker = new SuspicionTracker({ cooldownMs: 3000 });

  // Single head-turn fidget does not trigger formal warning
  assert.equal(tracker.evaluate(['head_turned'], 1000).triggered, false);
  assert.equal(tracker.evaluate(['head_turned'], 1300).triggered, false);

  // 3rd head turn hit within 4.5s triggers
  const headWarn = tracker.evaluate(['head_turned'], 1600);
  assert.equal(headWarn.triggered, true);
  assert.deepEqual(headWarn.warningTypes, ['Person Not Centered']);

  // Cooldown suppresses immediate hits
  assert.equal(tracker.evaluate(['cellphone'], 2000).triggered, false);
  assert.equal(tracker.evaluate(['cellphone'], 2300).triggered, false);

  // After 3000ms cooldown, 2 phone hits trigger quickly
  assert.equal(tracker.evaluate(['cellphone'], 4700).triggered, false);
  const phoneWarn = tracker.evaluate(['cellphone'], 4900);
  assert.equal(phoneWarn.triggered, true);
  assert.deepEqual(phoneWarn.warningTypes, ['Cellphone Detected']);
});
