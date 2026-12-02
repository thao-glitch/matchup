/**
 * CameraCapture — the in-app camera for the composer.
 *
 * The heavy lifting lives in `lib/camera.ts`; this component is the modal
 * shell: permission/error states, front/rear or webcam switching, the
 * studio-enhance toggle, and photo/video capture. It hands back a plain
 * `File`, so the composer's existing upload path works unchanged.
 *
 * Everything is released on close/unmount — the camera light never stays on
 * because a modal was dismissed.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CameraError,
  cameraSupported,
  capturePhoto,
  hasMultipleCameras,
  listCameras,
  startCamera,
  startRecording,
  stopStream,
  type CameraDevice,
  type CameraFacing,
  type CameraRecording,
} from '../lib/camera';
import { AlertIcon, CamIcon, SpinnerIcon, VideoIcon } from './icons';

type CaptureKind = 'image' | 'video';

interface Props {
  open: boolean;
  /** Which capture mode to open in. */
  kind: CaptureKind;
  onClose: () => void;
  /** Receives the captured still/clip plus the mode it was taken in. */
  onCapture: (file: File, kind: CaptureKind) => void;
}

const MAX_CLIP_SECONDS = 60;

function extensionFor(type: string): string {
  if (type.includes('mp4')) return 'mp4';
  if (type.includes('quicktime')) return 'mov';
  return 'webm';
}

