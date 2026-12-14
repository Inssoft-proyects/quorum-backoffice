import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { ThemeProvider } from '@/components/theme-provider';
import './globals.css';

export const metadata: Metadata = {
  title: 'InecConecta · Backoffice',
  description: 'Quorum suite administrative backoffice.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="es" suppressHydrationWarning>
      <body className="min-h-screen bg-background text-text-primary antialiased">
        <script
          dangerouslySetInnerHTML={{
            __html: `try { var m = localStorage.getItem('qb-theme-mode'); if (m !== 'light' && m !== 'dark' && m !== 'system') m = 'light'; var r = m === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : m; var h = document.documentElement; h.dataset.themeMode = m; h.setAttribute('data-theme', r); h.classList.toggle('dark', r === 'dark'); } catch (_) {}`,
          }}
        />
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}
