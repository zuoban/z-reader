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
        description: '批量导入 EPUB、MOBI、AZW3 和 PDF，按分类整理。',
      },
      {
        title: '段落级进度同步',
        description: '换个设备，从上次停下的段落继续。',
      },
      {
        title: '自托管与离线进度',
        description: '藏书留在自己的服务器，离线进度在联网后同步。',
      },
    ],
  },
  {
    heading: '纸面与阅读',
    items: [
      {
        title: '四套纸面与中文排版',
        description: '切换净白、旧书、苔纸与夜读，自定字号、行距和缩进。',
      },
      {
        title: '目录与书签',
        description: '按目录跳转，用书签标记想重读的段落。',
      },
      {
        title: '翻页与语音朗读',
        description: '用键盘或触控翻页，也可以听书。',
      },
    ],
  },
];

export default function LandingPage() {
  return (
    <AppScreen contentClassName="entry-screen flex flex-col">
      <header className="entry-sticky-header">
        <div className="app-container entry-container entry-header-row">
          <BrandLogo compact />
          <nav className="flex items-center gap-2 sm:gap-3" aria-label="主导航">
            <a href="#features" className="entry-nav-link inline-flex">阅读特性</a>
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
              <span className="block text-primary">接着读下去</span>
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
          className="scroll-mt-14 border-t border-border bg-card py-9 sm:py-12"
        >
          <div className="app-container entry-container">
            <h2 id="features-title" className="entry-title text-2xl sm:text-3xl">
              书库与阅读
            </h2>
            <div className="mt-5 grid gap-6 sm:mt-7 sm:gap-8">
              {featureGroups.map((group) => (
                <div key={group.heading} className="grid gap-3 border-t border-border pt-4 sm:grid-cols-[9rem_minmax(0,1fr)] lg:gap-8">
                  <h3 className="text-sm font-semibold text-foreground">
                    {group.heading}
                  </h3>
                  <dl className="grid gap-x-6 gap-y-3 md:grid-cols-3">
                    {group.items.map((item) => (
                      <div key={item.title}>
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
        <div className="app-container entry-container py-5 text-xs text-muted-foreground">
          Z Reader · 开源自托管书库
        </div>
      </footer>
    </AppScreen>
  );
}
