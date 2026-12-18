import { AppLink as Link } from '@/lib/navigation';
import { ArrowRight } from 'lucide-react';
import { AppScreen, BrandLogo } from '@/components/AppShell';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import './styles/entry.css';

export default function NotFound() {
  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <header className="entry-sticky-header">
        <div className="app-container entry-header-row">
          <Link
            href="/"
            aria-label="Z Reader 首页"
            className="entry-nav-link inline-flex"
          >
            <BrandLogo compact />
          </Link>
          <LandingThemeToggle />
        </div>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className="app-container flex flex-1 items-center justify-center py-12 outline-none"
      >
        <section className="w-full max-w-sm">
          <p className="text-sm tabular-nums text-muted-foreground">404</p>
          <h1 className="mt-3 font-heading text-2xl font-semibold leading-tight text-foreground sm:text-3xl">
            这一页暂未找到
          </h1>
          <p className="mt-3 text-pretty text-sm leading-6 text-muted-foreground">
            链接可能已失效，或该页面已移至别处。你可以回到书架继续未读的书页。
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Link href="/shelf" className="app-primary-link">
              <span>前往我的书架</span>
              <ArrowRight className="size-4" strokeWidth={1.5} aria-hidden="true" />
            </Link>
            <Link href="/" className="entry-nav-link inline-flex">
              <span>返回首页</span>
            </Link>
          </div>
        </section>
      </main>
    </AppScreen>
  );
}
