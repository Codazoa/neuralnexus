'use client';

import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { useMemo } from 'react';

/**
 * Sanitized markdown rendering (issue #67).
 *
 * User-authored markdown (post bodies) is rendered to HTML with `marked` and
 * then passed through DOMPurify before it touches the DOM — the same class
 * of guard as the feed-content XSS fix (#63): raw HTML in a post body is
 * parsed as *markdown* (not injected as HTML), and anything that survives
 * into the HTML is sanitized. Client-only: DOMPurify needs a DOM, and this
 * component is only rendered inside client components.
 */
export function renderMarkdown(source: string): string {
  const html = marked.parse(source, { async: false, breaks: true }) as string;
  return DOMPurify.sanitize(html, { ADD_ATTR: ['target'] });
}

type Props = {
  source: string;
  className?: string;
};

export default function Markdown({ source, className }: Props) {
  const html = useMemo(() => renderMarkdown(source), [source]);
  return (
    <div
      className={className ?? 'nn-article'}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
