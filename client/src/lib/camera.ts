/**
 * Camera capture with a "studio enhance" pass.
 *
 * Browser cameras rarely look their best at the default 640×480: laptop
 * sensors are noisy and phone front cameras are soft. This module asks the
 * device for the largest sensible stream, upscales into a fixed 1080p canvas
 * with high-quality smoothing, and applies a gentle tone curve plus an
 * unsharp mask so the result looks intentional rather than webcam-flat.
 *
 * It is deliberately UI-free: `CameraCapture.tsx` owns the preview and the
 * buttons, while this file owns constraints, device discovery and the
 * canvas/MediaRecorder plumbing. Both photo and video go through the same
 * enhanced canvas, so a recorded clip matches the still preview.
 *
 * Failure modes are typed (`CameraError.code`) so the UI can say "no camera"
 * differently from "you blocked permission".
 */

export type CameraFacing = 'user' | 'environment';

export interface CameraDevice {
  deviceId: string;
  label: string;
}

export type CameraErrorCode =
  | 'unsupported'
  | 'no-camera'
  | 'permission'
  | 'busy'
  | 'unknown';

export class CameraError extends Error {
  code: CameraErrorCode;

  constructor(code: CameraErrorCode, message: string) {
    super(message);
    this.name = 'CameraError';
    this.code = code;
  }
}

/** True when this browser exposes a camera at all. */
export function cameraSupported(): boolean {
  return Boolean(
    typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function',
  );
}

/** Every video input the device will admit to (labels need permission once). */
export async function listCameras(): Promise<CameraDevice[]> {
  if (!cameraSupported() || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((device) => device.kind === 'videoinput')
      .map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || `Camera ${index + 1}`,
      }));
  } catch {
    return [];
  }
}

function mapCameraError(err: unknown): CameraError {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new CameraError(
      'permission',
      'Camera permission was blocked. Allow camera access in the browser and try again.',
    );
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return new CameraError('no-camera', 'No camera was found on this device.');
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return new CameraError(
      'busy',
      'The camera is already in use by another app. Close it and try again.',
    );
  }
  return new CameraError('unknown', 'The camera could not be started on this device.');
}

/**
 * Start the best stream this camera can give us. On phones `facingMode`
 * switches between the front and rear sensors; on a laptop/desktop the
 * `deviceId` from `listCameras()` picks between multiple webcams.
 */
export async function startCamera(options: {
  deviceId?: string;
  facing?: CameraFacing;
} = {}): Promise<MediaStream> {
  if (!cameraSupported()) {
    throw new CameraError('unsupported', 'This browser cannot access a camera.');
  }

  const video: MediaTrackConstraints = options.deviceId
    ? {
        deviceId: { exact: options.deviceId },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30, max: 60 },
      }
    : {
        facingMode: { ideal: options.facing ?? 'user' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30, max: 60 },
      };

  try {
    return await navigator.mediaDevices.getUserMedia({ audio: false, video });
  } catch (err) {
    // A desktop with one fixed webcam can reject `facingMode`; retry plainly
    // before declaring the camera missing.
    if (!options.deviceId) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        });
      } catch {
        /* fall through to the mapped error */
      }
    }
    throw mapCameraError(err);
  }
}

/** Stop every track so the camera light goes off. */
export function stopStream(stream: MediaStream | null | undefined): void {
  stream?.getTracks().forEach((track) => track.stop());
}

/** Draw a cover-cropped, tone-adjusted frame into a 2D context. */
export function drawEnhancedFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  width: number,
  height: number,
  enhance: boolean,
): void {
  const sourceWidth = video.videoWidth || width;
  const sourceHeight = video.videoHeight || height;
  const scale = Math.max(width / sourceWidth, height / sourceHeight);
  const cropWidth = width / scale;
  const cropHeight = height / scale;
  const sx = (sourceWidth - cropWidth) / 2;
  const sy = (sourceHeight - cropHeight) / 2;

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // A restrained curve: lift shadows a touch, add micro-contrast and keep
  // skin tones from going orange. Applied at capture time, not CSS-only, so
  // the recorded file and the still get the same look.
  ctx.filter = enhance
    ? 'brightness(1.05) contrast(1.1) saturate(1.06)'
    : 'none';
  ctx.drawImage(video, sx, sy, cropWidth, cropHeight, 0, 0, width, height);
  ctx.restore();
}

/**
 * Unsharp mask on the captured still. A 3×3 box blur is subtracted from the
 * original and a fraction added back, which recovers the edge definition a
 * low-quality sensor loses without the halos of a heavy sharpen filter.
 */
