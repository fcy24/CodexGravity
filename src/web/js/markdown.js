// Zero-dependency XSS-safe Markdown, lightweight syntax highlighter, and unified Diff renderer
import { icon } from './icons.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for',
  'from', 'func', 'function', 'if', 'impl', 'import', 'in', 'int', 'interface', 'let', 'match',
  'mut', 'new', 'None', 'null', 'private', 'protected', 'pub', 'public', 'return', 'self',
  'static', 'struct', 'super', 'switch', 'this', 'throw', 'true', 'True', 'False', 'try',
  'type', 'typedef', 'typeof', 'undefined', 'unsigned', 'use', 'var', 'void', 'while', 'yield',
]);

export function highlightCode(code, lang = '') {
  const norm = String(lang || '').toLowerCase();
  if (norm === 'diff' || norm === 'patch') {
    return renderDiffLines(code);
  }
  const escaped = escapeHtml(code);
  // Single-pass regex tokenizer for comments, strings, numbers, and keywords
  const tokenRe = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;|&#39;(?:\\.|[^&]|&(?!#39;))*?&#39;|`[^`]*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  return escaped.replace(tokenRe, (tok) => {
    if (tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && !['c', 'cpp', 'h', 'hpp'].includes(norm))) {
      return `<span class="syn-com">${tok}</span>`;
    }
    if (tok.startsWith('&quot;') || tok.startsWith('&#39;') || tok.startsWith('`')) {
      return `<span class="syn-str">${tok}</span>`;
    }
    if (/^\d/.test(tok)) {
      return `<span class="syn-num">${tok}</span>`;
    }
    if (KEYWORDS.has(tok)) {
      return `<span class="syn-kw">${tok}</span>`;
    }
    if (/^[A-Z][A-Za-z0-9_]+$/.test(tok)) {
      return `<span class="syn-type">${tok}</span>`;
    }
    return tok;
  });
}

export function renderDiffLines(diffText) {
  const lines = String(diffText || '').split('\n');
  return lines.map((line) => {
    const esc = escapeHtml(line);
    if (line.startsWith('+++') || line.startsWith('---')) {
      return `<span class="diff-line diff-meta">${esc}</span>`;
    }
    if (line.startsWith('@@')) {
      return `<span class="diff-line diff-hunk">${esc}</span>`;
    }
    if (line.startsWith('+')) {
      return `<span class="diff-line diff-add">${esc}</span>`;
    }
    if (line.startsWith('-')) {
      return `<span class="diff-line diff-del">${esc}</span>`;
    }
    return `<span class="diff-line">${esc}</span>`;
  }).join('\n');
}

export function countDiffStats(diffText) {
  let added = 0;
  let removed = 0;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { added, removed };
}

function renderInline(text) {
  let s = escapeHtml(text);
  // Protect inline code spans first
  const codeSpans = [];
  s = s.replace(/`([^`\n]+)`/g, (_, inner) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code class="md-inline-code">${inner}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  // Safe links [label](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a class="md-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  // Bold, italic, strikethrough
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  // Restore code spans
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSpans[Number(i)] || '');
  return s;
}

function buildCodeBlock(lang, rawCode) {
  const cleanCode = rawCode.replace(/\n$/, '');
  const lineCount = cleanCode ? cleanCode.split('\n').length : 0;
  const isLong = lineCount > 18;
  const label = escapeHtml(lang || 'text');
  const encoded = encodeURIComponent(cleanCode);
  return `
    <div class="md-code-block ${isLong ? 'is-collapsed' : ''}" data-lines="${lineCount}">
      <div class="md-code-head">
        <span class="md-code-lang">${label}${lineCount ? ` · ${lineCount} 行` : ''}</span>
        <div class="md-code-actions">
          ${isLong ? `<button type="button" class="code-action-btn" data-action="toggle-code" aria-expanded="false">展开全部</button>` : ''}
          <button type="button" class="code-action-btn" data-action="copy-code" data-code="${encoded}">${icon('copy', 14)}<span>复制</span></button>
        </div>
      </div>
      <div class="md-code-scroll">
        <pre><code>${highlightCode(cleanCode, lang)}</code></pre>
      </div>
    </div>`;
}

export function renderMarkdown(mdText) {
  const src = String(mdText || '').replace(/\r\n/g, '\n');
  if (!src.trim()) return '';

  // Extract fenced code blocks first so their contents are never parsed as markdown
  const blocks = [];
  const withPlaceholders = src.replace(/```([A-Za-z0-9_+#.-]*)\n?([\s\S]*?)(?:```|$)/g, (_, lang, code) => {
    const idx = blocks.length;
    blocks.push(buildCodeBlock(lang, code));
    return `\n\u0000BLOCK${idx}\u0000\n`;
  });

  const lines = withPlaceholders.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    const blockMatch = trimmed.match(/^\u0000BLOCK(\d+)\u0000$/);
    if (blockMatch) {
      out.push(blocks[Number(blockMatch[1])]);
      i++;
      continue;
    }

    // Headings
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      out.push(`<h${level + 1} class="md-h md-h${level}">${renderInline(hMatch[2])}</h${level + 1}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push('<hr class="md-hr" />');
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      out.push(`<blockquote class="md-quote">${qLines.map(renderInline).join('<br/>')}</blockquote>`);
      continue;
    }

    // Markdown table
    if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = parseRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('\u0000BLOCK')) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`;
      out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul class="md-list">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol class="md-list md-olist">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (coalesce consecutive plain lines)
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith('\u0000BLOCK') &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith('>') &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      pLines.push(renderInline(lines[i]));
      i++;
    }
    if (pLines.length) {
      out.push(`<p class="md-p">${pLines.join('<br/>')}</p>`);
    }
  }

  return out.join('');
}