export default function CameraCapture({ open, kind, onClose, onCapture }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recordingRef = useRef<CameraRecording | null>(null);
  const sessionRef = useRef(0);

  const [mode, setMode] = useState<CaptureKind>(kind);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<CameraDevice[]>([]);
  const [deviceId, setDeviceId] = useState<string | undefined>(undefined);
  const [facing, setFacing] = useState<CameraFacing>('user');
  const [enhance, setEnhance] = useState(true);
  const [mic, setMic] = useState(true);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (open) setMode(kind);
  }, [open, kind]);

  /** Start (or restart) the stream, cancelling any older start. */
  const beginStream = useCallback(
    async (nextFacing: CameraFacing, nextDeviceId?: string) => {
      const session = sessionRef.current + 1;
      sessionRef.current = session;
      stopStream(streamRef.current);
      streamRef.current = null;
      setError(null);
      setStarting(true);

      if (!cameraSupported()) {
        setStarting(false);
        setError(
          'This browser cannot access a camera. You can still upload a photo or video from your device.',
        );
        return;
      }

      let timer: number | undefined;
      try {
        const stream = await Promise.race([
          startCamera({ facing: nextFacing, deviceId: nextDeviceId }),
          new Promise<never>((_, reject) => {
            timer = window.setTimeout(
              () =>
                reject(
                  new CameraError(
                    'unknown',
                    'The camera did not respond. Check camera permissions, or upload a photo/video instead.',
                  ),
                ),
              12000,
            );
          }),
        ]);
        if (timer) window.clearTimeout(timer);
        if (sessionRef.current !== session) {
          stopStream(stream);
          return;
        }
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        setStarting(false);
        // Labels are only exposed after permission, so enumerate now.
        const found = await listCameras();
        if (sessionRef.current === session) setDevices(found);
      } catch (err) {
        if (timer) window.clearTimeout(timer);
        if (sessionRef.current !== session) return;
        setStarting(false);
        setError(
          err instanceof CameraError
            ? err.message
            : 'The camera could not be started. You can still upload a file instead.',
        );
      }
    },
    [],
  );

  // Open → start; close/unmount → release everything.
  useEffect(() => {
    if (!open) return;
    setDevices([]);
    setDeviceId(undefined);
    setElapsed(0);
    setRecording(false);
    recordingRef.current?.cancel();
    recordingRef.current = null;
    void beginStream(facing);

    return () => {
      sessionRef.current += 1;
      recordingRef.current?.cancel();
      recordingRef.current = null;
      stopStream(streamRef.current);
      streamRef.current = null;
    };
    // `facing` deliberately not a dependency: flipping restarts explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, beginStream]);

  // Recording timer + hard cap.
  useEffect(() => {
    if (!recording) return;
    const started = Date.now();
    const tick = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 250);
    return () => window.clearInterval(tick);
  }, [recording]);

  const finishRecording = useCallback(async () => {
    const rec = recordingRef.current;
    if (!rec) return;
    recordingRef.current = null;
    setRecording(false);
    setBusy(true);
    try {
      const blob = await rec.stop();
      // MediaRecorder reports codec-suffixed types (video/webm;codecs=…), but
      // the upload path looks up the exact MIME. Normalise to the container.
      const type = blob.type.includes('mp4') ? 'video/mp4' : 'video/webm';
      const file = new File([blob], `camera-${Date.now()}.${extensionFor(type)}`, { type });
      onCapture(file, 'video');
      onClose();
    } catch (err) {
      setError(err instanceof CameraError ? err.message : 'The recording could not be saved.');
    } finally {
      setBusy(false);
    }
  }, [onCapture, onClose]);

  // Auto-stop when the clip hits the cap.
  useEffect(() => {
    if (recording && elapsed >= MAX_CLIP_SECONDS) void finishRecording();
  }, [recording, elapsed, finishRecording]);

  async function shoot() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    setBusy(true);
    try {
      const blob = await capturePhoto(video, { enhance });
      const file = new File([blob], `camera-${Date.now()}.jpg`, { type: 'image/jpeg' });
      onCapture(file, 'image');
      onClose();
    } catch (err) {
      setError(err instanceof CameraError ? err.message : 'The photo could not be captured.');
    } finally {
      setBusy(false);
    }
  }

  async function startClip() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    setError(null);
    setElapsed(0);
    try {
      const rec = await startRecording(video, { enhance, audio: mic });
      recordingRef.current = rec;
      setRecording(true);
    } catch (err) {
      setError(err instanceof CameraError ? err.message : 'Recording could not start.');
    }
  }

  function flip() {
    const next: CameraFacing = facing === 'user' ? 'environment' : 'user';
    setFacing(next);
    setDeviceId(undefined);
    void beginStream(next);
  }

  function chooseDevice(next: string) {
    setDeviceId(next || undefined);
    void beginStream(facing, next || undefined);
  }

  if (!open) return null;

  const multiple = hasMultipleCameras(devices);
  const mirrored = !deviceId && facing === 'user';

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Camera"
    >
      <div className="card w-full max-w-lg overflow-hidden p-0">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <CamIcon className="h-4 w-4" /> Camera
          </p>
          <button type="button" className="btn btn-ghost px-3 py-1.5 text-xs" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="relative bg-black">
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            className={`aspect-video w-full object-cover ${mirrored ? '-scale-x-100' : ''} ${
              enhance ? 'brightness-105 contrast-110 saturate-105' : ''
            }`}
          />
          {(starting || busy) && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/50 text-xs text-white">
              <SpinnerIcon className="mr-2 h-4 w-4" /> {busy ? 'Saving…' : 'Starting camera…'}
            </div>
          )}
          {recording && (
            <div className="absolute left-3 top-3 flex items-center gap-2 rounded-full bg-black/70 px-3 py-1 text-xs font-semibold text-white">
              <span className="h-2 w-2 animate-pulse rounded-full bg-danger" />
              {String(Math.floor(elapsed / 60)).padStart(2, '0')}:
              {String(elapsed % 60).padStart(2, '0')} / {MAX_CLIP_SECONDS}s
            </div>
          )}
          {error && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/85 px-6 text-center">
              <AlertIcon className="h-7 w-7 text-warn" />
              <p className="max-w-sm text-sm leading-relaxed text-white">{error}</p>
              <div className="flex gap-2">
                {!error.startsWith('This browser') && (
                  <button
                    type="button"
                    className="btn btn-ghost px-3 py-1.5 text-xs"
                    onClick={() => void beginStream(facing, deviceId)}
                  >
                    Try again
                  </button>
                )}
                <button type="button" className="btn btn-primary px-3 py-1.5 text-xs" onClick={onClose}>
                  Upload instead
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-pressed={mode === 'image'}
              className={`btn px-3 py-1.5 text-xs ${mode === 'image' ? 'btn-primary' : 'btn-ghost'}`}
              disabled={recording || busy}
              onClick={() => setMode('image')}
            >
              <CamIcon className="h-4 w-4" /> Photo
            </button>
            <button
              type="button"
              aria-pressed={mode === 'video'}
              className={`btn px-3 py-1.5 text-xs ${mode === 'video' ? 'btn-primary' : 'btn-ghost'}`}
              disabled={recording || busy}
              onClick={() => setMode('video')}
            >
              <VideoIcon className="h-4 w-4" /> Video
            </button>

            <span className="flex-1" />

            <label className="flex items-center gap-1.5 text-xs text-muted">
              <input
                type="checkbox"
                className="h-4 w-4 accent-accent"
                checked={enhance}
                disabled={recording}
                onChange={(event) => setEnhance(event.target.checked)}
              />
              Studio enhance
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {multiple ? (
              <select
                className="field w-auto flex-1 py-1.5 text-xs"
                aria-label="Camera"
                value={deviceId ?? ''}
                disabled={recording || busy}
                onChange={(event) => chooseDevice(event.target.value)}
              >
                <option value="">Default camera</option>
                {devices.map((device) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-xs text-muted">
                {deviceId ? devices.find((d) => d.deviceId === deviceId)?.label : 'Default camera'}
              </span>
            )}
            <button
              type="button"
              className="btn btn-ghost px-3 py-1.5 text-xs"
              disabled={recording || busy || starting}
              onClick={flip}
            >
              Flip camera
            </button>
            {mode === 'video' && (
              <label className="flex items-center gap-1.5 text-xs text-muted">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-accent"
                  checked={mic}
                  disabled={recording}
                  onChange={(event) => setMic(event.target.checked)}
                />
                Mic
              </label>
            )}
          </div>

          <div className="flex items-center justify-center pt-1">
            {mode === 'image' ? (
              <button
                type="button"
                className="btn btn-primary px-6 py-3"
                disabled={starting || busy || Boolean(error)}
                onClick={() => void shoot()}
              >
                <CamIcon className="h-5 w-5" /> Take photo
              </button>
            ) : recording ? (
              <button
                type="button"
                className="btn btn-danger px-6 py-3"
                disabled={busy}
                onClick={() => void finishRecording()}
              >
                Stop &amp; use clip
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary px-6 py-3"
                disabled={starting || busy || Boolean(error)}
                onClick={() => void startClip()}
              >
                <VideoIcon className="h-5 w-5" /> Start recording
              </button>
            )}
          </div>

          <p className="text-center text-[11px] leading-relaxed text-muted">
            Frames are upscaled and tone-mapped in the browser, so the saved file matches the
            preview. Videos record the enhanced canvas (up to {MAX_CLIP_SECONDS}s).
          </p>
        </div>
      </div>
    </div>
  );
}
