'use strict';
// Minimal, dependency-free markdown renderer with strict sanitization.
// Everything is HTML-escaped BEFORE any markup is applied, so assistant
// output can never inject script/HTML (guidelines: sanitize before DOM).
// Supported: fenced code blocks (with copy buttons), inline code, bold,
// italic, strikethrough, http(s) links, headings, ul/ol lists, blockquotes.
(function () {
  'use strict';

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Applies inline markup to ALREADY-ESCAPED text.
  function renderInline(escaped) {
    let out = escaped;
    const codeSpans = [];
    // 1) inline code — protect contents from further formatting
    out = out.replace(/`([^`\n]+)`/g, (m, c) => {
      codeSpans.push(c);
      return `\u0001C${codeSpans.length - 1}\u0001`;
    });
    // 2) links — only http(s) URLs survive
    out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, t, u) =>
      `<a href="${u}" class="md-link" rel="noopener noreferrer">${t}</a>`);
    // 3) bold / italic / strike
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/gm, '$1<em>$2</em>');
    out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    // 4) restore inline code
    out = out.replace(/\u0001C(\d+)\u0001/g, (m, i) => `<code>${codeSpans[Number(i)]}</code>`);
    return out;
  }

  function codeBlockHtml(block) {
    const lang = block.lang
      ? `<span class="code-lang">${escapeHtml(block.lang)}</span>`
      : '<span class="code-lang">code</span>';
    return `<div class="code-block"><div class="code-head">${lang}` +
      `<span class="code-head-actions">` +
      `<button type="button" class="btn-copy-code" title="Copy code">Copy</button>` +
      `<button type="button" class="btn-preview-code" title="Open split-screen preview">Preview</button>` +
      `</span></div>` +
      `<pre><code>${escapeHtml(block.code)}</code></pre></div>`;
  }

  /**
   * @returns {{html: string, codeBlocks: Array<{lang:string, code:string}>}}
   * codeBlocks are indexed by the data-cb attribute on copy buttons.
   */
  function render(text) {
    const raw = String(text == null ? '' : text)
      // strip control chars (incl. our placeholders) so input can't forge them
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
    const codeBlocks = [];

    // Fenced code blocks (also handles an unclosed fence at end of stream).
    const working = raw.replace(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g, (m, lang, code) => {
      codeBlocks.push({ lang: String(lang || '').trim(), code: code.replace(/\n$/, '') });
      return `\n\n\u0001B${codeBlocks.length - 1}\u0001\n\n`;
    });

    const parts = [];
    for (const para of working.split(/\n{2,}/)) {
      const t = para.replace(/^\n+|\n+$/g, '');
      if (!t) continue;

      const cbMatch = t.match(/^\u0001B(\d+)\u0001$/);
      if (cbMatch) { parts.push(codeBlockHtml(codeBlocks[Number(cbMatch[1])])); continue; }

      const lines = t.split('\n');

      if (lines.length === 1 && /^#{1,4}\s+/.test(lines[0])) {
        const level = Math.min(4, lines[0].match(/^#+/)[0].length) + 2;
        const tag = `h${Math.min(6, level)}`;
        parts.push(`<${tag} class="md-h">${renderInline(escapeHtml(lines[0].replace(/^#{1,4}\s+/, '')))}</${tag}>`);
        continue;
      }

      if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
        const items = lines.map((l) => `<li>${renderInline(escapeHtml(l.replace(/^\s*[-*]\s+/, '')))}</li>`).join('');
        parts.push(`<ul class="md-list">${items}</ul>`);
        continue;
      }
      if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
        const items = lines.map((l) => `<li>${renderInline(escapeHtml(l.replace(/^\s*\d+[.)]\s+/, '')))}</li>`).join('');
        parts.push(`<ol class="md-list">${items}</ol>`);
        continue;
      }
      if (lines.every((l) => /^>\s?/.test(l))) {
        parts.push(`<blockquote class="md-quote">${lines
          .map((l) => renderInline(escapeHtml(l.replace(/^>\s?/, ''))))
          .join('<br>')}</blockquote>`);
        continue;
      }

      parts.push(`<p class="md-p">${lines.map((l) => renderInline(escapeHtml(l))).join('<br>')}</p>`);
    }

    return { html: parts.join('\n'), codeBlocks };
  }

  window.SafeMarkdown = { render, escapeHtml };
})();