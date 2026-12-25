import { useRef, useState } from 'react';
import { AppModal } from '@/components/AppModal';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Input';

export function OpdsDialog({ passwordRequired, onClose }: {
  passwordRequired: boolean;
  onClose: () => void;
}) {
  const address = `${window.location.origin}/opds`;
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');

  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setMessage('已复制书库地址');
    } catch {
      input.current?.focus();
      input.current?.select();
      setMessage('请手动复制选中的地址');
    }
  }

  return (
    <AppModal open title="连接 OPDS" size={460} onClose={onClose}
      subtitle="在支持 OPDS 1.2 的阅读器中添加此书库，即可浏览、搜索和下载原书。">
      <div className="ui-dialog-inset space-y-3 overflow-y-auto pb-4 text-sm leading-6">
        <Field label="书库地址">
          <Input ref={input} readOnly value={address} dir="ltr" onFocus={event => event.target.select()} />
        </Field>
        {passwordRequired ? (
          <p>用户名为 <code>reader</code>，密码与书库访问密码相同。请通过 HTTPS 连接。</p>
        ) : (
          <p>当前书库未设置密码，能访问此地址的人都可以下载原书。</p>
        )}
        <p className="text-muted-foreground">外部阅读器的阅读进度和批注不会同步到这里。</p>
      </div>
      <div className="ui-dialog-footer">
        <span role="status" className="text-sm text-muted-foreground">{message}</span>
        <Button variant="primary" onClick={copy}>复制地址</Button>
      </div>
    </AppModal>
  );
}
