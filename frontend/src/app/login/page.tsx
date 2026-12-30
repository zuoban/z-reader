import { useEffect, useRef, useState } from 'react';
import { AppLink as Link, useAppNavigation } from '@/lib/navigation';
import { ArrowLeft, ArrowRight, CircleAlert, Eye, EyeOff, Lock } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { AppScreen, LoadingState } from '@/components/AppShell';
import { EntryHeader } from '@/components/EntryHeader';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import { loadShelf } from '@/app/route-loaders';
import { Button, Card, Field, IconButton, Input, buttonProps } from '@/components/ui';
import '../styles/entry.css';
import '../styles/auth.css';
import { t } from '@/locales';

export default function LoginPage() {
  const router = useAppNavigation();
  const { isLoading, isAuthenticated, login } = useAuth({ redirectOnExpire: false });
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [error, setError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  function updateCapsLockState(e: React.KeyboardEvent<HTMLInputElement>) {
    if (typeof e.getModifierState === 'function') {
      setCapsLockOn(e.getModifierState('CapsLock'));
    }
  }

  useEffect(() => {
    if (!isLoading && isAuthenticated) {
      router.replace('/shelf');
    }
  }, [isLoading, isAuthenticated, router]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isSubmitting) return;
    setError('');
    setPasswordError('');
    if (!password) {
      setPasswordError(t('请输入访问密码'));
      passwordRef.current?.focus();
      return;
    }

    if (window.isSecureContext === false) {
      setPasswordError(t('请通过 HTTPS 访问书库后再输入密码。本机访问可使用 localhost。'));
      return;
    }

    setIsSubmitting(true);
    // Warm the shelf chunk while the server verifies Argon2id credentials.
    void loadShelf().catch(() => {});

    try {
      await login(password);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('登录失败'));
      requestAnimationFrame(() => {
        passwordRef.current?.focus();
        passwordRef.current?.select();
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  if (isAuthenticated) {
    return (
      <AppScreen>
        <main id="main-content" tabIndex={-1} className="outline-none">
          <LoadingState title={t('加载中...')} />
        </main>
      </AppScreen>
    );
  }

  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <EntryHeader>
        <LandingThemeToggle />
        <Link href="/" className="ui-btn" {...buttonProps('ghost', 'sm')}>
          <ArrowLeft className="size-4" strokeWidth={1.75} aria-hidden="true" />
          {t('返回首页')}
        </Link>
      </EntryHeader>
      <main id="main-content" tabIndex={-1} className="auth-main outline-none">
        <Card padding="lg" className="auth-card">
          <form onSubmit={handleSubmit} className="auth-form" noValidate>
            <div className="auth-intro">
              <span className="auth-mark" aria-hidden="true">
                <Lock className="size-5" strokeWidth={1.75} />
              </span>
              <h1 className="auth-title">{t('解锁书库')}</h1>
              <p className="auth-lede">{t('输入访问密码以继续阅读')}</p>
            </div>

            <div className="auth-fields">
              <Field label={t('访问密码')} error={passwordError || error || undefined}>
                <PasswordInput
                  id="password"
                  ref={passwordRef}
                  visible={showPassword}
                  onToggleVisible={() => setShowPassword((prev) => !prev)}
                  value={password}
                  disabled={isSubmitting}
                  aria-describedby={capsLockOn ? 'caps-lock-hint' : undefined}
                  onFocus={() => {
                    void loadShelf().catch(() => {});
                  }}
                  onChange={(e) => {
                    setPassword(e.currentTarget.value);
                    if (passwordError) setPasswordError('');
                    if (error) setError('');
                  }}
                  onKeyDown={(e) => {
                    updateCapsLockState(e);
                    if (
                      e.key === 'Escape' &&
                      !e.nativeEvent.isComposing &&
                      (password || error || passwordError)
                    ) {
                      e.preventDefault();
                      setPassword('');
                      setError('');
                      setPasswordError('');
                    }
                  }}
                  onKeyUp={updateCapsLockState}
                  onBlur={() => setCapsLockOn(false)}
                />
              </Field>
              {capsLockOn && (
                <p id="caps-lock-hint" role="status" aria-live="polite" className="auth-hint">
                  <CircleAlert
                    className="size-4 shrink-0 text-primary"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span>{t('大写锁定已开启')}</span>
                </p>
              )}
            </div>

            <Button type="submit" variant="primary" size="lg" block loading={isSubmitting}>
              {isSubmitting ? (
                t('正在进入…')
              ) : (
                <>
                  {t('进入书架')}
                  <ArrowRight className="size-4" strokeWidth={1.75} aria-hidden="true" />
                </>
              )}
            </Button>
          </form>
        </Card>
      </main>
    </AppScreen>
  );
}

type PasswordInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> & {
  visible: boolean;
  onToggleVisible: () => void;
  ref?: React.Ref<HTMLInputElement>;
};

/** Password field with a show/hide toggle that keeps focus in the input. */
function PasswordInput({ visible, onToggleVisible, disabled, ref, ...rest }: PasswordInputProps) {
  const label = visible ? t('隐藏密码') : t('显示密码');
  return (
    <div className="auth-password">
      <Input
        {...rest}
        ref={ref}
        type={visible ? 'text' : 'password'}
        disabled={disabled}
        autoComplete="current-password"
        className="pe-12"
      />
      <IconButton
        label={label}
        size="sm"
        disabled={disabled}
        aria-pressed={visible}
        className="auth-password-toggle"
        icon={
          visible ? (
            <EyeOff className="size-4" strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Eye className="size-4" strokeWidth={1.75} aria-hidden="true" />
          )
        }
        onMouseDown={(e) => {
          if (e.button !== 0 || disabled) return;
          e.preventDefault();
          onToggleVisible();
        }}
        onClick={(e) => {
          if (e.detail === 0 && !disabled) onToggleVisible();
        }}
      />
    </div>
  );
}
