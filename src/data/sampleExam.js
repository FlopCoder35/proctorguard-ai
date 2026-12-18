export const DEFAULT_GOOGLE_FORM_URL =
  'https://docs.google.com/forms/d/e/1FAIpQLSe45kY12MgM8Gd-UoDGq7-3opt4LNO6WQwUzGenCas6naR6Jw/viewform';

export const SAMPLE_EXAM_QUESTIONS = [
  {
    id: 'q1',
    question: 'Which TensorFlow.js model is primarily used in this system for real-time object detection such as mobile phones and multiple persons?',
    options: [
      'PoseNet',
      'COCO-SSD',
      'BERT-Base',
      'K-Means Clustering',
    ],
    correctIndex: 1,
  },
  {
    id: 'q2',
    question: 'Why does client-side browser inference improve student privacy compared to cloud-based proctoring?',
    options: [
      'Raw continuous video streams never leave the student device',
      'It disables webcam permissions during the entire assessment',
      'It uploads all webcam frames to an external GPU cluster',
      'It requires a paid browser extension for video compression',
    ],
    correctIndex: 0,
  },
  {
    id: 'q3',
    question: 'What is the purpose of using an N-in-M sliding suspicion buffer before issuing a formal warning?',
    options: [
      'To increase video resolution above 4K',
      'To reduce false positives caused by single-frame glitches or natural fidgeting',
      'To permanently delete all captured snapshots',
      'To bypass browser security policies',
    ],
    correctIndex: 1,
  },
  {
    id: 'q4',
    question: 'Which browser Web API allows capturing live webcam video frames into an HTML5 Canvas?',
    options: [
      'navigator.mediaDevices.getUserMedia()',
      'window.localStorage.getItem()',
      'document.querySelectorAll()',
      'navigator.geolocation.watchPosition()',
    ],
    correctIndex: 0,
  },
  {
    id: 'q5',
    question: 'How does storing timestamped anomaly snapshots support academic fairness during remote exams?',
    options: [
      'It issues final grades automatically without faculty input',
      'It forces continuous cloud video recording',
      'It provides explainable evidence so human reviewers and students can verify or appeal flags',
      'It blocks the student from viewing their own exam score',
    ],
    correctIndex: 2,
  },
];
