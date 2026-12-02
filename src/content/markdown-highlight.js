import { codeToTokens, isSupportedLanguage } from '@pierre/highlights';
import githubLight from '@pierre/highlights/themes/github-light';
import githubDarkDimmed from '@pierre/highlights/themes/github-dark-dimmed';

export const MAX_HIGHLIGHT_BYTES = 64 * 1024;
export const MAX_TOTAL_BYTES = 512 * 1024;
export const SLICE_BUDGET_MS = 12;
export const MAX_BLOCKS_PER_SLICE = 20;

const MAX_TOKENIZE_LINE_LENGTH = 20_000;
const SKIP_LANGUAGES = new Set(['', 'mermaid', 'mmd', 'plain', 'plaintext', 'text', 'txt']);
const THEMES = { light: githubLight, dark: githubDarkDimmed };

function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function getNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function defaultYieldToMain() {
  if (typeof requestAnimationFrame === 'function' && (typeof document === 'undefined' || !document.hidden)) {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function safeIsSupportedLanguage(lang) {
  try {
    return isSupportedLanguage(lang);
  } catch {
    return false;
  }
}

function parseDefaultForegrounds(fg) {
  let light = '';
  let dark = '';
  if (typeof fg !== 'string') return { light, dark };
  for (const part of fg.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('--hls-dark:')) {
      dark = trimmed.slice('--hls-dark:'.length).trim();
    } else if (!trimmed.startsWith('--')) {
      light = trimmed;
    }
  }
  return { light, dark };
}

function buildHighlightedFragment(doc, text, tokens, defaultFg) {
  const fragment = doc.createDocumentFragment();
  let lf = -1;

  for (let i = 0; i < tokens.length; i++) {
    if (i > 0) {
      lf = text.indexOf('\n', lf + 1);
      const lineBreak = lf > 0 && text.charCodeAt(lf - 1) === 13 ? '\r\n' : '\n';
      fragment.append(doc.createTextNode(lineBreak));
    }

    for (const token of tokens[i]) {
      const content = token.content;
      if (!content) continue;

      const style = token.htmlStyle;
      const lightColor = style?.color || token.color || defaultFg.light || '';
      const darkColor = style?.['--hls-dark'] || defaultFg.dark || '';

      const fontBits = typeof token.fontStyle === 'number' ? token.fontStyle : 0;
      const isItalic = (fontBits & 1) !== 0
        || style?.['font-style'] === 'italic'
        || style?.['--hls-dark-font-style'] === 'italic';
      const weightVal = style?.['font-weight'] || style?.['--hls-dark-font-weight'] || '';
      const isBold = (fontBits & 2) !== 0
        || weightVal === 'bold'
        || Number(weightVal) >= 600;
      const decoration = style?.['text-decoration'] || style?.['--hls-dark-text-decoration'] || '';
      const isUnderline = (fontBits & 4) !== 0 || decoration.includes('underline');
      const isStrike = (fontBits & 8) !== 0 || decoration.includes('line-through');

      const hasLightColor = Boolean(lightColor) && lightColor !== 'inherit' && lightColor !== defaultFg.light;
      const hasDarkColor = Boolean(darkColor) && darkColor !== 'inherit' && darkColor !== defaultFg.dark;
      const hasStyle = hasLightColor || hasDarkColor || isItalic || isBold || isUnderline || isStrike;

      if (!hasStyle) {
        fragment.append(doc.createTextNode(content));
        continue;
      }

      const span = doc.createElement('span');
      span.className = 'code-tok';
      if (lightColor && lightColor !== 'inherit') span.style.setProperty('--tok-light', lightColor);
      if (darkColor && darkColor !== 'inherit') span.style.setProperty('--tok-dark', darkColor);
      if (isItalic) span.style.fontStyle = 'italic';
      if (isBold) span.style.fontWeight = '600';
      if (isUnderline && isStrike) span.style.textDecoration = 'underline line-through';
      else if (isUnderline) span.style.textDecoration = 'underline';
      else if (isStrike) span.style.textDecoration = 'line-through';
      span.textContent = content;
      fragment.append(span);
    }
  }

  return fragment;
}

function highlightOne(code, lang, text, blockBytes) {
  try {
    const result = codeToTokens(text, {
      lang,
      themes: THEMES,
      defaultColor: 'light',
      tokenizeMaxLineLength: MAX_TOKENIZE_LINE_LENGTH,
    });
    if (!code.isConnected) return 0;
    const defaultFg = parseDefaultForegrounds(result.fg);
    const doc = code.ownerDocument ?? document;
    const fragment = buildHighlightedFragment(doc, text, result.tokens, defaultFg);
    code.replaceChildren(fragment);
    code.classList.add('code-highlighted');
    return blockBytes;
  } catch {
    // Leave plain code untouched when WASM or tokenization fails.
    return 0;
  }
}

export async function highlightBlocks(blocks, options = {}) {
  if (!blocks) return;

  const maxBlockBytes = options.maxBlockBytes ?? MAX_HIGHLIGHT_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const sliceBudgetMs = options.sliceBudgetMs ?? SLICE_BUDGET_MS;
  const maxBlocksPerSlice = options.maxBlocksPerSlice ?? MAX_BLOCKS_PER_SLICE;
  const now = options.now ?? getNow;
  const yieldToMain = options.yieldToMain ?? defaultYieldToMain;

  let highlightedBytes = 0;
  let sliceStart = now();
  let blocksInSlice = 0;

  for (const entry of blocks) {
    if (!entry) continue;
    const { code, lang } = entry;
    if (!code || !code.isConnected) continue;
    if (code.classList?.contains?.('code-highlighted')) continue;

    const key = String(lang || '').trim().toLowerCase();
    if (SKIP_LANGUAGES.has(key)) continue;

    let text = code.textContent ?? '';
    if (!text || text.length > maxBlockBytes) continue;
    let blockBytes = utf8ByteLength(text);
    if (blockBytes > maxBlockBytes) continue;

    if (!safeIsSupportedLanguage(key)) continue;
    if (highlightedBytes + blockBytes > maxTotalBytes) break;

    if (blocksInSlice > 0 && (blocksInSlice >= maxBlocksPerSlice || now() - sliceStart >= sliceBudgetMs)) {
      await yieldToMain();
      sliceStart = now();
      blocksInSlice = 0;

      if (!code.isConnected || code.classList?.contains?.('code-highlighted')) continue;
      text = code.textContent ?? '';
      if (!text || text.length > maxBlockBytes) continue;
      blockBytes = utf8ByteLength(text);
      if (blockBytes > maxBlockBytes) continue;
      if (highlightedBytes + blockBytes > maxTotalBytes) break;
    }

    highlightedBytes += highlightOne(code, key, text, blockBytes);
    blocksInSlice++;
  }
}
