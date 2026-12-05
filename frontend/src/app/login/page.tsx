'use client';

import { useEffect, useRef, useState } from 'react';
import { AppLink as Link, useAppNavigation } from '@/lib/navigation';
import { Button, PasswordInput } from '@mantine/core';
import '../styles/mantine-controls.css';
import '@mantine/core/styles/PasswordInput.layer.css';
import { ArrowLeft, ArrowRight, CircleAlert, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { AppScreen, BrandLogo, LoadingSpinner, LoadingState } from '@/components/AppShell';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import '../styles/entry.css';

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
        <LoadingState title="加载中..." />
      </AppScreen>
    );
  }

  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <header className="entry-sticky-header">
        <div className="app-container entry-container entry-header-row">
          <Link href="/" aria-label="Z Reader 首页" className="entry-nav-link inline-flex px-0">
            <BrandLogo compact />
          </Link>
          <div className="flex items-center gap-2 sm:gap-3">
            <LandingThemeToggle />
            <Link href="/" className="entry-nav-link inline-flex">
              <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
              返回首页
            </Link>
          </div>
        </div>
      </header>
      <main className="app-container auth-main">
        <form onSubmit={handleSubmit} className="auth-form-panel">
          <div className="mb-1 space-y-3">
            <h1 className="entry-title text-3xl sm:text-4xl">解锁书库</h1>
            <p className="text-sm leading-6 text-muted-foreground">输入访问密码，打开你的私人书架</p>
          </div>
          <PasswordInput
            id="password"
            ref={passwordRef}
            label="访问密码"
            inputWrapperOrder={['label', 'input', 'description', 'error']}
            value={password}
            disabled={isSubmitting}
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
            visible={showPassword}
            onVisibilityChange={setShowPassword}
            visibilityToggleFocusable
            autoComplete="current-password"
            aria-invalid={Boolean(passwordError || error)}
            description={
              capsLockOn ? (
                <span className="inline-flex items-center gap-2">
                  <CircleAlert
                    size={16}
                    strokeWidth={1.5}
                    className="shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <span>大写锁定已开启</span>
                </span>
              ) : undefined
            }
            descriptionProps={{
              id: 'caps-lock-hint',
              role: 'status',
              'aria-live': 'polite',
            }}
            error={passwordError || undefined}
            errorProps={{ id: 'password-error', role: 'alert' }}
            visibilityToggleIcon={({ reveal }) =>
              reveal ? (
                <EyeOff size={16} strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <Eye size={16} strokeWidth={1.5} aria-hidden="true" />
              )
            }
            visibilityToggleButtonProps={{
              'aria-label': showPassword ? '隐藏密码' : '显示密码',
              'aria-pressed': showPassword,
              title: showPassword ? '隐藏密码' : '显示密码',
              disabled: isSubmitting,
              className: 'entry-password-toggle',
            }}
            classNames={{
              label: 'mb-2 text-sm font-medium text-foreground',
              input: 'app-field entry-field',
              innerInput: 'entry-password-input',
              section: 'entry-password-section',
              description: 'mt-2 text-xs text-muted-foreground',
              error: 'mt-2 text-sm text-destructive',
            }}
          />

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

          <Button
            type="submit"
            variant="filled"
            fullWidth
            disabled={isSubmitting}
            aria-busy={isSubmitting || undefined}
            className="app-primary-link entry-action cursor-pointer"
            classNames={{
              label: 'inline-flex items-center justify-center gap-2',
            }}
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
          </Button>
        </form>
      </main>
    </AppScreen>
  );
}
