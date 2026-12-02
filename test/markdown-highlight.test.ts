import { describe, expect, it } from 'vitest';
// @ts-expect-error Browser ES module bundled by esbuild (no .d.ts)
import { highlightBlocks, MAX_BLOCKS_PER_SLICE, MAX_HIGHLIGHT_BYTES, MAX_TOTAL_BYTES, SLICE_BUDGET_MS } from '../src/content/markdown-highlight.js';

type DomChild =
  | { type: 'text'; textContent: string }
  | {
    type: 'span';
    className: string;
    textContent: string;
    style: Record<string, string> & { setProperty(k: string, v: string): void };
  };

function makeMockDoc() {
  return {
    createDocumentFragment() {
      const children: DomChild[] = [];
      return {
        children,
        append(...items: DomChild[]) {
          children.push(...items);
        },
      };
    },
    createTextNode(text: string): DomChild {
      return { type: 'text', textContent: text };
    },
    createElement(): DomChild {
      const style = {
        setProperty(k: string, v: string) {
          (style as unknown as Record<string, string>)[k] = v;
        },
      } as Record<string, string> & { setProperty(k: string, v: string): void };
      return { type: 'span', className: '', textContent: '', style };
    },
  };
}

function makeCode(text: string, isConnected = true) {
  const classes = new Set<string>();
  const ownerDocument = makeMockDoc();
  let rendered: DomChild[] = [];
  let innerHtmlTouched = false;
  let replaceCount = 0;

  return {
    isConnected,
    textContent: text,
    ownerDocument,
    get children() {
      return rendered;
    },
    get renderedText() {
      return rendered.map((c) => c.textContent).join('');
    },
    get innerHtmlTouched() {
      return innerHtmlTouched;
    },
    get replaceCount() {
      return replaceCount;
    },
    set innerHTML(_value: string) {
      innerHtmlTouched = true;
    },
    replaceChildren(fragment: { children: DomChild[] }) {
      replaceCount++;
      rendered = fragment.children;
    },
    classList: {
      add: (c: string) => classes.add(c),
      contains: (c: string) => classes.has(c),
      has: (c: string) => classes.has(c),
    },
  };
}

