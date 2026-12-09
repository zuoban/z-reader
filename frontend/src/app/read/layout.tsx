import type { ReactNode } from 'react';
import '@fontsource/crimson-text/latin-400.css';
import '@fontsource/crimson-text/latin-600.css';
import '@fontsource/noto-serif-sc/400.css';
import '../fonts/noto-serif-sc-compat.css';
import { AppToaster } from '@/components/AppToaster';
import { MantineAppProvider } from '@/components/MantineAppProvider';

export default function ReadLayout({ children }: { children: ReactNode }) {
  return (
    <MantineAppProvider>
      {children}
      <AppToaster />
    </MantineAppProvider>
  );
}
