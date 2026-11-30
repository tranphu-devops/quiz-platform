import { marked } from 'marked'
import DOMPurify from 'dompurify'

// Markdown → HTML that is safe for {@html}. `marked` passes raw HTML through, so
// its output must always be sanitized. DOMPurify needs a DOM: on the server this
// returns '' (same behaviour as sanitizeHtml.js).
export function renderMarkdown(text) {
  if (!text || typeof window === 'undefined') return ''
  return DOMPurify.sanitize(marked.parse(String(text)), { USE_PROFILES: { html: true } })
}
