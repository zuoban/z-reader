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
          <LandingThemeToggle />
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="flex-1 outline-none">
        <section className="landing-hero">
          <div className="app-container landing-layout">
            <div className="landing-intro river-scene">
              <h1 className="entry-title landing-title">
                <span className="sr-only">Z Reader </span>
                把自己的书
                <span className="block">接着读下去</span>
              </h1>
              <p className="mt-5 max-w-[22em] text-balance leading-7 text-subtle-foreground">
                把电子书放在自己的服务器，换到手机、平板或电脑，也能从上次停下的段落继续读
              </p>
              <Link href="/shelf" className="app-primary-link entry-action mt-7 gap-4 px-6">
                进入书架
                <ArrowRight size={18} strokeWidth={1.5} aria-hidden="true" />
              </Link>
            </div>
            <ReaderDeskPreview />
          </div>
        </section>

        <section
          id="features"
          aria-labelledby="features-title"
          className="py-10 sm:py-14"
        >
          <div className="app-container grid gap-x-12 gap-y-6 md:grid-cols-[1fr_2fr]">
            <h2 id="features-title" className="entry-title text-2xl sm:text-3xl">书库与阅读</h2>
            <div className="grid gap-6 sm:grid-cols-2">
              <section className="space-y-2">
                <h3 className="entry-title text-lg">藏书与同步</h3>
                <p className="text-sm leading-7 text-subtle-foreground">
                  批量导入 EPUB、MOBI、AZW3 和 PDF，按分类整理。藏书留在自己的服务器，离线进度在联网后同步。
                </p>
              </section>
              <section className="space-y-2">
                <h3 className="entry-title text-lg">纸面与阅读</h3>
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
