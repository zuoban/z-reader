import { ArrowRight } from 'lucide-react';
import { AppScreen } from '@/components/AppShell';
import { EntryHeader } from '@/components/EntryHeader';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import { Badge, Card, buttonProps } from '@/components/ui';
import { AppLink as Link } from '@/lib/navigation';
import './styles/entry.css';
import './styles/auth.css';
import { t } from '@/locales';

export default function NotFound() {
  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <EntryHeader>
        <LandingThemeToggle />
      </EntryHeader>

      <main id="main-content" tabIndex={-1} className="auth-main outline-none">
        <Card padding="lg" className="auth-card text-center">
          <Badge tone="primary" className="font-mono tabular-nums">
            404
          </Badge>
          <h1 className="auth-title mt-4">{t('这一页暂未找到')}</h1>
          <p className="auth-lede mx-auto mt-2 text-pretty">
            {t('链接可能已失效，或该页面已移至别处。你可以回到书架继续未读的书页。')}
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <Link href="/shelf" className="ui-btn" {...buttonProps('primary', 'md')}>
              {t('前往我的书架')}
              <ArrowRight className="size-4" strokeWidth={1.75} aria-hidden="true" />
            </Link>
            <Link href="/" className="ui-btn" {...buttonProps('secondary', 'md')}>
              {t('返回首页')}
            </Link>
          </div>
        </Card>
      </main>
    </AppScreen>
  );
}