function sharpen(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  if (width < 2 || height < 2) return;
  let image: ImageData;
  try {
    image = ctx.getImageData(0, 0, width, height);
  } catch {
    return; // tainted canvas — skip rather than fail the capture
  }
  const src = image.data;
  const out = new Uint8ClampedArray(src);
  const amount = 0.55;

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const p = i + channel;
        const blur =
          (src[p - 4] + src[p + 4] + src[p - width * 4] + src[p + width * 4]) / 4;
        out[p] = src[p] + amount * (src[p] - blur);
      }
    }
  }
  image.data.set(out);
  ctx.putImageData(image, 0, 0);
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The camera frame could not be saved.'))),
      type,
      quality,
    );
  });
}

/**
 * Grab one enhanced still. `maxWidth` keeps a 4K sensor from producing a
 * 12-megapixel upload while still giving plenty of detail at 1080p/1440p.
 */
export async function capturePhoto(
  video: HTMLVideoElement,
  options: { enhance?: boolean; maxWidth?: number } = {},
): Promise<Blob> {
  const enhance = options.enhance !== false;
  const maxWidth = options.maxWidth ?? 1920;
  const sourceWidth = video.videoWidth || 1280;
  const sourceHeight = video.videoHeight || 720;
  const scale = Math.min(1, maxWidth / sourceWidth);
  const width = Math.max(2, Math.round(sourceWidth * scale));
  const height = Math.max(2, Math.round(sourceHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: enhance });
  if (!ctx) throw new CameraError('unknown', 'The camera frame could not be processed.');

  drawEnhancedFrame(ctx, video, width, height, enhance);
  if (enhance) sharpen(ctx, width, height);
  return canvasToBlob(canvas, 'image/jpeg', 0.94);
}

function pickVideoMime(): string {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  if (typeof MediaRecorder === 'undefined') return '';
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? '';
}

export interface CameraRecording {
  /** Finish and return the enhanced clip. */
  stop: () => Promise<Blob>;
  /** Abort and release the camera/mic immediately. */
  cancel: () => void;
  /** Live canvas, for an in-modal preview. */
  canvas: HTMLCanvasElement;
}

/**
 * Record the enhanced canvas (not the raw camera) so the clip carries the
 * same tone curve as the still. Audio is optional: if the mic is denied the
 * clip is still recorded silently rather than failing the whole take.
 */
export async function startRecording(
  video: HTMLVideoElement,
  options: {
    enhance?: boolean;
    width?: number;
    height?: number;
    fps?: number;
    audio?: boolean;
  } = {},
): Promise<CameraRecording> {
  if (typeof MediaRecorder === 'undefined') {
    throw new CameraError('unsupported', 'This browser cannot record video.');
  }
  const enhance = options.enhance !== false;
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const fps = options.fps ?? 30;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new CameraError('unknown', 'The camera frame could not be processed.');

  let frame = 0;
  const paint = () => {
    drawEnhancedFrame(ctx, video, width, height, enhance);
    frame = requestAnimationFrame(paint);
  };
  paint();

  const stream = canvas.captureStream(fps);
  let mic: MediaStream | null = null;
  if (options.audio !== false) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      mic.getAudioTracks().forEach((track) => stream.addTrack(track));
    } catch {
      mic = null; // silent clip beats no clip
    }
  }

  const mimeType = pickVideoMime();
  const recorder = new MediaRecorder(stream, {
    ...(mimeType ? { mimeType } : {}),
    videoBitsPerSecond: 6_000_000,
  });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  };
  recorder.start(250);

  let done = false;
  const release = () => {
    cancelAnimationFrame(frame);
    stopStream(stream);
    stopStream(mic);
  };

  return {
    canvas,
    stop: () =>
      new Promise<Blob>((resolve, reject) => {
        if (done) {
          reject(new CameraError('unknown', 'This recording has already finished.'));
          return;
        }
        recorder.onstop = () => {
          done = true;
          release();
          resolve(new Blob(chunks, { type: recorder.mimeType || 'video/webm' }));
        };
        recorder.onerror = () => {
          done = true;
          release();
          reject(new CameraError('unknown', 'The video recording failed.'));
        };
        if (recorder.state !== 'inactive') recorder.stop();
      }),
    cancel: () => {
      if (done) return;
      done = true;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        /* already stopped */
      }
      release();
    },
  };
}

/** Best-effort rear/front flip support, with a clear answer for desktops. */
export function hasMultipleCameras(devices: CameraDevice[]): boolean {
  return devices.length > 1;
}
