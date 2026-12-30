import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { t } from '@/locales';

const SCROLL_SHOW_THRESHOLD_PX = 480;
const RING_RADIUS = 20;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function ShelfScrollToTop() {
  const [visible, setVisible] = useState(false);
  const progressRef = useRef(0);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const circleRef = useRef<SVGCircleElement | null>(null);

  useLayoutEffect(() => {
    if (!visible) return;
    const percent = progressRef.current;
    if (buttonRef.current) {
      buttonRef.current.dataset.scrollProgress = String(percent);
    }
    if (circleRef.current) {
      circleRef.current.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - percent / 100));
    }
  }, [visible]);

  useEffect(() => {
    let rafId: number | null = null;
    const applyProgressDom = (percent: number) => {
      if (buttonRef.current) {
        buttonRef.current.dataset.scrollProgress = String(percent);
      }
      if (circleRef.current) {
        circleRef.current.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - percent / 100));
      }
    };
    const updateScrollState = () => {
      rafId = null;
      const y = window.scrollY;
      const nextVisible = y > SCROLL_SHOW_THRESHOLD_PX;
      if (nextVisible) {
        const maxScroll = Math.max(
          document.documentElement.scrollHeight - window.innerHeight,
          0
        );
        const progress = maxScroll > 0 ? Math.min(Math.max(y / maxScroll, 0), 1) : 0;
        const percent = Math.round(progress * 100);
        progressRef.current = percent;
        applyProgressDom(percent);
      }
      setVisible(nextVisible);
    };

    const scheduleUpdate = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(updateScrollState);
    };

    updateScrollState();
    window.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate, { passive: true });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
    };
  }, []);

  if (!visible) return null;

  function handleScrollToTop() {
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({
      top: 0,
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={handleScrollToTop}
      aria-label={t('回到顶部')}
      title={t('回到顶部')}
      data-scroll-progress="0"
      className="paper-reveal-soft fixed right-[max(1.25rem,env(safe-area-inset-right,0px))] bottom-[calc(env(safe-area-inset-bottom,0px)+var(--shelf-batch-clearance,1.5rem))] z-40 inline-flex size-11 cursor-pointer items-center justify-center rounded-full border border-border bg-card text-foreground shadow-[var(--shadow-3)] transition-colors duration-150 hover:bg-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 44 44"
        fill="none"
        className="pointer-events-none absolute inset-0 h-full w-full text-primary"
      >
        <circle
          ref={circleRef}
          cx="22"
          cy="22"
          r={RING_RADIUS}
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={RING_CIRCUMFERENCE}
          transform="rotate(-90 22 22)"
        />
      </svg>
      <ArrowUp className="relative z-10 size-4" strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
}
