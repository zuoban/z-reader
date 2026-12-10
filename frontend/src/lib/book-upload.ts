const UPLOAD_IDLE_MS = 60_000;
const RESPONSE_WAIT_MS = 120_000;

// Fetch has no upload progress events. Only this multipart endpoint needs XHR.
export async function postBookFile(file: File, signal?: AbortSignal): Promise<Response> {
  signal?.throwIfAborted();
  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  let deadline: number | undefined;
  try {
    return await new Promise<Response>((resolve, reject) => {
      const arm = (ms: number, message: string) => {
        window.clearTimeout(deadline);
        deadline = window.setTimeout(() => {
          reject(new Error(message));
          abort();
        }, ms);
      };
      const watchUpload = () => arm(UPLOAD_IDLE_MS, '上传已停滞，请检查网络后重试');
      let sent = 0;
      xhr.upload.onprogress = ({ loaded }) => {
        if (loaded > sent) {
          sent = loaded;
          watchUpload();
        }
      };
      xhr.upload.onload = () => arm(RESPONSE_WAIT_MS, '文件已发送，但服务器未及时确认，请先检查书架');
      xhr.onload = () => resolve(new Response(xhr.responseText || null, { status: xhr.status }));
      xhr.onerror = () => reject(new Error('上传连接中断，请检查网络后重试'));
      xhr.onabort = () => reject(new DOMException('已取消上传', 'AbortError'));
      signal?.addEventListener('abort', abort);
      const body = new FormData();
      body.append('file', file);
      xhr.open('POST', '/api/books');
      watchUpload();
      xhr.send(body);
    });
  } finally {
    window.clearTimeout(deadline);
    signal?.removeEventListener('abort', abort);
  }
}
