import type { ReactNode } from 'react';

export const metadata = {
  title: 'agentgate next example',
  // Advertise the Markdown alternative in <head>; the Link header (next.config.ts)
  // carries the full discovery set.
  alternates: { types: { 'text/markdown': '/agent/agents.md' } },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
