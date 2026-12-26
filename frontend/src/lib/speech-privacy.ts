import type { SpeechProvider } from '@/lib/auth-api';

export const CLIENT_TTS_CACHE_PREFIX = 'z-reader-tts-audio-v1:';

export function speechProviderName(provider?: SpeechProvider) {
  switch (provider) {
    case 'microsoft': return '微软在线语音服务';
    case 'azure': return 'Azure AI 语音服务';
    case 'custom': return '管理员配置的自定义语音服务';
    case 'disabled': return '已关闭';
    default: return '服务器配置的语音服务';
  }
}

export async function clearBrowserSpeechCache() {
  if (!('caches' in window)) return;
  const names = await caches.keys();
  await Promise.all(names.filter(name => name.startsWith(CLIENT_TTS_CACHE_PREFIX))
    .map(name => caches.delete(name)));
}
