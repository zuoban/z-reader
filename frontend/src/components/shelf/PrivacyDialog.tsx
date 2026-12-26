import { useEffect, useState } from 'react';
import { AppModal } from '@/components/AppModal';
import { Button } from '@/components/ui/Button';
import { authApi, fetchApi } from '@/lib/auth-api';
import { clearBrowserSpeechCache, speechProviderName } from '@/lib/speech-privacy';
import { t } from '@/locales';
import type { AccessStatus } from '@/lib/auth-api';

const backupErrors = {
  permission: t('目录不可写，请检查挂载和权限。'),
  no_space: t('磁盘空间不足。'),
  failed: t('创建或校验失败，请查看服务日志。'),
};

export function PrivacyDialog({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<AccessStatus>();
  const [loadingError, setLoadingError] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [message, setMessage] = useState('');
  const backup = status?.backup;

  useEffect(() => {
    let active = true;
    authApi.verify().then(
      result => { if (active) setStatus(result); },
      () => { if (active) setLoadingError(true); },
    );
    return () => { active = false; };
  }, []);

  async function clearSpeech() {
    setClearing(true);
    setMessage('');
    const [local, server] = await Promise.allSettled([
      clearBrowserSpeechCache(),
      fetchApi('/api/library/tts-cache', { method: 'DELETE' }),
    ]);
    const results = [];
    if (local.status === 'rejected') results.push(t('浏览器缓存清理失败，请检查站点权限。'));
    if (server.status === 'rejected') results.push(server.reason?.message || t('服务器缓存清理失败。'));
    setMessage(results.join(' ') || t('已清理此浏览器和服务器的语音缓存。'));
    setClearing(false);
  }

  return (
    <AppModal open title={t('备份与隐私')} size={460} onClose={onClose}>
      <div className="ui-dialog-inset space-y-4 overflow-y-auto pb-4 text-sm leading-6">
        {loadingError && <p role="alert">{t('无法获取服务状态，请稍后重新打开。')}</p>}
        {!status && !loadingError && <p role="status">{t('正在获取服务状态…')}</p>}
        {status && <>
          <section>
            <h3 className="font-semibold">{t('自动备份')}</h3>
            {!backup ? <p>{t('服务未提供备份状态。')}</p> : <>
              <p>{backup.enabled ? t('已开启') : t('已关闭')}</p>
              <p>{backup.last_success_unix
                ? t('最近校验通过的快照时间为 ') + new Date(backup.last_success_unix * 1000).toLocaleString()
                : t('尚无已校验的备份记录。')}</p>
              {backup.last_failure && <p role="alert">{t('最近一次备份失败，')}{backupErrors[backup.last_failure]}</p>}
            </>}
          </section>
          <section>
            <h3 className="font-semibold">{t('语音朗读')}</h3>
            <p>{speechProviderName(status.tts_provider)}</p>
            <p className="text-muted-foreground">
              {t('清理会删除此浏览器及共享书库服务器上的语音与时间标记。其他设备的本地缓存需在各设备上清理。')}
            </p>
          </section>
        </>}
        {message && <p role="status">{message}</p>}
      </div>
      <div className="ui-dialog-footer">
        <Button onClick={onClose}>{t('关闭')}</Button>
        <Button variant="danger-soft" disabled={!status} loading={clearing} onClick={clearSpeech}>
          {t('清理语音缓存')}
        </Button>
      </div>
    </AppModal>
  );
}
