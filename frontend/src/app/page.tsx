import { ArrowRight } from 'lucide-react';
import { AppScreen, BrandLogo } from '@/components/AppShell';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import { ReaderDeskPreview } from '@/components/ReaderDeskPreview';
import { AppLink as Link } from '@/lib/navigation';
import './styles/entry.css';

export default function LandingPage() {
  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <header className="entry-sticky-header">
        <div className="app-container entry-header-row">
          <BrandLogo compact />
          <nav className="flex items-center gap-2 sm:gap-3" aria-label="主导航">
            <a href="#preview" className="entry-nav-link inline-flex">试读</a>
            <LandingThemeToggle />
          </nav>
        </div>
      </header>

      <main className="flex-1">
        <section className="app-container landing-hero">
          <div className="min-w-0">
            <h1 className="entry-title landing-title">
              <span className="sr-only">Z Reader </span>
              把自己的书
              <span className="block">接着读下去</span>
            </h1>
            <p className="mt-4 max-w-[22em] text-pretty leading-7 text-subtle-foreground">
              把电子书放在自己的服务器，换到手机、平板或电脑，也能从上次停下的段落继续读
            </p>
            <Link href="/shelf" className="app-primary-link entry-action mt-6">
              进入书架
              <ArrowRight size={16} strokeWidth={1.5} aria-hidden="true" />
            </Link>
          </div>

          <ReaderDeskPreview />
        </section>

        <section
          id="features"
          aria-labelledby="features-title"
          className="border-t border-border py-8 sm:py-10"
        >
          <div className="app-container grid gap-x-12 gap-y-6 md:grid-cols-[1fr_2fr]">
            <h2 id="features-title" className="entry-title text-2xl sm:text-3xl">书库与阅读</h2>
            <div className="grid gap-6 sm:grid-cols-2">
              <section className="space-y-2">
                <h3 className="text-base font-semibold">藏书与同步</h3>
                <p className="text-sm leading-7 text-subtle-foreground">
                  批量导入 EPUB、MOBI、AZW3 和 PDF，按分类整理。藏书留在自己的服务器，离线进度在联网后同步。
                </p>
              </section>
              <section className="space-y-2">
                <h3 className="text-base font-semibold">纸面与阅读</h3>
                <p className="text-sm leading-7 text-subtle-foreground">
                  切换纸面、字号和行距。按目录跳转，用书签标记想重读的段落，也可以听书。
                </p>
              </section>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="app-container py-5 text-xs text-muted-foreground">
          Z Reader · 开源自托管书库
        </div>
      </footer>
    </AppScreen>
  );
}
