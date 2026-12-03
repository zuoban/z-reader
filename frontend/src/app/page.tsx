import { ArrowRight } from 'lucide-react';
import { AppScreen, BrandLogo } from '@/components/AppShell';
import { LandingThemeToggle } from '@/components/LandingThemeToggle';
import { ReaderDeskPreview } from '@/components/ReaderDeskPreview';
import { AppLink as Link } from '@/lib/navigation';
import './styles/entry.css';

const featureGroups = [
  {
    heading: '藏书与同步',
    items: [
      {
        title: '多格式导入与整理',
        description: '批量拖放上传 EPUB、MOBI、AZW3 与 PDF，按自定义分类整理。',
      },
      {
        title: '段落级进度同步',
        description: '自动记住停下的段落，换个设备也能接着读。',
      },
      {
        title: '自托管与离线进度',
        description: '藏书保存在自己的服务器。断网时暂存阅读进度，联网后自动同步。',
      },
    ],
  },
  {
    heading: '纸面与阅读',
    items: [
      {
        title: '四套纸面与中文排版',
        description: '切换净白、旧书、苔纸与夜读，按喜好调整字号、行距和首行缩进。',
      },
      {
        title: '目录与书签',
        description: '按章节目录跳转，用书签留住想重读的段落。',
      },
      {
        title: '翻页与语音朗读',
        description: '支持键盘快捷键、触控翻页和语音朗读。',
      },
    ],
  },
];

export default function LandingPage() {
  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <header className="entry-sticky-header">
        <div className="app-container flex h-16 items-center justify-between gap-4">
          <BrandLogo compact />
          <nav className="flex items-center gap-2 sm:gap-3" aria-label="主导航">
            <a href="#features" className="entry-nav-link hidden sm:inline-flex">
              功能
            </a>
            <LandingThemeToggle />
            <Link href="/shelf" className="entry-header-cta">
              进入书架
            </Link>
          </nav>
        </div>
      </header>

      <main className="flex-1">
        <section className="app-container landing-hero">
          <div className="min-w-0">
            <h1 className="entry-title landing-title">
              <span className="sr-only">Z Reader </span>
              你的私人书库<br />
              <span className="text-primary">打开就是上次那页</span>
            </h1>
            <p className="mt-5 max-w-[25em] text-pretty leading-7 text-subtle-foreground sm:text-[17px] sm:leading-8">
              自托管你的藏书，在手机、平板与电脑上接着读。
            </p>
            <div className="mt-7 flex flex-wrap items-center gap-3 sm:gap-4">
              <Link href="/shelf" className="app-primary-link entry-action">
                进入我的书架
                <ArrowRight size={16} strokeWidth={1.6} aria-hidden="true" />
              </Link>
              <a href="#features" className="entry-nav-link inline-flex">
                阅读特性
              </a>
            </div>
          </div>

          <ReaderDeskPreview />
        </section>

        <section
          id="features"
          aria-labelledby="features-title"
          className="scroll-mt-16 border-t border-border py-12 sm:py-16"
        >
          <div className="app-container">
            <h2 id="features-title" className="entry-title text-2xl sm:text-3xl">
              书库与阅读
            </h2>
            <div className="mt-6 grid gap-8 sm:mt-8 sm:grid-cols-2 lg:gap-16">
              {featureGroups.map((group) => (
                <div key={group.heading}>
                  <h3 className="mb-2 font-heading text-lg font-medium text-foreground">
                    {group.heading}
                  </h3>
                  <dl className="divide-y divide-border">
                    {group.items.map((item) => (
                      <div key={item.title} className="py-3.5">
                        <dt className="text-sm font-semibold text-foreground">{item.title}</dt>
                        <dd className="mt-1 text-pretty text-sm leading-6 text-subtle-foreground">
                          {item.description}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="app-container flex items-center justify-between gap-3 py-5 text-xs text-muted-foreground">
          <span>Z Reader · 开源自托管书库</span>
          <Link href="/shelf" className="entry-nav-link inline-flex">
            进入书架
          </Link>
        </div>
      </footer>
    </AppScreen>
  );
}
