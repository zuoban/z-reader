import { ArrowRight, BookMarked, Headphones, Library } from 'lucide-react';
import { AppScreen, BrandLogo } from '@/components/AppShell';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import { ReaderDeskPreview } from '@/components/ReaderDeskPreview';
import { AppLink as Link } from '@/lib/navigation';
import './styles/entry.css';
import './styles/landing.css';

const FEATURES = [
  {
    icon: Library,
    title: '藏书与同步',
    description: '批量导入 EPUB、MOBI、AZW3 和 PDF，按分类整理。藏书留在自己的服务器，进度在设备间安静同步。',
  },
  {
    icon: BookMarked,
    title: '纸面与阅读',
    description: '切换纸面、字号和行距。按目录跳转，用书签标记想重读的段落，让每本书都有自己的阅读节奏。',
  },
  {
    icon: Headphones,
    title: '听书与专注',
    description: '在需要的时候听见文字。目录、搜索、朗读和进度都留在同一个阅读空间里。',
  },
] as const;

const FORMATS = ['EPUB', 'MOBI', 'AZW3', 'PDF'] as const;

export default function LandingPage() {
  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <header className="entry-sticky-header">
        <div className="app-container entry-header-row">
          <BrandLogo compact />
          <div className="entry-header-actions">
            <LandingThemeToggle />
          </div>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="flex-1 outline-none">
        <section className="landing-hero">
          <div className="app-container landing-layout">
            <div className="landing-intro">
              <p className="landing-eyebrow">
                <span className="landing-eyebrow-dot" aria-hidden="true" />
                私有自托管电子书阅读器
              </p>
              <h1 className="entry-title landing-title">
                <span className="sr-only">Z Reader </span>
                把自己的书，
                <span className="landing-title-accent">接着读下去</span>
              </h1>
              <p className="landing-lede">
                把电子书放在自己的服务器，换到手机、平板或电脑，也能从上次停下的段落继续读。
              </p>
              <div className="landing-actions">
                <Link href="/shelf" className="app-primary-link entry-action px-5">
                  进入书架
                  <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
                </Link>
                <a href="#preview" className="app-secondary-link entry-action px-5">
                  预览阅读体验
                </a>
              </div>
              <div className="landing-proof" aria-label="Z Reader 的阅读特性">
                <div className="landing-proof-item">
                  <strong>4 种</strong>
                  <span>阅读纸面</span>
                </div>
                <div className="landing-proof-item">
                  <strong>4 种</strong>
                  <span>支持格式</span>
                </div>
                <div className="landing-proof-item">
                  <strong>跨设备</strong>
                  <span>进度实时续读</span>
                </div>
              </div>
            </div>
            <div className="landing-preview-shell">
              <ReaderDeskPreview />
            </div>
          </div>
        </section>

        <section
          id="features"
          aria-labelledby="features-title"
          className="entry-feature-section"
        >
          <div className="app-container entry-feature-layout">
            <div className="entry-feature-heading">
              <p className="landing-section-kicker">为专注阅读设计</p>
              <h2 id="features-title" className="entry-title">
                从书架到书页，每一步都清爽克制
              </h2>
              <p>
                不追赶信息流，也不替你决定读什么。把界面退到书页之后，留下稳定、专注的阅读空间。
              </p>
            </div>
            <div>
              <div className="entry-feature-grid">
                {FEATURES.map(({ icon: Icon, title, description }) => (
                  <section key={title} className="entry-feature-card">
                    <span className="entry-feature-icon" aria-hidden="true">
                      <Icon size={18} strokeWidth={1.75} />
                    </span>
                    <h3 className="text-foreground">{title}</h3>
                    <p>{description}</p>
                  </section>
                ))}
              </div>
              <div className="entry-format-line">
                <span className="font-medium text-foreground">支持主流电子书格式</span>
                <div className="entry-format-badges">
                  {FORMATS.map((format) => (
                    <span key={format} className="entry-format-badge">
                      {format}
                    </span>
                  ))}
                </div>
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
