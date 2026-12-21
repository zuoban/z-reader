import { useEffect, useRef, useState } from 'react';
import { AppLink as Link, useAppNavigation } from '@/lib/navigation';
import { ArrowLeft, ArrowRight, CircleAlert, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { AppScreen, BrandLogo, LoadingSpinner, LoadingState } from '@/components/AppShell';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import '../styles/entry.css';
import '../styles/auth.css';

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
      setPasswordError('请输入访问密码');
      passwordRef.current?.focus();
      return;
    }

    if (window.isSecureContext === false) {
      setPasswordError('请通过 HTTPS 访问书库后再输入密码。本机访问可使用 localhost。');
      return;
    }

    setIsSubmitting(true);

    try {
      await login(password);
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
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
          <LoadingState title="加载中..." />
        </main>
      </AppScreen>
    );
  }

  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <header className="entry-sticky-header">
        <div className="app-container entry-header-row">
          <BrandLogo compact />
          <div className="flex items-center gap-2 sm:gap-3">
            <LandingThemeToggle />
            <Link href="/" className="entry-nav-link inline-flex">
              <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              返回首页
            </Link>
          </div>
        </div>
      </header>
      <main id="main-content" tabIndex={-1} className="auth-main outline-none">
        <div className="auth-card">
          <form onSubmit={handleSubmit} className="auth-form-panel">
            <div className="text-center">
              <h1 className="entry-title text-2xl sm:text-[1.75rem]">解锁书库</h1>
              <p className="mt-1.5 text-sm text-muted-foreground">输入访问密码以继续阅读</p>
            </div>
          <div className="flex flex-col">
            <label htmlFor="password" className="mb-2 block text-sm font-medium text-foreground">
              访问密码
            </label>
            <div
              className="app-field entry-field relative flex items-center"
              data-disabled={isSubmitting || undefined}
              data-error={Boolean(passwordError || error) || undefined}
            >
              <input
                id="password"
                ref={passwordRef}
                type={showPassword ? 'text' : 'password'}
                value={password}
                disabled={isSubmitting}
                autoComplete="current-password"
                aria-invalid={Boolean(passwordError || error)}
                aria-describedby={
                  [capsLockOn ? 'caps-lock-hint' : '', passwordError ? 'password-error' : '']
                    .filter(Boolean)
                    .join(' ') || undefined
                }
                className="entry-password-input w-full min-w-0 border-0 bg-transparent outline-none"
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
              <button
                type="button"
                disabled={isSubmitting}
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                aria-pressed={showPassword}
                title={showPassword ? '隐藏密码' : '显示密码'}
                className="entry-password-toggle absolute inset-y-0 end-0 inline-flex items-center justify-center"
                onMouseDown={(e) => {
                  if (e.button !== 0 || isSubmitting) return;
                  e.preventDefault();
                  setShowPassword((prev) => !prev);
                }}
                onClick={(e) => {
                  if (e.detail === 0 && !isSubmitting) {
                    setShowPassword((prev) => !prev);
                  }
                }}
              >
                {showPassword ? (
                  <EyeOff size={16} strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Eye size={16} strokeWidth={1.5} aria-hidden="true" />
                )}
              </button>
            </div>
            {capsLockOn && (
              <p id="caps-lock-hint" role="status" aria-live="polite" className="mt-2 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-2">
                  <CircleAlert
                    size={16}
                    strokeWidth={1.5}
                    className="shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <span>大写锁定已开启</span>
                </span>
              </p>
            )}
            {passwordError && (
              <p id="password-error" role="alert" className="mt-2 text-sm text-destructive">
                {passwordError}
              </p>
            )}
          </div>

          {error && (
            <div
              id="login-error"
              role="alert"
              className="flex items-center gap-2 text-sm text-destructive"
            >
              <CircleAlert size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting}
            aria-busy={isSubmitting || undefined}
            className="app-primary-link entry-action w-full cursor-pointer"
          >
            {isSubmitting ? (
              <>
                <LoadingSpinner className="h-4 w-4 border-current/25 border-t-current" />
                正在进入…
              </>
            ) : (
              <>
                进入书架
                <ArrowRight size={16} strokeWidth={1.5} aria-hidden="true" />
              </>
            )}
          </button>
          </form>
        </div>
      </main>
    </AppScreen>
  );
}
