import { Moon, Sun } from 'lucide-react';
import { IconButton } from '@/components/ui';
import { useAppearance } from '@/hooks/useAppearance';
import { t } from '@/locales';

/** Light/dark switch for the public pages; follows the shared appearance layer. */
export function LandingThemeToggle() {
  const { toggleAppearance } = useAppearance();

  return (
    <IconButton
      label={t('切换明暗外观')}
      onClick={toggleAppearance}
      icon={
        <>
          <Moon className="size-4 dark:hidden" strokeWidth={1.75} aria-hidden="true" />
          <Sun className="hidden size-4 dark:block" strokeWidth={1.75} aria-hidden="true" />
        </>
      }
    />
  );
}
