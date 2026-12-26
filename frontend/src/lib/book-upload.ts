import { t } from '@/locales';
const UPLOAD_IDLE_MS = 60_000;
const RESPONSE_WAIT_MS = 120_000;

// Fetch has no upload progress events. Only this multipart endpoint needs XHR.
export async function postBookFile(
  file: File,
  signal?: AbortSignal,
  onProgress?: (bytes: number) => void,
): Promise<Response> {
  if (import.meta.env.MODE === 'demo') throw new Error('Demo library is read-only');
  signal?.throwIfAborted();
  const xhr = new XMLHttpRequest();
  const body = new FormData();
  body.append('file', file);
  xhr.open('POST', '/api/books');
  signal?.throwIfAborted();

  return new Promise<Response>((resolve, reject) => {
    let deadline: number | undefined;
    let sent = 0;

    function stopProgress() {
      xhr.upload.onprogress = null;
      xhr.upload.onload = null;
    }

    function cleanup() {
      window.clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      stopProgress();
      xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = null;
    }

    function fail(error: unknown) {
      cleanup();
      reject(error);
    }

    function cancel() {
      fail(signal?.reason);
      xhr.abort();
    }

    function arm(ms: number, message: string) {
      window.clearTimeout(deadline);
      deadline = window.setTimeout(() => {
        fail(new Error(message));
        xhr.abort();
      }, ms);
    }

    const watchUpload = () => arm(UPLOAD_IDLE_MS, t('上传已停滞，请检查网络后重试'));
    xhr.upload.onprogress = ({ loaded, total }) => {
      if (loaded > sent) {
        sent = loaded;
        watchUpload();
        // Multipart boundaries and headers count toward XHR's total, unlike File.size.
        onProgress?.(Math.min(file.size, total ? Math.floor(file.size * loaded / total) : loaded));
      }
    };
    xhr.upload.onload = () => {
      stopProgress();
      arm(RESPONSE_WAIT_MS, t('文件已发送，但服务器未及时确认，请先检查书架'));
      onProgress?.(file.size);
    };
    xhr.onload = () => {
      cleanup();
      try {
        const status = xhr.status;
        const text = [204, 205, 304].includes(status) ? null : xhr.responseText || null;
        const retryAfter = xhr.getResponseHeader('Retry-After');
        const headers = retryAfter ? { 'Retry-After': retryAfter } : undefined;
        resolve(new Response(text, { status, headers }));
      } catch {
        reject(new Error(t('上传响应无效，请先检查书架')));
      }
    };
    xhr.onerror = () => fail(new Error(t('上传连接中断，请检查网络后重试')));
    xhr.onabort = () => fail(new DOMException(t('已取消上传'), 'AbortError'));
    xhr.ontimeout = () => fail(new Error(t('上传请求超时，请先检查书架')));
    signal?.addEventListener('abort', cancel, { once: true });
    watchUpload();
    try {
      xhr.send(body);
    } catch (error) {
      fail(error);
    }
  });
}