describe('markdown syntax highlighting (L2 budget & time slicing)', () => {
  it('highlights normal code blocks cleanly without touching innerHTML and skips non-code/unsupported/already-highlighted blocks', async () => {
    const jsSource = 'const msg = "<script>alert(1)</script>";\r\n// comment\nreturn 42;';
    const pySource = 'def greet(name):\n    return f"hi {name}"';
    const jsCode = makeCode(jsSource);
    const pyCode = makeCode(pySource);
    const mermaidCode = makeCode('flowchart LR\n  A --> B');
    const plainCode = makeCode('plain text');
    const unknownCode = makeCode('some text');
    const emptyCode = makeCode('');

    await highlightBlocks([
      { code: jsCode, lang: 'js' },
      { code: pyCode, lang: 'python' },
      { code: mermaidCode, lang: 'mermaid' },
      { code: plainCode, lang: 'plaintext' },
      { code: unknownCode, lang: 'not-a-real-lang' },
      { code: emptyCode, lang: 'js' },
    ]);

    for (const [el, expected] of [
      [jsCode, jsSource],
      [pyCode, pySource],
    ] as const) {
      expect(el.classList.contains('code-highlighted')).toBe(true);
      expect(el.innerHtmlTouched).toBe(false);
      expect(el.renderedText).toBe(expected);
      expect(el.replaceCount).toBe(1);
      const spans = el.children.filter((c): c is Extract<DomChild, { type: 'span' }> => c.type === 'span');
      expect(spans.length).toBeGreaterThan(0);
      expect(spans.every((s) => s.className === 'code-tok')).toBe(true);
      expect(spans.some((s) => Boolean(s.style['--tok-light']) && Boolean(s.style['--tok-dark']))).toBe(true);
    }

    for (const skipped of [mermaidCode, plainCode, unknownCode, emptyCode]) {
      expect(skipped.children).toHaveLength(0);
      expect(skipped.classList.contains('code-highlighted')).toBe(false);
      expect(skipped.innerHtmlTouched).toBe(false);
    }

    // Re-running on already highlighted nodes is a no-op.
    await highlightBlocks([{ code: jsCode, lang: 'js' }]);
    expect(jsCode.replaceCount).toBe(1);
  });

  it('skips a single block larger than 64 KiB without blocking subsequent smaller blocks', async () => {
    expect(MAX_HIGHLIGHT_BYTES).toBe(64 * 1024);

    const before = makeCode('const a = 1;');
    const oversizedAscii = makeCode(`// ${'a'.repeat(MAX_HIGHLIGHT_BYTES)}`);
    // 3-byte UTF-8 CJK characters: < 64 KiB chars, but > 64 KiB UTF-8 bytes.
    const oversizedUtf8 = makeCode(`// ${'中'.repeat(Math.floor(MAX_HIGHLIGHT_BYTES / 3) + 10)}`);
    const after = makeCode('const b = 2;');

    await highlightBlocks([
      { code: before, lang: 'js' },
      { code: oversizedAscii, lang: 'js' },
      { code: oversizedUtf8, lang: 'js' },
      { code: after, lang: 'js' },
    ]);

    expect(before.classList.contains('code-highlighted')).toBe(true);
    expect(after.classList.contains('code-highlighted')).toBe(true);
    expect(oversizedAscii.classList.contains('code-highlighted')).toBe(false);
    expect(oversizedAscii.children).toHaveLength(0);
    expect(oversizedUtf8.classList.contains('code-highlighted')).toBe(false);
    expect(oversizedUtf8.children).toHaveLength(0);
  });

  it('enforces the cumulative total-byte budget and stops highlighting overflow blocks cleanly', async () => {
    expect(MAX_TOTAL_BYTES).toBe(512 * 1024);

    // 9 blocks of ~60 KiB each: first 8 fit inside 512 KiB (480 KiB), 9th overflows (540 KiB) and stops highlighting.
    const line = 'const value = 42;\n';
    const chunk = line.repeat(Math.floor((60 * 1024) / line.length));
    const blocks = Array.from({ length: 9 }, () => makeCode(chunk));
    const tinyTail = makeCode('const tail = true;');

    await highlightBlocks([
      ...blocks.map((code) => ({ code, lang: 'js' })),
      { code: tinyTail, lang: 'js' },
    ]);

    for (let i = 0; i < 8; i++) {
      expect(blocks[i].classList.contains('code-highlighted')).toBe(true);
      expect(blocks[i].innerHtmlTouched).toBe(false);
    }
    // Block 9 exceeds MAX_TOTAL_BYTES so highlighting stops and leaves it and subsequent blocks as plain code.
    expect(blocks[8].classList.contains('code-highlighted')).toBe(false);
    expect(blocks[8].children).toHaveLength(0);
    expect(blocks[8].textContent).toBe(chunk);
    expect(tinyTail.classList.contains('code-highlighted')).toBe(false);
    expect(tinyTail.children).toHaveLength(0);
    expect(tinyTail.textContent).toBe('const tail = true;');
  });

  it('yields across multiple frames when the per-slice time budget is exceeded and resolves after all eligible blocks finish', async () => {
    expect(SLICE_BUDGET_MS).toBeGreaterThanOrEqual(8);
    expect(SLICE_BUDGET_MS).toBeLessThanOrEqual(16);

    const blocks = Array.from({ length: 6 }, (_, i) => makeCode(`const item${i} = ${i};`));
    let fakeNow = 0;
    const progressAtYield: number[] = [];
    let yields = 0;

    // Each time check advances by 7ms -> after 2 blocks (14ms >= 12ms), a yield triggers.
    const now = () => {
      const current = fakeNow;
      fakeNow += 7;
      return current;
    };

    const promise = highlightBlocks(
      blocks.map((code) => ({ code, lang: 'js' })),
      {
        now,
        yieldToMain: async () => {
          yields++;
          progressAtYield.push(blocks.filter((b) => b.classList.contains('code-highlighted')).length);
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
      },
    );

    // First slice completed synchronously, remaining blocks are still pending across yields.
    const highlightedSync = blocks.filter((b) => b.classList.contains('code-highlighted')).length;
    expect(highlightedSync).toBeGreaterThan(0);
    expect(highlightedSync).toBeLessThan(blocks.length);

    await promise;

    expect(yields).toBeGreaterThanOrEqual(2);
    expect(progressAtYield.every((count) => count > 0 && count < blocks.length)).toBe(true);
    for (let i = 0; i < blocks.length; i++) {
      expect(blocks[i].classList.contains('code-highlighted')).toBe(true);
      expect(blocks[i].renderedText).toBe(`const item${i} = ${i};`);
    }
  });

  it('uses requestAnimationFrame when available and falls back to setTimeout when unavailable or document is hidden', async () => {
    const count = MAX_BLOCKS_PER_SLICE + 5;
    const rafBlocks = Array.from({ length: count }, (_, i) => makeCode(`const r${i} = ${i};`));
    const g = globalThis as Record<string, unknown>;
    const prevRaf = g.requestAnimationFrame;
    const prevDoc = g.document;
    let rafCalls = 0;

    g.requestAnimationFrame = (cb: () => void) => {
      rafCalls++;
      return setTimeout(cb, 0);
    };
    g.document = { hidden: false };

    try {
      await highlightBlocks(rafBlocks.map((code) => ({ code, lang: 'js' })));
      expect(rafCalls).toBeGreaterThanOrEqual(1);
      expect(rafBlocks.every((b) => b.classList.contains('code-highlighted'))).toBe(true);

      // When the tab is hidden, defaultYieldToMain falls back to setTimeout instead of stalling on rAF.
      const hiddenBlocks = Array.from({ length: count }, (_, i) => makeCode(`const h${i} = ${i};`));
      rafCalls = 0;
      g.document = { hidden: true };
      await highlightBlocks(hiddenBlocks.map((code) => ({ code, lang: 'js' })));
      expect(rafCalls).toBe(0);
      expect(hiddenBlocks.every((b) => b.classList.contains('code-highlighted'))).toBe(true);
    } finally {
      if (prevRaf === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = prevRaf;
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
    }
  });

  it('skips nodes disconnected initially or removed mid-yield without charging the total budget', async () => {
    const initialDetached = makeCode('const detached = 0;', false);
    const first = makeCode('const first = 1;');
    const removedMidYield = makeCode('const drop2 = 2;');
    const afterRemoved = makeCode('const after = 3;');

    let fakeNow = 0;
    let yields = 0;

    await highlightBlocks(
      [
        { code: initialDetached, lang: 'js' },
        { code: first, lang: 'js' },
        { code: removedMidYield, lang: 'js' },
        { code: afterRemoved, lang: 'js' },
      ],
      {
        // Tight budget that fits 2 blocks (32 bytes), so `afterRemoved` only highlights if `removedMidYield` is not charged.
        maxTotalBytes: first.textContent.length + afterRemoved.textContent.length,
        sliceBudgetMs: 10,
        now: () => {
          const current = fakeNow;
          fakeNow += 15;
          return current;
        },
        yieldToMain: async () => {
          yields++;
          if (yields === 1) {
            removedMidYield.isConnected = false;
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
      },
    );

    expect(yields).toBe(1);
    expect(initialDetached.classList.contains('code-highlighted')).toBe(false);
    expect(initialDetached.children).toHaveLength(0);
    expect(first.classList.contains('code-highlighted')).toBe(true);
    expect(removedMidYield.classList.contains('code-highlighted')).toBe(false);
    expect(removedMidYield.children).toHaveLength(0);
    expect(afterRemoved.classList.contains('code-highlighted')).toBe(true);
    expect(afterRemoved.renderedText).toBe('const after = 3;');
  });
});
