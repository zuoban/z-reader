import { ArrowRight, BookMarked, Headphones, Library } from 'lucide-react';
import { AppScreen } from '@/components/AppShell';
import { EntryHeader } from '@/components/EntryHeader';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import { ReaderDeskPreview } from '@/components/ReaderDeskPreview';
import { SUPPORTED_FORMAT_LABELS } from '@/components/shelf/constants';
import { Badge, Card, buttonProps } from '@/components/ui';
import { AppLink as Link } from '@/lib/navigation';
import './styles/entry.css';
import './styles/landing.css';
import { t } from '@/locales';

const FEATURES = [
  {
    icon: Library,
    title: t('藏书与同步'),
    description: t('批量导入 {0}，按分类整理。藏书留在自己的服务器，阅读进度在设备间同步。', SUPPORTED_FORMAT_LABELS.join('、')),
  },
  {
    icon: BookMarked,
    title: t('纸面与阅读'),
    description: t('切换纸面、字号和行距。按目录跳转，用书签标记想重读的段落，让每本书都有自己的阅读节奏。'),
  },
  {
    icon: Headphones,
    title: t('听书与专注'),
    description: t('在需要的时候听见文字。目录、搜索、朗读和进度都留在同一个阅读空间里。'),
  },
] as const;

export default function LandingPage() {
  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <EntryHeader
        nav={
          <a href="#features" className="ui-btn" {...buttonProps('ghost', 'sm')}>
            {t('功能')}
          </a>
        }
      >
        <LandingThemeToggle />
        <Link href="/shelf" className="ui-btn" {...buttonProps('primary', 'sm')}>
          {t('进入书架')}
        </Link>
      </EntryHeader>

      <main id="main-content" tabIndex={-1} className="flex-1 outline-none">
        <section className="landing-hero">
          <div className="app-container landing-layout">
            <div className="landing-intro">
              <Badge tone="primary" className="landing-eyebrow">
                <span className="landing-eyebrow-dot" aria-hidden="true" />
                {t('私有自托管电子书阅读器')}
              </Badge>
              <h1 className="landing-title">
                <span className="sr-only">Z Reader </span>
                {t('把自己的书，')}
                <span className="landing-title-accent">{t('接着读下去')}</span>
              </h1>
              <p className="landing-lede">
                {t('把电子书放在自己的服务器，换到手机、平板或电脑，也能从上次停下的段落继续读。')}
              </p>
              <div className="landing-actions">
                <Link href="/shelf" className="ui-btn" {...buttonProps('primary', 'lg')}>
                  {t('进入书架')}
                  <ArrowRight className="size-4" strokeWidth={1.75} aria-hidden="true" />
                </Link>
                <a href="#preview" className="ui-btn" {...buttonProps('secondary', 'lg')}>
                  {t('预览阅读体验')}
                </a>
              </div>
              <dl className="landing-proof" aria-label={t('Z Reader 的阅读特性')}>
                <div className="landing-proof-item">
                  <dt>{t('阅读纸面')}</dt>
                  <dd>{t('4 种')}</dd>
                </div>
                <div className="landing-proof-item">
                  <dt>{t('支持格式')}</dt>
                  <dd>{SUPPORTED_FORMAT_LABELS.length} {t('种')}</dd>
                </div>
                <div className="landing-proof-item">
                  <dt>{t('进度实时续读')}</dt>
                  <dd>{t('跨设备')}</dd>
                </div>
              </dl>
            </div>
            <div className="landing-preview-shell">
              <ReaderDeskPreview />
            </div>
          </div>
        </section>

        <section id="features" aria-labelledby="features-title" className="landing-features">
          <div className="app-container landing-features-layout">
            <div className="landing-features-heading">
              <p className="landing-kicker">{t('为专注阅读设计')}</p>
              <h2 id="features-title" className="landing-heading">
                {t('从书架到书页，每一步都清爽克制')}
              </h2>
              <p>
                {t('不追赶信息流，也不替你决定读什么。把界面退到书页之后，留下稳定、专注的阅读空间。')}
              </p>
            </div>
            <ul className="landing-feature-grid">
              {FEATURES.map(({ icon: Icon, title, description }) => (
                <li key={title} className="contents">
                  <Card padding="lg" className="landing-feature-card">
                    <span className="landing-feature-icon" aria-hidden="true">
                      <Icon className="size-[1.125rem]" strokeWidth={1.75} />
                    </span>
                    <h3>{title}</h3>
                    <p>{description}</p>
                  </Card>
                </li>
              ))}
            </ul>
            <Card tone="subtle" padding="md" className="landing-formats">
              <span className="font-medium text-foreground">{t('支持主流电子书格式')}</span>
              <div className="landing-format-badges">
                {SUPPORTED_FORMAT_LABELS.map((format) => (
                  <Badge key={format} className="font-mono">
                    {format}
                  </Badge>
                ))}
              </div>
            </Card>
          </div>
        </section>
      </main>

      <footer className="entry-footer">
        <div className="app-container entry-footer-row">
          <span className="font-medium text-subtle-foreground">Z Reader</span>
          <span>{t('开源自托管书库')}</span>
        </div>
      </footer>
    </AppScreen>
  );
}
