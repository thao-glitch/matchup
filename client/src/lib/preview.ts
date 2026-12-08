/**
 * Create the blurred teaser stored next to a post's real media.
 *
 * The teaser is generated in the browser, before upload:
 *   1. draw the still (or a video frame) into a tiny canvas,
 *   2. scale that tiny canvas back up with smoothing and a blur filter,
 *   3. export a small JPEG.
 *
 * Because step 1 throws the detail away, the uploaded preview is irreversible:
 * it can be shown to someone who has not paid without leaking the original.
 * Rendering it client-side also keeps image/video decoding out of the API
 * function, which has no native image library on Vercel.
 */

const PREVIEW_WIDTH = 720;
const TINY_WIDTH = 48;

function canvasToFile(canvas: HTMLCanvasElement): Promise<File | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        resolve(new File([blob], 'preview.jpg', { type: 'image/jpeg' }));
      },
      'image/jpeg',
      0.72,
    );
  });
}

/** Draw a source frame at tiny size, then blow it back up with a blur. */
function blurToCanvas(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
): HTMLCanvasElement | null {
  if (!sourceWidth || !sourceHeight) return null;
  const ratio = sourceHeight / sourceWidth;
  const tiny = document.createElement('canvas');
  tiny.width = TINY_WIDTH;
  tiny.height = Math.max(1, Math.round(TINY_WIDTH * ratio));
  const tinyCtx = tiny.getContext('2d');
  if (!tinyCtx) return null;
  tinyCtx.drawImage(source, 0, 0, tiny.width, tiny.height);

  const out = document.createElement('canvas');
  out.width = Math.min(PREVIEW_WIDTH, Math.max(TINY_WIDTH, Math.round(sourceWidth)));
  out.height = Math.max(1, Math.round(out.width * ratio));
  const ctx = out.getContext('2d');
  if (!ctx) return null;
  // A little overscan hides the soft transparent edge a heavy blur leaves.
  const overscan = 1.12;
  const drawWidth = out.width * overscan;
  const drawHeight = out.height * overscan;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.filter = 'blur(18px)';
  ctx.drawImage(
    tiny,
    (out.width - drawWidth) / 2,
    (out.height - drawHeight) / 2,
    drawWidth,
    drawHeight,
  );
  return out;
}

function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('The image could not be read.'));
    };
    image.src = url;
  });
}

function loadVideoFrame(file: Blob): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    const cleanup = () => URL.revokeObjectURL(url);
    const fail = () => {
      cleanup();
      reject(new Error('The video could not be read.'));
    };
    video.onerror = fail;
    video.onloadedmetadata = () => {
      // A frame a little way in is more representative than a black intro.
      const target = Number.isFinite(video.duration)
        ? Math.min(Math.max(video.duration * 0.25, 0.1), 2)
        : 0.1;
      video.onseeked = () => {
        cleanup();
        resolve(video);
      };
      video.currentTime = target;
    };
    video.src = url;
  });
}

/**
 * Returns a small blurred JPEG, or null when the browser cannot decode the
 * file. Callers treat null as "publish without a preview" rather than failing
 * the whole post.
 */
export async function makeBlurredPreview(source: Blob): Promise<File | null> {
  try {
    if (source.type.startsWith('image/')) {
      const image = await loadImage(source);
      const canvas = blurToCanvas(image, image.naturalWidth, image.naturalHeight);
      return canvas ? canvasToFile(canvas) : null;
    }
    if (source.type.startsWith('video/')) {
      const video = await loadVideoFrame(source);
      const canvas = blurToCanvas(video, video.videoWidth, video.videoHeight);
      return canvas ? canvasToFile(canvas) : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Upgrade path for posts published before teasers existed: fetch the media
 * the owner is already allowed to read, then blur it. Returns null (never
 * throws) when the fetch or decode fails, so a silent upgrade can be dropped
 * without disturbing the page.
 *
 * `maxBytes` guards phones against downloading a huge original just to
 * produce a 50 KB teaser; oversized media simply keeps the placeholder.
 */
export async function previewFromMediaUrl(
  mediaUrl: string,
  maxBytes = 32 * 1024 * 1024,
): Promise<File | null> {
  try {
    const res = await fetch(mediaUrl, { cache: 'no-store' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size || blob.size > maxBytes) return null;
    return await makeBlurredPreview(blob);
  } catch {
    return null;
  }
}
