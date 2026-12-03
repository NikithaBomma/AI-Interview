import * as cocoSsd from '@tensorflow-models/coco-ssd';
import '@tensorflow/tfjs';

export type ProctorEvent =
  | 'NO_FACE'
  | 'MULTIPLE_FACES'
  | 'RESTRICTED_OBJECT'
  | 'TAB_SWITCH'
  | 'HEAVY_NOISE'
  | 'CANDIDATE_MOVEMENT';

/**
 * Text-To-Speech (TTS) Voice Alert helper.
 * Speaks an audible warning message through browser audio.
 */
export function speakVoiceWarning(text: string) {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel(); // stop any current speech
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1.0;
      utterance.pitch = 1.0;
      utterance.volume = 1.0;
      utterance.lang = 'en-US';
      window.speechSynthesis.speak(utterance);
    } catch (err) {
      console.warn('[Proctoring] Voice warning error:', err);
    }
  }
}

export class ProctoringService {
  private model: cocoSsd.ObjectDetection | null = null;
  private intervalId: NodeJS.Timeout | null = null;
  private onEventFlagged: (event: ProctorEvent, snapshot?: string) => void;
  private previousPersonBox: [number, number, number, number] | null = null;
  private lastMovementCaptureTime = 0;
  private isDetecting = false;

  // Audio proctoring fields
  private audioContext: AudioContext | null = null;
  private audioAnalyser: AnalyserNode | null = null;
  private audioStreamSource: MediaStreamAudioSourceNode | null = null;

  constructor(onEventFlagged: (event: ProctorEvent, snapshot?: string) => void) {
    this.onEventFlagged = onEventFlagged;
  }

  async initialize() {
    this.model = await cocoSsd.load();
    console.log('Proctoring models loaded');
  }

  startProctoring(videoElement: HTMLVideoElement, stream?: MediaStream) {
    if (stream && typeof window !== 'undefined') {
      try {
        const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
        this.audioContext = new AudioContextClass();
        this.audioAnalyser = this.audioContext.createAnalyser();
        this.audioStreamSource = this.audioContext.createMediaStreamSource(stream);
        this.audioStreamSource.connect(this.audioAnalyser);
        this.audioAnalyser.fftSize = 256;
      } catch (err) {
        console.warn('[Proctoring] Failed to initialize audio analysis:', err);
      }
    }

    this.intervalId = setInterval(async () => {
      if (this.isDetecting) return;
      this.isDetecting = true;
      try {
      // 1. Video detection
      if (videoElement && videoElement.readyState === 4 && this.model) {
        const predictions = await this.model.detect(videoElement);
        
        let personCount = 0;
        let restrictedObjectDetected = false;
        let personBox: [number, number, number, number] | null = null;
        let personScore = 0.6;
        
        for (const p of predictions) {
          if (p.class === 'person') {
            personCount++;
            if (p.score > personScore) {
              personScore = p.score;
              personBox = p.bbox;
            }
          }
          // COCO-SSD classes: 'cell phone', 'laptop', 'book'
          if (['cell phone', 'laptop', 'book'].includes(p.class)) {
            restrictedObjectDetected = true;
          }
        }

        if (personCount === 0) {
          this.triggerEvent('NO_FACE', videoElement);
        } else if (personCount > 1) {
          this.triggerEvent('MULTIPLE_FACES', videoElement);
        }

        if (personCount === 1 && personBox) {
          const [x, y, width, height] = personBox;
          const previous = this.previousPersonBox;
          const now = Date.now();
          if (previous) {
            const centerShift = Math.hypot(
              x + width / 2 - (previous[0] + previous[2] / 2),
              y + height / 2 - (previous[1] + previous[3] / 2)
            );
            const frameDiagonal = Math.hypot(videoElement.videoWidth, videoElement.videoHeight);
            const areaRatio = (width * height) / Math.max(previous[2] * previous[3], 1);
            const movedSignificantly = centerShift > frameDiagonal * 0.15 || areaRatio > 1.5 || areaRatio < 1 / 1.5;

            if (movedSignificantly && now - this.lastMovementCaptureTime >= 8000) {
              this.lastMovementCaptureTime = now;
              this.triggerEvent('CANDIDATE_MOVEMENT', videoElement);
              this.previousPersonBox = personBox;
            }
          } else {
            this.previousPersonBox = personBox;
          }
        } else {
          this.previousPersonBox = null;
        }

        if (restrictedObjectDetected) {
          this.triggerEvent('RESTRICTED_OBJECT', videoElement);
        }
      }

      // 2. Audio noise detection
      if (this.audioAnalyser) {
        const dataArray = new Uint8Array(this.audioAnalyser.frequencyBinCount);
        this.audioAnalyser.getByteFrequencyData(dataArray);
        const sum = dataArray.reduce((a, b) => a + b, 0);
        const average = sum / dataArray.length;

        // If average volume exceeds threshold (e.g. 45), flag heavy noise
        if (average > 45) {
          console.warn('[Proctoring] Heavy noise detected:', average);
          this.triggerEvent('HEAVY_NOISE', videoElement);
        }
      }
      } finally {
        this.isDetecting = false;
      }
    }, 3000);
  }

  private triggerEvent(type: ProctorEvent, video?: HTMLVideoElement) {
    let snapshot: string | undefined;
    try {
      if (video && video.readyState === 4) {
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth || 640;
        canvas.height = video.videoHeight || 480;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(video, 0, 0, canvas.width, canvas.height);
        snapshot = canvas.toDataURL('image/jpeg', 0.5);
      }
    } catch (e) {
      console.warn('[Proctoring] Failed to capture snapshot for event:', type, e);
    }

    this.onEventFlagged(type, snapshot);
  }

  stopProctoring() {
    if (this.intervalId) clearInterval(this.intervalId);
    this.intervalId = null;
    this.previousPersonBox = null;
    try {
      this.audioStreamSource?.disconnect();
      this.audioContext?.close();
    } catch (e) {}
  }
}
