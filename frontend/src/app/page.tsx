import { ArrowDownRight, ArrowRight } from 'lucide-react';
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
          <div className="entry-header-actions">
            <span className="entry-header-note" aria-hidden="true">PERSONAL READING SPACE</span>
            <LandingThemeToggle />
          </div>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="flex-1 outline-none">
        <section className="landing-hero">
          <div className="landing-hero-kicker" aria-hidden="true">Z—01 / 自托管阅读</div>
          <div className="app-container landing-layout">
            <div className="landing-intro river-scene">
              <p className="landing-eyebrow">
                <span className="landing-eyebrow-mark" aria-hidden="true" />
                你的书，留在自己的空间
              </p>
              <h1 className="entry-title landing-title">
                <span className="sr-only">Z Reader </span>
                <span>把自己的书</span>
                <span className="landing-title-accent">接着读下去</span>
              </h1>
              <p className="landing-lede">
                把电子书放在自己的服务器，换到手机、平板或电脑，也能从上次停下的段落继续读。
              </p>
              <div className="landing-actions">
                <Link href="/shelf" className="app-primary-link entry-action gap-4 px-6">
                  进入书架
                  <ArrowRight size={18} strokeWidth={1.5} aria-hidden="true" />
                </Link>
                <a href="#preview" className="landing-text-link">
                  先看看阅读体验
                  <ArrowDownRight size={16} strokeWidth={1.5} aria-hidden="true" />
                </a>
              </div>
              <div className="landing-proof" aria-label="Z Reader 的阅读特性">
                <div className="landing-proof-item">
                  <strong>4</strong>
                  <span>种阅读纸面</span>
                </div>
                <div className="landing-proof-item">
                  <strong>∞</strong>
                  <span>跨设备续读</span>
                </div>
                <div className="landing-proof-item">
                  <strong>自托管</strong>
                  <span>书库归你所有</span>
                </div>
              </div>
            </div>
            <div className="landing-preview-shell">
              <span className="landing-preview-index" aria-hidden="true">01 / READING DESK</span>
              <ReaderDeskPreview />
              <p className="landing-preview-caption">把下一页留在你手里</p>
            </div>
          </div>
          <a href="#features" className="landing-scroll-hint">
            <span aria-hidden="true" />
            向下探索
          </a>
        </section>

        <section
          id="features"
          aria-labelledby="features-title"
          className="entry-feature-section"
        >
          <div className="app-container entry-feature-layout">
            <div className="entry-feature-heading">
              <p className="landing-section-kicker">一套安静的阅读工具</p>
              <h2 id="features-title" className="entry-title">
                从书架到书页，<br />每一步都只为继续读。
              </h2>
              <p>
                不追赶信息流，也不替你决定读什么。Z Reader 把界面退到书页之后，留下稳定、专注的阅读空间。
              </p>
            </div>
            <div className="entry-feature-content">
              <div className="entry-feature-grid">
                <section className="entry-feature-card">
                  <span className="entry-feature-index">01</span>
                  <h3 className="entry-title">藏书与同步</h3>
                  <p>
                    批量导入 EPUB、MOBI、AZW3 和 PDF，按分类整理。藏书留在自己的服务器，进度在设备间安静同步。
                  </p>
                </section>
                <section className="entry-feature-card">
                  <span className="entry-feature-index">02</span>
                  <h3 className="entry-title">纸面与阅读</h3>
                  <p>
                    切换纸面、字号和行距。按目录跳转，用书签标记想重读的段落，让每本书都有自己的阅读节奏。
                  </p>
                </section>
                <section className="entry-feature-card">
                  <span className="entry-feature-index">03</span>
                  <h3 className="entry-title">听书与专注</h3>
                  <p>
                    在需要的时候听见文字。目录、搜索、朗读和进度都留在同一个阅读空间里。
                  </p>
                </section>
              </div>
              <div className="entry-format-line">
                <span>支持格式</span>
                <strong>EPUB · MOBI · AZW3 · PDF</strong>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="entry-footer">
        <div className="app-container entry-footer-row">
          <span>Z Reader</span>
          <span>开源自托管书库</span>
        </div>
      </footer>
    </AppScreen>
  );
}
