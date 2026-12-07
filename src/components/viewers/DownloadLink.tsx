import React, { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { getDocumentMetadata } from '../../lib/api';

// Download button that checks the download limit first, so reaching it shows a message
// on this page instead of navigating to a plain error page.
const EVT = 'mt:download-limit';
const limited = new Set<string>();

function markLimited(slug: string) {
  if (limited.has(slug)) return;
  limited.add(slug);
  window.dispatchEvent(new CustomEvent(EVT, { detail: slug }));
}

async function limitReached(slug: string): Promise<boolean> {
  try {
    const r = await getDocumentMetadata(slug, true);
    return Boolean((r.document as any)?.isLimitReached);
  } catch {
    return false;
  }
}

interface Props {
  slug: string;
  href: string;
  className: string;
  children: React.ReactNode;
}

export const DownloadLink: React.FC<Props> = ({ slug, href, className, children }) => {
  const [isLimited, setLimited] = useState(() => limited.has(slug));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setLimited(limited.has(slug));
    const on = (e: Event) => {
      if ((e as CustomEvent).detail === slug) setLimited(true);
    };
    window.addEventListener(EVT, on);
    return () => window.removeEventListener(EVT, on);
  }, [slug]);

  if (isLimited) {
    return (
      <span
        role="status"
        className={`${className} bg-stone-200! hover:bg-stone-200! text-stone-500! border-stone-300! cursor-not-allowed select-none`}
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>Download limit reached</span>
      </span>
    );
  }

  const onClick = async (e: React.MouseEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    if (await limitReached(slug)) {
      markLimited(slug);
      setBusy(false);
      return;
    }
    window.location.assign(href);
    setBusy(false);
    // The click may have used the last allowed download: refresh the button state shortly after.
    window.setTimeout(async () => {
      if (await limitReached(slug)) markLimited(slug);
    }, 2500);
  };

  return (
    <a href={href} onClick={onClick} aria-busy={busy} className={`${className}${busy ? ' opacity-70' : ''}`}>
      {children}
    </a>
  );
};
