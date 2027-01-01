import React, { useState } from 'react';
import { parseExternalUrl } from '@counsel-os/contracts/external-url';
import { ConfirmDialog } from './ui/primitives';

function openInNewWindow(href: string): void {
  window.open(href, '_blank', 'noopener,noreferrer');
}

/**
 * A link whose address can come from a model or a document (M5). It is a button and not an anchor, so a
 * click, a middle click, or a drag cannot open it before the user sees the full address and confirms it.
 * An address that is not a plain http(s) URL stays text.
 */
export function ExternalLink({ href, children }: { href: string | undefined; children: React.ReactNode }) {
  const [confirming, setConfirming] = useState(false);
  const target = parseExternalUrl(href);
  if (!target) return <span>{children}</span>;
  return (
    <>
      <button
        type="button"
        className="ui-ext-link ui-ext-link-button"
        title={target.href}
        onClick={() => {
          // The desktop app shows its own confirmation for each link, so do not ask two times.
          if (window.counselDesktop) openInNewWindow(target.href);
          else setConfirming(true);
        }}
      >
        {children}
      </button>
      {confirming && (
        <ConfirmDialog
          open
          onOpenChange={setConfirming}
          title={`Open a link to ${target.host}?`}
          description={<ExternalLinkWarning href={target.href} />}
          confirmLabel="Open Link"
          onConfirm={() => openInNewWindow(target.href)}
        />
      )}
    </>
  );
}

/** Radix puts the description in a `<p>`, so this uses inline elements only. */
export function ExternalLinkWarning({ href }: { href: string }) {
  return (
    <>
      Counsel OS will open this address in your browser:
      <code className="ext-link-url">{href}</code>
      Open it only if you trust the address. A link can send data to the site.
    </>
  );
}
