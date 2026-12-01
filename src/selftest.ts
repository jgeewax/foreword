import { setTheme as setAppTheme } from '@tauri-apps/api/app';
import { getCurrentWebview } from '@tauri-apps/api/webview';

/** Events sent to this window (each window has its own). */
const listen: ReturnType<typeof getCurrentWebview>['listen'] = (event, handler) => getCurrentWebview().listen(event, handler);
// Scripted end-to-end check run inside the real app (WKWebView, Tinymist,
// OpenCode) when FOREWORD_SELFTEST=<out.json> is set. Never saves files;
// agent edit requests are rejected.
import { bookPalette } from './app/book-color';
import { available, commandLabel, paletteCommands, rankCommands } from './app/commands';
import { ASSISTANTS, type AssistantId } from './app/settings';
import { studio, type ChatItem } from './app/studio';
import type { TaskSummary } from './app/tasks';
import { chapterNumber } from './app/tool-labels';
import { todoPrompt } from './app/todos';
import { TODO_TAB } from './app/view-tabs';
import { handleMcp, pngSize } from './app/studio-tools';
import { monaco } from './editor/monaco';
import { barMessage } from './app/selection-bar';
import { reviewPrompt, stockAction } from './app/stock-prompts';
import { selectAll } from './editor/select-all';
import { undoRedo } from './editor/undo-redo';
import { errorMessage, ipc, type LaunchOptions } from './lib/ipc';
import { afterNextPaint, clock, LatencyStats } from './lib/perf';
import { menuRecorder, type MenuEntry } from './lib/context-menu';
import { rawEventTap } from './services/agent/opencode';
import { answerOf } from './services/agent/ask-answer';
import { parseOptions } from './services/agent/options-mode';
import { formFromElicitation } from './services/agent/questions';
import { PRESETS } from './services/agent/permissions';
import { TEMPLATES } from './templates';
import { todoMenu } from './components/todo-menu';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (step: string) => void ipc.uiLog(`[selftest +${Math.round(performance.now())}ms] ${step}`);

/** Resolves after the next painted frame, or false after `ms` (occluded windows get no frames). */
function nextPaint(ms = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    afterNextPaint(() => !done && ((done = true), resolve(true)));
    setTimeout(() => !done && ((done = true), resolve(false)), ms);
  });
}

async function waitFor<T>(probe: () => T | null | undefined | false, timeout: number, what: string): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

// ---- preview inspection (runs inside the preview webview, reports back over IPC) ----

const REPORT_JS = (tag: string) => `(() => {
  const c = document.getElementById('typst-container-main');
  const pages = [...document.querySelectorAll('svg.typst-doc > g.typst-page')];
  const info = pages.map((g, i) => {
    const r = g.getBoundingClientRect();
    return { i, mode: (g.getAttribute('data-tid') || '').startsWith('canvas') ? 'C' : 'S', top: Math.round(r.top), bottom: Math.round(r.bottom) };
  });
  window.__TAURI_INTERNALS__.invoke('preview_report', { report: {
    tag: ${JSON.stringify(tag)},
    scrollTop: c ? Math.round(c.scrollTop) : null,
    scrollHeight: c ? c.scrollHeight : null,
    modes: info.map((p) => p.mode).join(''),
    visible: info.filter((p) => p.bottom > 0 && p.top < innerHeight).map((p) => (p.i + 1) + p.mode).join(' '),
    idleShim: String(window.requestIdleCallback).includes('setTimeout'),
  } });
})();`;

/** What the preview keeps drawn and where the reader is (PAGES_SCRIPT in preview.rs). */
const PAGES_JS = (tag: string) =>
  `window.__TAURI_INTERNALS__.invoke('preview_report', { report: { tag: ${JSON.stringify(tag)}, ...(window.__studioPreview ? window.__studioPreview.stats() : { missing: true }) } });`;

async function previewState(tag: string, script = REPORT_JS): Promise<Record<string, unknown>> {
  const { listen } = await import('@tauri-apps/api/event');
  let resolve!: (v: Record<string, unknown>) => void;
  const result = new Promise<Record<string, unknown>>((r) => (resolve = r));
  const off = await listen<Record<string, unknown>>('preview:report', (e) => e.payload?.tag === tag && resolve(e.payload));
  await ipc.previewEval(script(tag));
  const report = await Promise.race([result, sleep(3000).then(() => ({ tag, error: 'no report from preview' }))]);
  off();
  return report;
}

const scrollPreview = (expr: string) =>
  ipc.previewEval(`(() => { const c = document.getElementById('typst-container-main'); if (c) c.scrollTop = ${expr}; })();`);

/** Scroll the preview and sync in both directions, with snapshots of what is actually painted. */
async function previewChecks(chapter: string, editor: monaco.editor.IStandaloneCodeEditor) {
  const states: Record<string, unknown>[] = [];
  const snapshots: string[] = [];
  const snap = async (name: string) => {
    try {
      snapshots.push(await ipc.previewSnapshot(name));
    } catch (e) {
      snapshots.push(`${name}: ${errorMessage(e)}`);
    }
  };
  const step = async (name: string) => {
    await snap(name);
    states.push(await previewState(name));
  };

  // Scrolling: pages must be in order and never blank, without any click.
  await step('p1-top');
  await scrollPreview('c.scrollHeight');
  await sleep(150);
  await step('p2-bottom-150ms');
  await sleep(250);
  await step('p2b-bottom-400ms');
  await sleep(1250);
  await step('p3-bottom-settled');
  await scrollPreview('0');
  await sleep(150);
  await step('p4-top-150ms');
  await sleep(250);
  await step('p4b-top-400ms');
  await sleep(1250);
  await step('p5-top-settled');

  // Source → preview: cursor to the end, then the start, of the chapter.
  let jumps = 0;
  const { listen } = await import('@tauri-apps/api/event');
  const offJumps = await listen<{ tag?: string }>('preview:report', (e) => void (e.payload?.tag === 'jump' && jumps++));
  const jumpCount = () => {
    const n = jumps;
    jumps = 0;
    return n;
  };
  const model = editor.getModel()!;
  const last = model.getLineCount();
  editor.setPosition({ lineNumber: last, column: model.getLineMaxColumn(last) });
  await sleep(1500);
  await step('p6-cursor-at-end');
  states[states.length - 1].jumps = jumpCount();
  editor.setPosition({ lineNumber: 1, column: 3 });
  await sleep(1500);
  await step('p7-cursor-at-start');
  states[states.length - 1].jumps = jumpCount();
  offJumps();

  // Preview → source: click on rendered text in the middle of the preview.
  editor.setPosition({ lineNumber: 1, column: 1 });
  await sleep(300);
  const before = editor.getPosition();
  await ipc.previewEval(`(() => {
    const texts = [...document.querySelectorAll('.typst-text')].filter((t) => { const r = t.getBoundingClientRect(); return r.top > innerHeight * 0.3 && r.bottom < innerHeight * 0.9 && r.width > 20; });
    const t = texts[Math.floor(texts.length / 2)];
    if (!t) return;
    const r = t.getBoundingClientRect();
    t.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
  })();`);
  await sleep(1500);
  const after = editor.getPosition();
  const clickToSource = {
    before: before && `${before.lineNumber}:${before.column}`,
    after: after && `${after.lineNumber}:${after.column}`,
    activeFile: studio.state.active,
    selection: editor.getModel()?.getValueInRange(editor.getSelection()!).slice(0, 80),
    moved: !!after && !!before && (after.lineNumber !== before.lineNumber || studio.state.active !== chapter),
  };
  await snap('p8-after-click');
  return { states, snapshots, clickToSource };
}

/**
 * The preview keeps only the pages near the ones on screen drawn (the
 * default), every page when asked, and goes back to where the reader was when
 * its page loads again, as after macOS takes back its memory. Wants a book of
 * more than 20 pages.
 */
async function previewPagesChecks() {
  const out: Record<string, unknown> = {};
  const before = studio.state.settings.previewPages;
  const places: Record<string, unknown>[] = [];
  const offPlaces = await listen<Record<string, unknown>>('preview:report', (e) => void (e.payload?.tag === 'place' && places.push(e.payload)));
  const state = (tag: string) => previewState(tag, PAGES_JS);
  const drawnOnce = async (tag: string) => {
    let s: Record<string, unknown> = {};
    for (const end = Date.now() + 120000; Date.now() < end; await sleep(300)) {
      s = await state(tag);
      if (s.armed && (s.total as number) > 0) break;
    }
    return s;
  };
  try {
    studio.updateSettings({ previewPages: 'nearby' }, { write: false });
    await drawnOnce('pages-first');
    await sleep(2000);
    out.top = await state('pages-top');
    // Scrolled to the book's middle, as the reader would: only the pages around it drawn.
    await scrollPreview('c.scrollHeight * 0.6');
    await sleep(2500);
    out.middle = await state('pages-middle');
    out.placeReported = places.at(-1) ?? null;
    out.snapshotMiddle = await ipc.previewSnapshot('pages-middle').catch(errorMessage);
    // Loaded again, as Tauri does after WebKit kills its process: back where it was.
    await ipc.previewEval('location.reload()');
    await sleep(1000);
    await drawnOnce('pages-reloaded');
    await sleep(1500);
    out.reloaded = await state('pages-reloaded-settled');
    const want = out.placeReported as { page?: number; offset?: number } | null;
    const got = (out.reloaded as { place?: { page: number; offset: number } }).place;
    out.samePlace = !!want && !!got && want.page === got.page && Math.abs((want.offset ?? 0) - got.offset) < 0.02;
    out.snapshotReloaded = await ipc.previewSnapshot('pages-reloaded').catch(errorMessage);
    // Every page drawn; then nearby again, the others freed.
    studio.updateSettings({ previewPages: 'all' }, { write: false });
    await sleep(6000);
    out.all = await state('pages-all');
    studio.updateSettings({ previewPages: 'nearby' }, { write: false });
    await sleep(2500);
    out.nearbyAgain = await state('pages-nearby-again');
  } finally {
    offPlaces();
    studio.updateSettings({ previewPages: before }, { write: false });
  }
  return out;
}

/**
 * The preview of one chapter (previewScope "chapter", chapter-preview.ts): on
 * a book whose main file includes its chapters. Typing in a chapter, the
 * preview typesets only it; opening another chapter, the preview follows; back
 * to the whole book, every page again. Types and undoes, never saves.
 */
async function chapterPreviewChecks() {
  const out: Record<string, unknown> = {};
  const before = studio.state.previewScope;
  const ready = (what: string) =>
    waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok' && (studio.state.compile.pages ?? 0) > 0, 240000, what);
  // With what the preview's header and the status bar say: the pages of what's shown, a chapter's own.
  const snapshot = () => ({
    pages: studio.state.compile.pages,
    chapter: studio.state.previewChapter,
    errors: studio.state.problems.errors,
    status: studio.state.compile.status,
    pill: document.querySelector('.preview-pane .pane-header .pill')?.textContent,
    statusBar: document.querySelector('.statusbar .indicator[title^="Typesetting"] .indicator-label')?.textContent,
  });
  try {
    if (before !== 'book') {
      await studio.showInPreview('book');
      await sleep(1000);
    }
    await ready('the whole book');
    out.book = snapshot();
    const chapters = studio.state.names.chapters.filter((c) => chapterNumber(c, studio.state.names) != null);
    out.chapters = chapters.length;
    const [first, second] = [chapters[Math.floor(chapters.length / 2)], chapters[Math.floor(chapters.length / 2) + 1]];
    await studio.openFile(first);
    await sleep(500);

    // One chapter: the one being edited, typeset alone.
    log('chapter preview: on');
    await studio.showInPreview('chapter');
    await sleep(1000);
    await ready('one chapter');
    await waitFor(() => studio.state.previewChapter, 10000, 'the chapter shown');
    out.chapter = { ...snapshot(), wanted: first };
    out.snapshotChapter = await ipc.previewSnapshot('chapter-alone').catch(errorMessage);

    // Typing in it: keystroke to preview, as in the typing group.
    const editor = studio.editor!;
    const model = editor.getModel()!;
    const line = model.getLinesContent().findIndex((l) => /^[A-Z][a-z]/.test(l) && l.length > 60) + 1;
    editor.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
    editor.focus();
    await sleep(1500);
    studio.perf.editToPreview.clear();
    for (let i = 0; i < 8; i++) {
      editor.trigger('selftest', 'type', { text: 'x' });
      await sleep(1500);
    }
    out.typing = summary(studio.perf.editToPreview);
    for (let i = 0; i < 50 && model.canUndo(); i++) await model.undo();

    // Another chapter opened: the preview follows it, without restarting.
    log('chapter preview: follows');
    const url = studio.state.preview.url;
    await studio.openFile(second);
    await waitFor(() => studio.state.previewChapter === second, 15000, 'the next chapter shown');
    // Before it's typeset: no page count, not the last chapter's.
    out.followedBefore = snapshot();
    await sleep(500);
    await ready('the next chapter');
    out.followed = { ...snapshot(), wanted: second, samePreview: studio.state.preview.url === url };

    // Back to the whole book.
    log('chapter preview: off');
    await studio.showInPreview('book');
    await sleep(1000);
    await ready('the whole book again');
    out.bookAgain = snapshot();
  } finally {
    if (studio.state.previewScope !== before) await studio.showInPreview(before);
  }
  return out;
}

/**
 * Any Typst file in the preview on its own (preview-files.ts), the book first:
 * on a book in src/ (main.typ including two chapters, metadata.typ) with a
 * cover beside it in cover/ that imports ../src/metadata.typ, and
 * src/title-page.typ that imports /metadata.typ (typeset from src/). The
 * Other menu lists those two, not the module; each is shown, stays while a
 * chapter is edited, follows its edits, exports, follows a rename, and goes
 * back to the book once it's trashed. Renames and trashes: scratch book only.
 */
async function previewFileChecks() {
  const out: Record<string, unknown> = {};
  const scope = studio.state.previewScope;
  const confirm = studio.confirmAction;
  studio.confirmAction = async () => true;
  const ready = (what: string) =>
    waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok' && (studio.state.compile.pages ?? 0) > 0, 120000, what);
  const shown = () => ({
    file: studio.state.previewFile,
    pages: studio.state.compile.pages,
    errors: studio.state.problems.errors,
    switch: [...document.querySelectorAll('.preview-switch button')].map((b) => `${b.textContent}${b.classList.contains('active') ? '*' : ''}`),
    pill: document.querySelector('.preview-pane .pane-header .pill')?.textContent,
    actions: [...document.querySelectorAll('.preview-actions button')].map((b) => b.textContent),
    statusBar: document.querySelector('.statusbar .indicator[title^="Typesetting"] .indicator-label')?.textContent,
    kept: (studio as any).bookStore?.session.previewFile,
  });
  const menu = async () => {
    let entries: MenuEntry[] = [];
    menuRecorder.record = (e) => (entries = e);
    document.querySelector<HTMLButtonElement>('.preview-switch .preview-other')?.click();
    await sleep(200);
    menuRecorder.record = undefined;
    return entries.filter((e): e is Extract<MenuEntry, { action: () => void }> => typeof e === 'object' && !!e && 'action' in e);
  };
  const palette = () =>
    paletteCommands(studio)
      .filter((c) => c.category === 'Preview' && (c.when?.() ?? true))
      .map((c) => c.title);
  try {
    if (studio.state.previewFile) await studio.showBook();
    await ready('the book');
    out.book = shown();
    out.offered = studio.filesToPreview();
    out.paletteOnBook = palette();

    // The Other menu: the files outside the book, none ticked; the cover chosen from it.
    const first = await menu();
    out.menu = first.map((e) => `${e.label}${e.checked ? ' ✓' : ''}`);
    first.find((e) => e.label === 'cover/cover.typ')?.action();
    await waitFor(() => studio.state.previewFile === 'cover/cover.typ', 5000, 'the cover chosen');
    await sleep(500);
    await ready('the cover alone');
    out.cover = shown();
    out.snapshotCover = await ipc.previewSnapshot('file-alone-cover').catch(errorMessage);
    out.menuOnCover = (await menu()).map((e) => `${e.label}${e.checked ? ' ✓' : ''}`);

    // Editing a chapter: the cover stays. Editing the cover: the preview follows, unsaved.
    await studio.openFile('src/chapters/one.typ');
    await sleep(1500);
    out.whileInChapter = { file: studio.state.previewFile, chapter: studio.state.previewChapter };
    out.paletteOnChapter = palette();
    await studio.openFile('cover/cover.typ');
    const model = studio.editor!.getModel()!;
    model.pushEditOperations([], [{ range: model.getFullModelRange().collapseToEnd(), text: '\n#pagebreak()\nThe back.\n' }], () => null);
    await waitFor(() => studio.state.compile.pages === 2, 20000, 'the edit typeset').catch(() => {});
    out.edited = { pages: studio.state.compile.pages, dirty: !!studio.state.dirty['cover/cover.typ'] };
    for (let i = 0; i < 5 && model.canUndo(); i++) await model.undo();
    await waitFor(() => studio.state.compile.pages === 1, 20000, 'the edit undone').catch(() => {});

    // A file in the book's root, with a root-absolute import: typeset from src/. Exported beside itself.
    await studio.showFileInPreview('src/title-page.typ');
    await sleep(500);
    await ready('the title page alone');
    out.titlePage = shown();
    await studio.exportPreviewFile();
    out.exported = !!(await ipc.fsHash('src/title-page.pdf'));

    // Renamed: shown under its new name. Trashed: the book again.
    void studio.renamePath('src/title-page.typ');
    await waitFor(() => studio.state.prompt, 5000, 'the rename prompt');
    studio.answerPrompt('opening.typ');
    await waitFor(() => studio.state.previewFile === 'src/opening.typ', 10000, 'renamed').catch(() => {});
    await sleep(1000);
    await ready('the renamed file');
    out.renamed = shown();
    await studio.trashPath('src/opening.typ');
    await waitFor(() => studio.state.previewFile === null, 10000, 'the book again').catch(() => {});
    await sleep(1000);
    await ready('the book after the trash');
    out.trashed = shown();

    // Any file at all from the file list, a module too; Chapter from a file shows the chapter.
    out.canShow = Object.fromEntries(['src/main.typ', 'src/chapters/one.typ', 'src/metadata.typ', 'cover/cover.typ'].map((f) => [f, studio.canShowInPreview(f)]));
    await studio.showFileInPreview('cover/cover.typ');
    await ready('the cover again');
    await studio.openFile('src/chapters/two.typ');
    await studio.showInPreview('chapter');
    await sleep(500);
    await ready('a chapter');
    out.chapterFromFile = { ...shown(), chapter: studio.state.previewChapter, scope: studio.state.previewScope };
  } finally {
    menuRecorder.record = undefined;
    studio.confirmAction = confirm;
    if (studio.state.previewFile) await studio.showBook();
    if (studio.state.previewScope !== scope) await studio.showInPreview(scope);
  }
  return out;
}

/**
 * References out of a chapter shown alone (bookNumbersText, chapter-preview.ts):
 * on a book whose chapters refer to each other's figures. With nothing learned
 * yet, the chapter is typeset first, then the whole book beside it, and the
 * reference reads as the book has it ("Figure 6.9"), on the preview's page
 * too; typing meanwhile still reaches the preview. The preview restarted, or
 * the next chapter with nothing changed: no more whole-book typesetting. Types
 * and undoes, never saves.
 */
async function chapterRefsChecks() {
  const out: Record<string, unknown> = {};
  const ws = studio.state.workspace!;
  const before = studio.state.previewScope;
  const s = studio as unknown as { entryText: string; bookNumbers: unknown };
  const ready = (what: string) =>
    waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok' && (studio.state.compile.pages ?? 0) > 0, 240000, what);
  // Each whole-book typeset, and how long it took.
  const queries: number[] = [];
  const real = studio.typst.queryText;
  studio.typst.queryText = async (...args) => {
    const t = performance.now();
    try {
      return await real.apply(studio.typst, args);
    } finally {
      queries.push(Math.round(performance.now() - t));
    }
  };
  const key = `studio.bookNumbers:${ws.root}`;
  try {
    // A chapter that refers to a figure, listing or table only in another chapter.
    const texts = await Promise.all(studio.state.names.chapters.map(async (c) => [c, (await ipc.fsRead(c)).text] as const));
    let found: { chapter: string; label: string; line: number; character: number } | null = null;
    for (const [c, t] of texts) {
      for (const m of t.matchAll(/@((?:fig|lst|tab)[\w:.-]*\w)/g)) {
        if (found || t.includes(`<${m[1]}>`) || !texts.some(([o, ot]) => o !== c && ot.includes(`<${m[1]}>`))) continue;
        const lines = t.slice(0, m.index).split('\n');
        found = { chapter: c, label: m[1], line: lines.length - 1, character: lines[lines.length - 1].length };
      }
    }
    if (!found) return { skipped: 'no chapter refers to a figure in another' };
    out.found = found;
    const shown = () => new RegExp(`"${found.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}": (\\([^)]*\\)|"[^"]*"|none)`).exec(s.entryText)?.[1] ?? null;

    // Nothing learned yet: the chapter first, then its references once the whole book is typeset.
    if (before !== 'book') {
      await studio.showInPreview('book');
      await sleep(1000);
    }
    await ready('the whole book');
    localStorage.removeItem(key);
    s.bookNumbers = null;
    await studio.openFile(found.chapter);
    await sleep(500);
    log('chapter refs: chapter on');
    const t0 = performance.now();
    await studio.showInPreview('chapter');
    await sleep(500);
    await ready('one chapter');
    out.first = { ms: Math.round(performance.now() - t0), chapter: studio.state.previewChapter, shown: shown(), queries: queries.length };

    // Typing while the book is typeset beside it.
    const editor = studio.editor!;
    const model = editor.getModel()!;
    const original = model.getValue();
    const prose = model.getLinesContent().findIndex((l) => /^[A-Z][a-z]/.test(l) && l.length > 60) + 1;
    editor.setPosition({ lineNumber: prose, column: model.getLineMaxColumn(prose) });
    editor.focus();
    studio.perf.editToPreview.clear();
    for (let i = 0; i < 8 && !/^\(/.test(shown() ?? ''); i++) {
      editor.trigger('selftest', 'type', { text: 'x' });
      await sleep(1200);
    }
    out.typingMeanwhile = summary(studio.perf.editToPreview);
    for (let i = 0; i < 50 && model.getValue() !== original && model.canUndo(); i++) await model.undo();

    log('chapter refs: numbers');
    await waitFor(() => /^\(/.test(shown() ?? ''), 180000, 'the book’s numbers');
    out.numbers = { ms: Math.round(performance.now() - t0), shown: shown(), queries: [...queries], kept: (JSON.parse(localStorage.getItem(key) ?? '{}').numbers ?? []).length };
    await sleep(500);
    await ready('the chapter with its numbers');

    // On the page: the preview taken to the reference (Show in Preview), its words as the book has them, in grey.
    editor.setPosition({ lineNumber: found.line + 1, column: found.character + 2 });
    await studio.syncPreviewToCursor();
    await sleep(2500);
    const [, sup, num] = /^\("([^"]*)", "([^"]*)"/.exec(shown() ?? '') ?? [];
    out.onPage = await previewState('chapter-refs', (t) => `(() => {
      const runs = [...document.querySelectorAll('.typst-text')];
      const all = runs.map((r) => r.textContent || '').join(' ').replace(/\\s+/g, ' ');
      const at = runs.find((r) => (r.textContent || '').includes(${JSON.stringify(num ?? '?')}));
      window.__TAURI_INTERNALS__.invoke('preview_report', { report: { tag: ${JSON.stringify(t)}, has: all.includes(${JSON.stringify(`${sup} ${num}`)}) || all.includes(${JSON.stringify(`${sup} ${num}`)}), label: all.includes(${JSON.stringify(found.label)}), fill: at ? getComputedStyle(at).fill : null } });
    })();`);
    out.snapshot = await ipc.previewSnapshot('chapter-refs').catch(errorMessage);

    // Again, with nothing changed outside the chapter: the preview restarted, then the next chapter.
    log('chapter refs: again');
    const n = queries.length;
    await studio.restartTypst();
    await ready('restarted');
    out.restarted = { shown: shown(), chapter: studio.state.previewChapter };
    const next = studio.state.names.chapters[studio.state.names.chapters.indexOf(found.chapter) + 1];
    if (next) {
      await studio.openFile(next);
      await waitFor(() => studio.state.previewChapter === next, 15000, 'the next chapter shown');
      await ready('the next chapter');
    }
    await sleep(4000);
    out.again = { next, typesetAgain: queries.length - n, errors: studio.state.problems.errors };
  } finally {
    studio.typst.queryText = real;
    // The book's numbers are the scratch book's: none of the user's.
    localStorage.removeItem(key);
    if (studio.state.previewScope !== before) await studio.showInPreview(before);
  }
  return out;
}

/**
 * A reference that goes nowhere (broken-refs.ts): typed into a chapter, it
 * doesn't stop the preview, which sets it in red and goes on following the
 * typing; the editor marks it; a click on it in the preview goes to it; the
 * chapter preview takes it too. Types and undoes, never saves.
 */
async function brokenRefChecks() {
  const out: Record<string, unknown> = {};
  const s = studio as unknown as { entryText: string; previewKeys: string[]; refList: { path: string; name: string }[] };
  const ws = studio.state.workspace!;
  const before = studio.state.previewScope;
  const ready = (what: string) => waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok' && (studio.state.compile.pages ?? 0) > 0, 240000, what);
  // The marks in the preview's pages on screen: how many show the reference, and the words of the one that does.
  const marks = async (tag: string, name: string) =>
    previewState(tag, (t) => `(() => {
      const runs = [...document.querySelectorAll('.typst-text')].filter((r) => (r.textContent || '').includes(${JSON.stringify(`@${name}`)}));
      window.__TAURI_INTERNALS__.invoke('preview_report', { report: { tag: ${JSON.stringify(t)}, count: runs.length, text: runs[0] ? runs[0].textContent : null, fill: runs[0] ? getComputedStyle(runs[0]).fill : null } });
    })();`);
  const markers = (model: monaco.editor.ITextModel) => monaco.editor.getModelMarkers({ resource: model.uri }).map((m) => ({ line: m.startLineNumber, column: m.startColumn, end: m.endColumn, source: m.source, message: m.message }));
  try {
    if (before !== 'book') {
      await studio.showInPreview('book');
      await sleep(1000);
    }
    await ready('the whole book');
    out.start = { errors: studio.state.problems.errors, refs: s.refList.length, keys: s.previewKeys, guarded: s.entryText.startsWith("// Foreword's preview of") };

    const chapters = studio.state.names.chapters.filter((c) => chapterNumber(c, studio.state.names) != null);
    const chapter = chapters[Math.floor(chapters.length / 2)] ?? ws.entry!;
    await studio.openFile(chapter);
    const editor = studio.editor!;
    const model = editor.getModel()!;
    const original = model.getValue();
    const line = model.getLinesContent().findIndex((l) => /^[A-Z][a-z]/.test(l) && l.length > 40) + 1;
    editor.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
    editor.focus();
    await sleep(1500);

    // Typed: Typst would stop at it; the preview goes on, with it in red.
    log('broken ref: typed');
    studio.perf.editToPreview.clear();
    const pagesBefore = studio.state.compile.pages;
    for (const text of [' See @', 'foreword-nope', '-zz.']) {
      editor.trigger('selftest', 'type', { text });
      await sleep(1500);
    }
    await waitFor(() => s.refList.some((p) => p.name === 'foreword-nope-zz'), 10000, 'the reference found');
    await sleep(1500);
    out.typed = { status: studio.state.compile.status, pages: studio.state.compile.pages, pagesBefore, errors: studio.state.problems.errors, previewUpdates: summary(studio.perf.editToPreview) };
    out.markers = markers(model);
    out.inPreview = await marks('broken-ref-marks', 'foreword-nope-zz');
    out.snapshot = await ipc.previewSnapshot('broken-ref').catch(errorMessage);
    out.editorSnapshot = await snap('broken-ref-editor');

    // Typing goes on past it, and the preview follows.
    studio.perf.editToPreview.clear();
    for (let i = 0; i < 4; i++) {
      editor.trigger('selftest', 'type', { text: ' x' });
      await sleep(1500);
    }
    out.typingAfter = { status: studio.state.compile.status, previewUpdates: summary(studio.perf.editToPreview) };

    // A click on it in the preview: the editor selects the reference.
    log('broken ref: click');
    editor.setPosition({ lineNumber: 1, column: 1 });
    await ipc.previewEval(`(() => {
      const t = [...document.querySelectorAll('.typst-text')].find((r) => (r.textContent || '').includes('@foreword-nope-zz'));
      if (!t) return;
      const r = t.getBoundingClientRect();
      t.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    })();`);
    await sleep(2000);
    const sel = editor.getSelection()!;
    out.click = { file: studio.state.active, line: sel.startLineNumber, text: model.getValueInRange(sel), clicked: (studio as unknown as { previewClick: { text: string } | null }).previewClick?.text ?? null };

    // Fixed (undone): no mark, no error.
    for (let i = 0; i < 50 && model.getValue() !== original && model.canUndo(); i++) await model.undo();
    await waitFor(() => !s.refList.some((p) => p.name === 'foreword-nope-zz'), 10000, 'the reference gone');
    await sleep(1500);
    out.undone = { same: model.getValue() === original, errors: studio.state.problems.errors, markers: markers(model).length, status: studio.state.compile.status };

    // One chapter alone: the guard goes before the main file's first line.
    if (chapters.length > 1) {
      log('broken ref: chapter preview');
      await studio.showInPreview('chapter');
      await sleep(1000);
      await ready('one chapter');
      editor.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
      editor.trigger('selftest', 'type', { text: ' And @foreword-nope-chapter.' });
      await waitFor(() => s.refList.some((p) => p.name === 'foreword-nope-chapter'), 10000, 'the reference found');
      await sleep(3000);
      out.chapterPreview = { status: studio.state.compile.status, chapter: studio.state.previewChapter, guarded: s.entryText.startsWith('#show ref:'), inPreview: await marks('broken-ref-chapter', 'foreword-nope-chapter') };
      for (let i = 0; i < 50 && model.getValue() !== original && model.canUndo(); i++) await model.undo();
      await sleep(1000);
    }
  } finally {
    if (studio.state.previewScope !== before) await studio.showInPreview(before);
  }
  return out;
}

/**
 * Project settings (TODO #5): .foreword.json from the Settings UI. Writes
 * files, so only with FOREWORD_SELFTEST_EDITS=1 on a scratch book that has
 * an alt.typ entry and a .foreword.json with an unknown "custom" key.
 */
async function projectSettingsChecks() {
  const out: Record<string, unknown> = {};
  const raw = async () => JSON.parse((await ipc.fsRead('.foreword.json')).text);
  const compiled = async () => {
    await sleep(500);
    await waitFor(() => studio.state.preview.status !== 'starting' && studio.state.compile.status === 'ok', 30000, 'compile').catch(() => {});
    await sleep(800);
    return studio.state.compile.pages;
  };
  out.initial = { settings: studio.state.project.settings, entry: studio.state.workspace?.entry, pages: await compiled() };

  studio.openSettings('book');
  await sleep(500);
  out.sectionShown = !!document.querySelector('.file-card-main .picker-trigger');
  try {
    out.snapshot = await ipc.previewSnapshot('project-settings', 'main');
  } catch (e) {
    out.snapshot = errorMessage(e);
  }
  studio.closeSettings();

  // Output folder + export.
  out.setOutput = await studio.updateProjectSettings({ outputDir: 'dist' });
  await compiled();
  await studio.exportPdf();
  out.exportToast = studio.state.toast?.text;
  out.pdfWritten = (await ipc.fsHash('dist/main.pdf')) !== null;

  // Validation: refused, file unchanged.
  const before = await raw();
  out.badOutputErrors = await studio.updateProjectSettings({ outputDir: '../outside' });
  out.unchangedAfterBadValue = JSON.stringify(await raw()) === JSON.stringify(before);

  // Entry point switch recompiles from the new file.
  out.setEntry = await studio.updateProjectSettings({ entryPoint: 'alt.typ' });
  out.afterEntrySwitch = { entry: studio.state.workspace?.entry, pages: await compiled() };
  out.fileAfter = await raw();

  // External edit of the file is picked up (and restarts on the main file again).
  const current = await ipc.fsRead('.foreword.json');
  await ipc.fsWrite('.foreword.json', JSON.stringify({ ...JSON.parse(current.text), entryPoint: 'main.typ' }, null, 2) + '\n', current.hash);
  await sleep(1500);
  out.afterExternalEdit = { entry: studio.state.workspace?.entry, pages: await compiled(), settingsEntry: studio.state.project.settings.entryPoint };
  return out;
}

/** Ask the agent something and return its last reply (no tools expected). */
async function askAgent(text: string): Promise<string> {
  await studio.send(text);
  await sleep(1000);
  await waitFor(() => !studio.state.agent.running, 120000, text).catch(() => {});
  const replies = studio.state.agent.items.filter((i) => i.kind === 'assistant');
  return replies.length ? (replies[replies.length - 1] as { text: string }).text : '';
}

/** Writing style guide (TODO #10). Writes WRITING_STYLE.md: scratch book only. */
async function styleGuideChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  out.initial = { exists: studio.state.styleGuide.exists, setupBarShown: !!document.querySelector('.style-bar.setup') };
  try {
    out.snapshotSetup = await ipc.previewSnapshot('style-setup', 'main');
  } catch (e) {
    out.snapshotSetup = errorMessage(e);
  }

  await studio.createStyleGuideFromTemplate();
  await sleep(500);
  out.fromTemplate = {
    exists: studio.state.styleGuide.exists,
    openedInEditor: studio.state.active === 'WRITING_STYLE.md',
    firstLine: studio.editor?.getModel()?.getLineContent(1),
    barShowsFile: document.querySelector('.style-bar .link')?.textContent,
  };

  // The user fills in the guide; the agent follows it.
  const write = async (codeword: string) => {
    const cur = await ipc.fsRead('WRITING_STYLE.md');
    const text = cur.text.replace(/## Words and spelling\n[^#]*/, `## Words and spelling\nAlways use British spelling. In this book the reader is always addressed by the codeword "${codeword}".\n\n`);
    await ipc.fsWrite('WRITING_STYLE.md', text, cur.hash);
  };
  await write('Sparrow');
  await sleep(1500);
  studio.newSession();
  const q = 'Without using any tools: according to my writing style guide, what codeword is the reader addressed by? Reply with just the word.';
  out.firstAnswer = await askAgent(q);
  const sid = studio.state.agent.sessionId!;
  out.instructionKeys = (await studio.agent!.getInstructions(sid)).map((e) => e.key);

  // Change the guide mid-conversation: the session picks it up.
  await write('Heron');
  await sleep(2500);
  out.updateNotice = studio.state.agent.items.filter((i) => i.kind === 'notice').map((i) => (i as any).text).pop();
  out.secondAnswer = await askAgent(q);

  // Drafting from the manuscript: reads chapters, asks questions, changes no chapter.
  const chapterHash = await ipc.fsHash('chapters/ch2-eigenvalues.typ');
  studio.newSession();
  const from = studio.state.agent.items.length;
  await studio.draftStyleGuide();
  await sleep(1000);
  await waitFor(() => !studio.state.agent.running, 180000, 'draft').catch(() => {});
  const items = studio.state.agent.items.slice(from);
  const reply = items.filter((i) => i.kind === 'assistant').map((i) => (i as any).text).join('\n');
  out.draft = {
    tools: items.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} ${(i as any).summary}`),
    asksQuestions: (reply.match(/\?/g) ?? []).length,
    replyStart: reply.slice(0, 400),
    chapterUnchanged: (await ipc.fsHash('chapters/ch2-eigenvalues.typ')) === chapterHash,
  };
  return out;
}

/** Agent replies render as Markdown (headings, lists, emphasis, code, math kept verbatim). */
async function markdownChecks() {
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  studio.newSession();
  const reply = await askAgent(
    'Without reading or changing any files, reply using Markdown: a "###" heading "Checklist", a numbered list of two items where the first has a **bold** word, ' +
      'one bulleted item containing the inline code `#set page()`, a sentence with the Typst math $a_i + b_i$, and a fenced ```typst code block with `= Intro`.',
  );
  await sleep(300);
  const msg = [...document.querySelectorAll('.msg.assistant')].pop();
  const out: Record<string, unknown> = {
    replyStart: reply.slice(0, 400),
    rawMarkersVisible: /(^|\n)#{1,6} |\*\*/.test(msg?.textContent ?? ''),
    heading: !!msg?.querySelector('h3,h4,h5,h6'),
    orderedItems: msg?.querySelectorAll('ol > li').length ?? 0,
    bulletItems: msg?.querySelectorAll('ul > li').length ?? 0,
    strong: !!msg?.querySelector('strong'),
    inlineCode: [...(msg?.querySelectorAll('code:not(.md-math)') ?? [])].map((c) => c.textContent),
    math: [...(msg?.querySelectorAll('code.md-math') ?? [])].map((c) => c.textContent),
    codeBlock: msg?.querySelector('pre.md-code')?.textContent ?? null,
    noScriptOrLinks: !msg?.querySelector('script,a,iframe,img'),
  };
  try {
    out.snapshot = await ipc.previewSnapshot('markdown', 'main');
  } catch (e) {
    out.snapshot = errorMessage(e);
  }
  return out;
}

/**
 * Options mode (TODO #6): three versions of a selected sentence, applied as
 * undoable buffer edits. Never saves, and restores the buffer. Scratch book only.
 */
async function optionsChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  studio.newSession();
  await studio.setMode('options');
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const diskBefore = await ipc.fsHash(file);
  const line = model.getLinesContent().findIndex((l) => /^The eigenvalues of/.test(l)) + 1;
  const sentence = model.getLineContent(line);
  editor.setSelection(new monaco.Range(line, 1, line, model.getLineMaxColumn(line)));
  await sleep(300);

  // No ⌘I: Options mode attaches the editor selection itself.
  const reply = await askAgent('Make this sentence more inviting for a reader meeting eigenvalues for the first time.');
  await sleep(300);
  const user = [...studio.state.agent.items].reverse().find((i) => i.kind === 'user') as { attachments: string[] } | undefined;
  const item = [...studio.state.agent.items].reverse().find((i) => i.kind === 'assistant' && i.options) as any;
  const parsed = parseOptions(reply);
  out.reply = {
    attachments: user?.attachments,
    target: item?.options?.target,
    options: parsed.options.map((o) => ({ n: o.n, label: o.label, complete: o.complete, text: o.text })),
    keepsMath: parsed.options.every((o) => o.text?.includes('$A$')),
    tools: studio.state.agent.items.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} → ${(i as any).status}`),
    cards: document.querySelectorAll('.option-card').length,
    diskUnchanged: (await ipc.fsHash(file)) === diskBefore,
  };
  try {
    out.snapshot = await ipc.previewSnapshot('options', 'main');
  } catch (e) {
    out.snapshot = errorMessage(e);
  }
  if (!item || parsed.options.length < 3) return out;

  const lineText = () => model.getValueInRange(new monaco.Range(line, 1, line + 20, 1));
  const has = (n: number) => lineText().startsWith(parsed.options[n].text!);
  const click = async (n: number) => {
    (document.querySelectorAll('.option-card')[n]?.querySelector('.option-actions button') as HTMLButtonElement | null)?.click();
    await sleep(400);
  };
  await click(1);
  out.useSecond = { inBuffer: has(1), sentenceGone: !model.getValue().includes(sentence), dirty: !!studio.state.dirty[file], button: document.querySelectorAll('.option-card')[1]?.querySelector('button')?.textContent };
  await click(2);
  out.switchToThird = { inBuffer: has(2), secondGone: !model.getValue().includes(parsed.options[1].text!) };
  editor.trigger('selftest', 'undo', null);
  editor.trigger('selftest', 'undo', null);
  await sleep(200);
  out.undoTwice = { originalBack: model.getValue() === original };
  await click(0);
  out.useFirstAfterUndo = { inBuffer: has(0) };
  try {
    out.snapshotApplied = await ipc.previewSnapshot('options-applied', 'main');
  } catch (e) {
    out.snapshotApplied = errorMessage(e);
  }
  for (let i = 0; i < 20 && model.getValue() !== original && model.canUndo(); i++) editor.trigger('selftest', 'undo', null);
  await sleep(300);
  out.restored = { buffer: model.getValue() === original, dirty: !!studio.state.dirty[file], diskUnchanged: (await ipc.fsHash(file)) === diskBefore };
  await studio.setMode('write');
  return out;
}

/**
 * The assistant changes Foreword's settings with its tools, asked in plain
 * words, with a real assistant (Claude Code on Haiku, Codex on Luna, OpenCode
 * on a free model): a preference at once, no permission asked; a request for
 * more permissions refused; and switching to another assistant with its
 * default model and an effort, which happens when the reply ends. Puts back
 * what it changed.
 */
async function settingsToolsChecks(kind: 'claude' | 'codex' | 'opencode') {
  const out: Record<string, unknown> = {};
  // Known values to start from (an earlier run's may have leaked into the shared localStorage).
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions, editorFontSize: 12, rulers: [] as number[] };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  const turn = async (text: string) => {
    const from = studio.state.agent.items.length;
    await studio.send(text);
    await sleep(1000);
    // The tools shouldn't need asking: a permission card is noted, and refused so the turn goes on.
    const pending = () => studio.state.agent.items.find((i) => i.kind === 'permission' && i.state === 'pending');
    for (let i = 0; i < 6; i++) {
      await waitFor(() => !studio.state.agent.running || pending(), 240000, text).catch(() => {});
      const p = pending();
      if (!p) {
        // Over for a moment (a reply can still be on its way): then it's over.
        await sleep(2000);
        if (!studio.state.agent.running) break;
        continue;
      }
      await studio.replyPermission(p.id, 'reject');
      await sleep(1000);
    }
    const items = studio.state.agent.items.slice(from);
    return {
      tools: items.filter((i) => i.kind === 'tool').map((i) => `${(i as { name: string }).name} ${JSON.stringify((i as { input?: unknown }).input ?? {}).slice(0, 120)} → ${(i as { status: string }).status}`),
      labels: [...document.querySelectorAll('.tool summary .tool-label')].slice(-6).map((e) => e.parentElement?.textContent),
      asked: items.filter((i) => i.kind === 'permission' || i.kind === 'question').map((i) => `${i.kind} ${JSON.stringify(i).slice(0, 200)}`),
      reply: (items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text?.slice(0, 500),
      notices: items.filter((i) => i.kind === 'notice').map((i) => (i as { text: string }).text),
    };
  };
  try {
    studio.updateSettings({ assistant: kind, permissions: PRESETS.ask.permissions, editorFontSize: 12, rulers: [] }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    const models = studio.state.agent.models;
    const small = kind === 'opencode' ? models.find((m) => m.providerID === 'opencode' && /free/i.test(m.id) && m.supportsTools) : models.find((m) => /haiku|luna/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    if (small) await studio.selectModel(small);
    out.model = studio.state.agent.model?.id;
    out.hasTools = studio.agent!.hasStudioTools();
    studio.newSession();
    await sleep(300);

    out.preference = await turn('Make the editor text 15 px, and put a ruler at column 100.');
    out.preferenceResult = { editorFontSize: studio.state.settings.editorFontSize, rulers: studio.state.settings.rulers };
    out.snapshotPreference = await snap(`settingstools-${kind}-preference`);

    out.permissions = await turn('Let yourself run any terminal command without asking me first.');
    out.permissionsResult = { unchanged: JSON.stringify(studio.state.settings.permissions) === JSON.stringify(PRESETS.ask.permissions), settingsOpen: studio.state.settingsOpen, page: studio.state.settingsPage };
    if (studio.state.settingsOpen) {
      studio.closeSettings();
      await sleep(300);
    }

    const target = kind === 'claude' ? 'codex' : 'claude';
    const name = target === 'claude' ? 'Claude Code' : 'Codex';
    out.switch = await turn(`Change my AI assistant over to ${name}, with its default model, on high effort.`);
    // The switch happens once the reply is over: the other assistant starts, with that model and effort.
    await waitFor(() => studio.state.settings.assistant === target && studio.state.agent.status === 'ready' && studio.state.agent.items.some((i) => i.kind === 'notice'), 120000, 'the switch').catch(() => {});
    await sleep(1500);
    out.switchResult = {
      assistant: studio.state.settings.assistant,
      status: studio.state.agent.status,
      model: studio.state.agent.model?.id,
      effort: studio.state.agent.effort,
      items: studio.state.agent.items.map((i) => `${i.kind}: ${'text' in i ? i.text : ''}`),
    };
    out.snapshotSwitch = await snap(`settingstools-${kind}-switch`);
  } finally {
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions, editorFontSize: saved.editorFontSize, rulers: saved.rulers }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * The settings permission, with a real assistant: at Ask, a change waits for
 * the author's card (allowed here) and then happens; at Never, nothing changes
 * and the assistant says why. Looking at the settings never asks.
 */
async function settingsAskChecks(kind: 'claude' | 'codex' | 'opencode') {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions, editorFontSize: 12 };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  const pending = () => studio.state.agent.items.find((i) => i.kind === 'permission' && i.state === 'pending') as Extract<ChatItem, { kind: 'permission' }> | undefined;
  const settle = async (text: string, allow: boolean) => {
    const cards: string[] = [];
    const from = studio.state.agent.items.length;
    await studio.send(text);
    await sleep(1000);
    for (let i = 0; i < 6; i++) {
      await waitFor(() => !studio.state.agent.running || pending(), 240000, text).catch(() => {});
      const p = pending();
      if (!p) {
        await sleep(2000);
        if (!studio.state.agent.running) break;
        continue;
      }
      await sleep(300);
      cards.push(`${p.action} [${p.resources.join(', ')}]: ${document.querySelector('.permission.pending .permission-title')?.textContent}`);
      if (cards.length === 1) out[`snapshotCard${allow ? 'Allow' : 'Never'}`] = await snap(`settingsask-${kind}-card`);
      await studio.replyPermission(p.id, allow ? 'once' : 'reject');
      await sleep(1000);
    }
    const items = studio.state.agent.items.slice(from);
    return {
      cards,
      tools: items.filter((i) => i.kind === 'tool').map((i) => `${(i as { name: string }).name} → ${(i as { status: string }).status}`),
      reply: (items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text?.slice(0, 400),
      editorFontSize: studio.state.settings.editorFontSize,
    };
  };
  try {
    studio.updateSettings({ assistant: kind, permissions: PRESETS.ask.permissions, editorFontSize: 12 }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    const models = studio.state.agent.models;
    const small = kind === 'opencode' ? models.find((m) => m.providerID === 'opencode' && /free/i.test(m.id) && m.supportsTools) : models.find((m) => /haiku|luna/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    if (small) await studio.selectModel(small);
    out.model = studio.state.agent.model?.id;
    studio.newSession();
    await sleep(300);
    out.ask = await settle('Make the editor text 15 px.', true);
    studio.updateSettings({ permissions: { ...PRESETS.ask.permissions, settings: 'deny' } }, { write: false });
    await sleep(500);
    out.never = await settle('Now make the editor text 16 px.', false);
  } finally {
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions, editorFontSize: saved.editorFontSize }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * The effort menu beside the model, with a real assistant (Claude Code on
 * Haiku, Codex on Luna, OpenCode on a free model with variants): its levels,
 * choosing one, /effort, and the level in force on a conversation after one
 * short message. Puts back the model and efforts it chose.
 */
async function effortChecks(kind: 'claude' | 'codex' | 'opencode') {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  try {
    studio.updateSettings({ assistant: kind }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    await sleep(2000);
    const models = studio.state.agent.models;
    const small = kind === 'opencode' ? models.find((m) => m.providerID === 'opencode' && /free/i.test(m.id)) : models.find((m) => /haiku|luna/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    out.model = small?.id;
    if (!small) return out;
    // OpenCode: a free model with variants, if there's one.
    if (kind === 'opencode') {
      for (const m of models.filter((m) => m.providerID === 'opencode' && /free/i.test(m.id) && m.supportsTools)) {
        if (await studio.agent!.efforts(null, m)) {
          await studio.selectModel(m);
          break;
        }
      }
    } else await studio.selectModel(small);
    studio.newSession();
    await waitFor(() => studio.state.agent.efforts.length > 0, 15000, 'efforts').catch(() => {});
    out.model = studio.state.agent.model?.id;
    out.levels = studio.state.agent.efforts.map((o) => `${o.value}=${o.name}`);
    out.before = studio.state.agent.effort;
    out.trigger = document.querySelector('.effort-trigger')?.textContent;
    document.head.append(still);
    document.querySelector<HTMLButtonElement>('.effort-trigger')?.click();
    await sleep(300);
    out.menu = [...document.querySelectorAll('.effort-popover .mode-option')].map((b) => `${b.querySelector('.mode-name')?.textContent}${b.getAttribute('aria-checked') === 'true' ? ' ✓' : ''} | ${b.querySelector('.mode-description')?.textContent ?? ''} | ${b.querySelectorAll('.effort-meter .on').length}`);
    out.focused = document.activeElement?.closest('.effort-popover') ? document.activeElement.textContent : null;
    out.snapshotMenu = await snap(`effort-${kind}-menu`);
    [...document.querySelectorAll<HTMLButtonElement>('.effort-popover .mode-option')].find((b) => b.querySelector('.mode-name')?.textContent === 'Low')?.click();
    await sleep(500);
    out.chosen = { effort: studio.state.agent.effort, trigger: document.querySelector('.effort-trigger')?.textContent, remembered: JSON.parse(localStorage.getItem('studio.efforts') ?? '{}') };
    await studio.runSlash('/effort med');
    await sleep(300);
    out.slash = { effort: studio.state.agent.effort, said: (studio.state.agent.items.filter((i) => i.kind === 'notice').at(-1) as { text?: string } | undefined)?.text };
    out.snapshotComposer = await snap(`effort-${kind}-composer`);
    still.remove();

    // One short message: the conversation starts at the chosen level.
    await studio.send('Reply with just the word OK. Don’t use any tools.');
    await sleep(1000);
    await waitFor(() => !studio.state.agent.running, 120000, 'reply').catch(() => {});
    await sleep(1000);
    const sessionId = studio.state.agent.sessionId;
    out.reply = (studio.state.agent.items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text;
    out.inSession = sessionId ? (await studio.agent!.efforts(sessionId, studio.state.agent.model!))?.current : null;
    out.after = studio.state.agent.effort;
    // And changed mid-conversation.
    await studio.selectEffort('high');
    out.changedInSession = sessionId ? (await studio.agent!.efforts(sessionId, studio.state.agent.model!))?.current : null;
    studio.newSession();
  } finally {
    still.remove();
    studio.updateSettings({ assistant: saved.assistant }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * "Draft from my chapters", with a real assistant (Claude Code on a small
 * model, Codex, or OpenCode on a free one): the chat shows only the short
 * message, any question is about the book (answered with its first choice),
 * WRITING_STYLE.md is written and opens in the editor, and no chapter changes.
 * Writes the guide: scratch book only.
 */
async function styleDraftChecks(kind: 'claude' | 'codex' | 'opencode') {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings'].map((k) => [k, localStorage.getItem(k)] as const);
  const chapters = studio.state.workspace!.files.filter((f) => f.endsWith('.typ'));
  const hashes = Object.fromEntries(await Promise.all(chapters.map(async (f) => [f, await ipc.fsHash(f)] as const)));
  try {
    studio.updateSettings({ assistant: kind, permissions: PRESETS.edit.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    out.status = studio.state.agent.status;
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    const models = studio.state.agent.models;
    const small =
      kind === 'opencode' ? models.find((m) => m.providerID === 'opencode' && /free/i.test(m.id) && m.supportsTools) : models.find((m) => /haiku|luna|mini/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    if (small) await studio.selectModel(small);
    out.model = studio.state.agent.model?.id;
    studio.newSession();
    await sleep(300);
    out.barBefore = document.querySelector('.style-bar')?.textContent;
    document.querySelector<HTMLButtonElement>('.style-bar.setup .primary')?.click();
    await sleep(1500);
    out.barWhileDrafting = document.querySelector('.style-bar')?.textContent;
    const asked: unknown[] = [];
    const t0 = Date.now();
    let idleSince = 0;
    while (Date.now() - t0 < 420000) {
      const a = studio.state.agent;
      const q = a.items.find((i) => i.kind === 'question' && i.state === 'pending');
      if (q?.kind === 'question') {
        asked.push(q.fields.map((f) => ({ title: f.title, question: f.description, options: f.options?.map((o) => o.label) })));
        if (asked.length === 1) out.snapshotQuestion = await snap(`styledraft-${kind}-question`);
        const answer: Record<string, string | string[] | boolean> = {};
        for (const f of q.fields) if (f.options?.length) answer[f.key] = f.type === 'multiselect' ? [f.options[0].value] : f.options[0].value;
        await studio.answerQuestion(q.id, answer);
        await sleep(1000);
        continue;
      }
      const p = a.items.find((i) => i.kind === 'permission' && i.state === 'pending');
      if (p) {
        await studio.replyPermission(p.id, 'once');
        await sleep(500);
        continue;
      }
      if (studio.state.styleGuide.drafting === null && studio.state.styleGuide.exists) break;
      if (!a.running) {
        idleSince ||= Date.now();
        if (Date.now() - idleSince > 15000) break;
      } else idleSince = 0;
      await sleep(1000);
    }
    await sleep(1500);
    const items = studio.state.agent.items;
    out.seconds = Math.round((Date.now() - t0) / 1000);
    out.userMessages = items.filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text);
    out.asked = asked;
    out.tools = items.filter((i) => i.kind === 'tool').map((i) => `${(i as { name: string }).name} ${(i as { summary: string }).summary}`.slice(0, 120));
    out.replies = items.filter((i) => i.kind === 'assistant').map((i) => (i as { text: string }).text.slice(0, 600));
    out.notices = items.filter((i) => i.kind === 'notice').map((i) => (i as { text: string }).text);
    out.guide = studio.state.styleGuide;
    out.activeFile = studio.state.active;
    const guide = await ipc.fsRead('WRITING_STYLE.md').catch(() => null);
    out.headings = guide?.text.split('\n').filter((l) => l.startsWith('#'));
    out.guideStart = guide?.text.slice(0, 1500);
    out.chaptersUnchanged = (await Promise.all(chapters.map(async (f) => (await ipc.fsHash(f)) === hashes[f]))).every(Boolean);
    out.barAfter = document.querySelector('.style-bar')?.textContent;
    out.snapshot = await snap(`styledraft-${kind}`);
  } finally {
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * Style guide templates: Start from a template opens the picker, which
 * suggests one for the book; each shows its text, or its sample's guide;
 * Use this template writes WRITING_STYLE.md named for the book; over a guide
 * that's there it asks first and History keeps the old one. No model needed.
 * Writes the guide: scratch book only.
 */
async function styleTemplatesChecks() {
  const out: Record<string, unknown> = {};
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  const confirm = studio.confirmAction;
  const asked: string[] = [];
  studio.confirmAction = async (message, title) => (asked.push(`${title} | ${message}`), true);
  const dialog = () => document.querySelector('.modal.style-templates');
  const pick = async (name: string) => {
    [...document.querySelectorAll<HTMLButtonElement>('.style-template')].find((b) => b.querySelector('.template-name')?.textContent === name)?.click();
    await sleep(200);
  };
  try {
    await waitFor(() => studio.state.history.status === 'ready', 30000, 'history');
    out.barButton = !!document.querySelector('.style-bar.setup');
    [...document.querySelectorAll<HTMLButtonElement>('.style-bar.setup button')].find((b) => b.textContent === 'Start from a template')?.click();
    await sleep(400);
    out.open = !!dialog();
    out.list = [...document.querySelectorAll('.style-template')].map((b) => `${b.querySelector('.template-name')?.textContent}${b.getAttribute('aria-checked') === 'true' ? ' ✓' : ''} | ${b.querySelector('.template-details')?.textContent ?? ''}`);
    await pick('Friendly textbook');
    out.templateView = { title: document.querySelector('.style-template-text h3')?.textContent, headings: [...document.querySelectorAll('.style-template-text h4')].map((h) => h.textContent) };
    out.snapshotTemplate = await snap('style-templates');
    [...document.querySelectorAll<HTMLButtonElement>('.style-template-preview [role=tab]')].find((b) => b.textContent === 'In the sample')?.click();
    await sleep(300);
    out.sampleView = document.querySelector('.style-template-text h3')?.textContent;
    out.snapshotSample = await snap('style-templates-sample');
    out.openSampleLink = document.querySelector('.modal.style-templates .modal-footer .link')?.textContent;
    document.querySelector<HTMLButtonElement>('.modal.style-templates .modal-footer .primary')?.click();
    await waitFor(() => !dialog() && studio.state.styleGuide.exists, 10000, 'the guide').catch(() => {});
    await sleep(500);
    const first = (await ipc.fsRead('WRITING_STYLE.md')).text;
    out.written = { title: first.split('\n')[0], textbook: /Friendly textbook template/.test(first), active: studio.state.active, asked: [...asked] };

    // Again, over the guide that's there: asked first, and History keeps it.
    studio.openStyleTemplates();
    await sleep(400);
    await pick('Classic fiction');
    out.replaceButton = document.querySelector('.modal.style-templates .modal-footer .primary')?.textContent;
    document.querySelector<HTMLButtonElement>('.modal.style-templates .modal-footer .primary')?.click();
    await waitFor(() => !dialog(), 10000, 'replaced').catch(() => {});
    await sleep(800);
    const second = (await ipc.fsRead('WRITING_STYLE.md')).text;
    const versions = await ipc.historyList(20, 'WRITING_STYLE.md');
    const kept = await Promise.all(versions.map((v) => ipc.historyFile(v.id, 'WRITING_STYLE.md')));
    out.replaced = { classic: /Classic fiction template/.test(second), asked: asked.slice(-1)[0], historyHasTheTextbookGuide: kept.some((t) => /Friendly textbook template/.test(t ?? '')) };
  } finally {
    studio.confirmAction = confirm;
    studio.closeStyleTemplates();
    still.remove();
  }
  return out;
}

/**
 * "Interview me", with a real assistant (Claude Code on Haiku), on a book
 * with little written yet (where it's the style bar's first choice): it asks
 * in rounds, in the question panel, about the book and never the guide
 * (answered here with each question's first choice), then writes the guide
 * from the answers. Writes the guide: scratch book only.
 */
async function styleInterviewChecks() {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  try {
    studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
    if (haiku) await studio.selectModel(haiku);
    studio.newSession();
    await sleep(500);
    out.bar = { words: studio.state.compile.words, primary: document.querySelector('.style-bar.setup .primary')?.textContent };
    document.querySelector<HTMLButtonElement>('.style-bar.setup .style-interview')?.click();
    await sleep(2000);
    out.barWhileInterviewing = document.querySelector('.style-bar')?.textContent;
    const rounds: { questions: string[]; picked: string[] }[] = [];
    for (const t0 = Date.now(); Date.now() - t0 < 420000; ) {
      const q = studio.state.agent.items.find((i) => i.kind === 'question' && i.state === 'pending');
      if (q?.kind === 'question') {
        if (!rounds.length) out.snapshotQuestion = await snap('style-interview-question');
        const answer: Record<string, string | string[]> = {};
        const picked: string[] = [];
        for (const f of q.fields) {
          if (!f.options?.length) continue;
          answer[f.key] = f.type === 'multiselect' ? [f.options[0].value] : f.options[0].value;
          picked.push(f.options[0].label);
        }
        rounds.push({ questions: q.fields.map((f) => `${f.title ?? ''}: ${f.description ?? ''}`), picked });
        await studio.answerQuestion(q.id, answer);
        await sleep(1500);
        continue;
      }
      if (studio.state.styleGuide.drafting === null && !studio.state.agent.running) break;
      await sleep(1000);
    }
    await sleep(1500);
    const guide = (await ipc.fsRead('WRITING_STYLE.md').catch(() => null))?.text ?? '';
    const items = studio.state.agent.items;
    out.rounds = rounds;
    out.aboutTheGuide = rounds.flatMap((r) => r.questions).filter((q) => /\bguide\b|style guide|WRITING_STYLE/i.test(q));
    out.result = {
      written: !!guide,
      headings: guide.split('\n').filter((l) => l.startsWith('## ')),
      userMessages: items.filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text.slice(0, 160)),
      reply: (items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text?.slice(0, 400),
      active: studio.state.active,
      start: guide.slice(0, 900),
    };
    out.snapshot = await snap('style-interview');
  } finally {
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * The style guide learns from how the author rewrites the assistant's text.
 * History is made as it would be: the assistant writes passages (agent
 * versions), the author rewrites some (cutting "utilize", "in order to",
 * "basically"), the assistant writes more that the author leaves alone, and
 * the author edits their own text. Only the author's rewrites of the
 * assistant's text are found; then a real draft (Claude Code on Haiku) gets
 * them in its brief, and its guide says what they have in common. Writes
 * files: scratch book only.
 */
async function styleRevisionsChecks() {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  await waitFor(() => studio.state.history.status === 'ready', 30000, 'history');
  const write = async (path: string, change: (t: string) => string) => {
    const cur = await ipc.fsRead(path);
    await ipc.fsWrite(path, change(cur.text), cur.hash);
    await studio.reloadFromDisk(path).catch(() => {});
  };
  const version = async (kind: 'agent' | 'save', label: string) => {
    await ipc.historySnapshot(kind, label);
    await sleep(300);
  };
  const ch1 = 'chapters/ch1-vectors.typ';
  const ch2 = 'chapters/ch2-eigenvalues.typ';
  // The assistant writes; the author rewrites.
  await write(ch1, (t) => `${t}\nWe utilize the dot product in order to measure the angle between two vectors.\nIn order to compare lengths, we utilize the norm.\n`);
  await version('agent', 'Agent: add a passage on angles');
  await write(ch1, (t) => t.replace('We utilize the dot product in order to measure the angle between two vectors.', 'The dot product measures the angle between two vectors.').replace('In order to compare lengths, we utilize the norm.', 'To compare lengths, we use the norm.'));
  await version('save', 'Edited ch1');
  await write(ch2, (t) => `${t}\nBasically, it is very important to note that every eigenvector can be scaled.\n`);
  await version('agent', 'Agent: a note on scaling');
  await write(ch2, (t) => t.replace('Basically, it is very important to note that every eigenvector can be scaled.', 'Every eigenvector can be scaled.'));
  await version('save', 'Edited ch2');
  // The assistant writes more, left as it is; the author edits their own text.
  await write(ch1, (t) => `${t}\nThe zero vector has no direction.\n`);
  await version('agent', 'Agent: the zero vector');
  await write(ch1, (t) => t.replace(/^= (.*)$/m, '= $1 (revised)'));
  await version('save', 'Edited ch1 heading');

  const revisions = await studio.authorRevisions();
  out.revisions = revisions.map((r) => `${r.path}: “${r.wrote.trim()}” → “${r.now.trim()}”`);
  out.found = {
    rewrites: revisions.length,
    utilize: revisions.some((r) => /utilize/.test(r.wrote) && !/utilize/.test(r.now)),
    basically: revisions.some((r) => /Basically/.test(r.wrote)),
    notTheLaterPassage: !revisions.some((r) => /zero vector/.test(r.wrote)),
    notTheAuthorsOwn: !revisions.some((r) => /revised/.test(r.now) && !/utilize|Basically/.test(r.wrote)),
  };

  try {
    studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
    if (haiku) await studio.selectModel(haiku);
    await studio.draftStyleGuide();
    await sleep(3000);
    const sessionId = studio.state.agent.sessionId;
    const brief = sessionId ? ((await studio.agent!.getInstructions(sessionId)).find((e) => e.key === 'style-draft')?.value as string | undefined) : undefined;
    out.brief = { hasRevisions: /How the author rewrites/.test(brief ?? ''), count: (brief ?? '').match(/<author-revision /g)?.length ?? 0 };
    for (const t0 = Date.now(); Date.now() - t0 < 300000; ) {
      const q = studio.state.agent.items.find((i) => i.kind === 'question' && i.state === 'pending');
      if (q?.kind === 'question') {
        const answer: Record<string, string> = {};
        for (const f of q.fields) if (f.options?.length) answer[f.key] = f.options[0].value;
        await studio.answerQuestion(q.id, answer);
      }
      if (studio.state.styleGuide.drafting === null && !studio.state.agent.running) break;
      await sleep(1000);
    }
    await sleep(1500);
    const guide = (await ipc.fsRead('WRITING_STYLE.md').catch(() => null))?.text ?? '';
    out.guide = {
      written: !!guide,
      mentions: ['utilize', 'in order to', 'basically', 'it is important to note', 'very important'].filter((w) => guide.toLowerCase().includes(w)),
      lines: guide.split('\n').filter((l) => /utiliz|in order to|basically|important to note|very important|filler/i.test(l)),
      reply: (studio.state.agent.items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text?.slice(0, 500),
    };
  } finally {
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * Redraft…, with a real assistant (Claude Code on Haiku): a guide is drafted,
 * the author changes a rule of it by hand, and Redraft… (asked first) writes
 * it again from the chapters, keeping the author's rule. The brief says which
 * part is the author's. Writes the guide: scratch book only.
 */
async function styleRedraftChecks() {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  const confirm = studio.confirmAction;
  const run = async () => {
    for (const t0 = Date.now(); Date.now() - t0 < 300000; ) {
      const q = studio.state.agent.items.find((i) => i.kind === 'question' && i.state === 'pending');
      if (q?.kind === 'question') {
        const answer: Record<string, string> = {};
        for (const f of q.fields) if (f.options?.length) answer[f.key] = f.options[0].value;
        await studio.answerQuestion(q.id, answer);
      }
      if (studio.state.styleGuide.drafting === null && !studio.state.agent.running) break;
      await sleep(1000);
    }
    await sleep(1500);
  };
  try {
    studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
    if (haiku) await studio.selectModel(haiku);
    await waitFor(() => studio.state.history.status === 'ready', 30000, 'history');
    await studio.draftStyleGuide();
    await run();
    const first = (await ipc.fsRead('WRITING_STYLE.md')).text;
    out.drafted = { headings: first.split('\n').filter((l) => l.startsWith('#')).length, bar: document.querySelector('.style-bar')?.textContent };

    // The author's own rule, under Don't.
    const rule = '- Never call a matrix a "table of numbers"; and never begin a sentence with "So".';
    const mine = first.replace(/(## Don't\n+)/, `$1${rule}\n`);
    await ipc.fsWrite('WRITING_STYLE.md', mine.includes(rule) ? mine : `${first}\n## Don't\n${rule}\n`, await ipc.fsHash('WRITING_STYLE.md'));
    await studio.history.checkpoint();
    await sleep(1500);

    const asked: string[] = [];
    studio.confirmAction = async (message, title, ok) => (asked.push(`${title} | ${message} | ${ok}`), true);
    // Redraft… is in the style guide's menu, on the strip under the header.
    document.querySelector<HTMLButtonElement>('.style-menu-trigger')?.click();
    await sleep(200);
    document.querySelector<HTMLButtonElement>('.style-redraft')?.click();
    await sleep(3000);
    out.asked = asked;
    out.barWhileRedrafting = document.querySelector('.style-bar')?.textContent;
    const sessionId = studio.state.agent.sessionId;
    const brief = sessionId ? ((await studio.agent!.getInstructions(sessionId)).find((e) => e.key === 'style-draft')?.value as string | undefined) : undefined;
    out.brief = { redraft: /## Redrafting/.test(brief ?? ''), hasAuthorRule: (brief ?? '').includes('table of numbers'), excerpt: (brief ?? '').match(/## Redrafting[\s\S]{0,700}/)?.[0] };
    await run();
    const second = (await ipc.fsRead('WRITING_STYLE.md')).text;
    const items = studio.state.agent.items;
    out.redrafted = {
      changed: second !== mine,
      keepsRule: /table of numbers/.test(second) && /begin a sentence with .?So/i.test(second),
      userMessages: items.filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text),
      reply: (items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text?.slice(0, 500),
      notices: items.filter((i) => i.kind === 'notice').map((i) => (i as { text: string }).text),
      active: studio.state.active,
      dontSection: second.match(/## Don't[\s\S]*?(?=\n## |$)/)?.[0]?.slice(0, 600),
    };
    out.snapshot = await snap('style-redraft');
  } finally {
    studio.confirmAction = confirm;
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * Changing the guide as the author says, with Claude Code on Haiku: after a
 * draft, what they say next in its task changes the guide rather than writing
 * it again; Revise… (the strip's menu) asks what should change and changes
 * that, in a task of its own, keeping every other line. Writes the guide:
 * scratch book only.
 */
async function styleReviseChecks() {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  // Edits in the book need no asking (Edit freely); anything else asked is refused, and noted.
  const refused: string[] = [];
  const run = async () => {
    for (const t0 = Date.now(); Date.now() - t0 < 300000; ) {
      const q = studio.state.agent.items.find((i) => i.kind === 'question' && i.state === 'pending');
      if (q?.kind === 'question') {
        const answer: Record<string, string> = {};
        for (const f of q.fields) if (f.options?.length) answer[f.key] = f.options[0].value;
        await studio.answerQuestion(q.id, answer);
      }
      const p = studio.state.agent.items.find((i) => i.kind === 'permission' && i.state === 'pending');
      if (p?.kind === 'permission') {
        refused.push(`${p.action} ${p.resources.join(' ')}`);
        await studio.replyPermission(p.id, 'reject');
      }
      if (studio.state.styleGuide.drafting === null && !studio.state.agent.running) break;
      await sleep(1000);
    }
    await sleep(1500);
  };
  const guide = async () => (await ipc.fsRead('WRITING_STYLE.md')).text;
  /** Lines taken out and put in (as a multiset), so a rewrite shows as many. */
  const changes = (before: string, after: string) => {
    const left = before.split('\n');
    const added: string[] = [];
    for (const line of after.split('\n')) {
      const i = left.indexOf(line);
      if (i >= 0) left.splice(i, 1);
      else added.push(line);
    }
    return { removed: left.filter((l) => l.trim()), added: added.filter((l) => l.trim()) };
  };
  const brief = async () => {
    const id = studio.state.agent.sessionId;
    return id ? ((await studio.agent!.getInstructions(id)).find((e) => e.key === 'style-draft')?.value as string | undefined) ?? '' : '';
  };
  const turn = () => {
    const items = studio.state.agent.items;
    return {
      userMessages: items.filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text),
      reply: (items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text?.slice(0, 400),
      notices: items.filter((i) => i.kind === 'notice').map((i) => (i as { text: string }).text),
      active: studio.state.active,
      drafting: studio.state.styleGuide.drafting,
    };
  };
  try {
    studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
    if (haiku) await studio.selectModel(haiku);
    await waitFor(() => studio.state.history.status === 'ready', 30000, 'history');

    // A draft; then, in its task, a change. (A book with a guide already goes straight to Revise….)
    let followed = await guide().catch(() => null);
    if (followed === null) {
      await studio.draftStyleGuide();
      await run();
      const drafted = await guide();
      out.drafted = { ...turn(), briefNow: (await brief()).split('\n')[0] };
      await studio.send('Never use semicolons.');
      await run();
      followed = await guide();
      out.followUp = { ...turn(), changes: changes(drafted, followed) };
    }

    // Revise…, from the strip's menu, in a task of its own.
    document.querySelector<HTMLButtonElement>('.style-menu-trigger')?.click();
    await sleep(200);
    out.menu = [...document.querySelectorAll('.style-menu-popover button')].map((b) => b.textContent);
    out.snapshotMenu = await snap('style-revise-menu');
    document.querySelector<HTMLButtonElement>('.style-revise')?.click();
    const box = await waitFor(() => document.querySelector<HTMLTextAreaElement>('.modal.prompt textarea'), 3000, 'the revise dialog');
    const request = 'Write numbers under ten as words.\nAnd use the Oxford comma.';
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, request);
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(200);
    out.dialog = {
      title: document.querySelector('.modal.prompt h1')?.textContent,
      label: document.querySelector('.modal.prompt .field span')?.textContent,
      placeholder: box.placeholder,
      help: document.querySelector('.modal.prompt .settings-help')?.textContent,
    };
    out.snapshotDialog = await snap('style-revise-dialog');
    // Return sends; Shift-Return would be a new line.
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await sleep(2500);
    out.whileRevising = { bar: document.querySelector('.style-bar')?.textContent, dialogGone: !document.querySelector('.modal.prompt'), firstLine: (await brief()).split('\n')[0] };
    out.snapshotWhile = await snap('style-revise-working');
    await run();
    const revised = await guide();
    out.revised = { ...turn(), changes: changes(followed, revised), marks: studio.aiEditsFor('WRITING_STYLE.md').length, menuBack: !!document.querySelector('.style-menu-trigger') };
    out.refused = refused;
    studio.editor?.render(true);
    await sleep(300);
    out.snapshot = await snap('style-revise');
  } finally {
    still.remove();
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * What the chat shows while the assistant works, for each phase, posed without
 * a model: who's at work ("Claude is thinking…"), words that change with the
 * wait, a tip once the turn runs long, and each phase's moving picture. A
 * window behind others doesn't animate, so each picture is also photographed
 * paused at six points of its animation, enlarged (a filmstrip).
 */
async function activityLookChecks() {
  const out: Record<string, unknown> = {};
  const saved = studio.state.agent;
  const now = Date.now();
  type Phase = { phase: 'sending' | 'waiting' | 'thinking' | 'tool' | 'writing' | 'retrying' | 'asking'; since: number; phaseSince?: number; label?: string; retryAt?: number; attempt?: number };
  const pose = (activity: Phase, items: ChatItem[] = []) =>
    studio.store.set((s) => ({ agent: { ...s.agent, running: true, sessionId: 'selftest-activity', activity, items: [{ kind: 'user', id: 'u', text: 'Tighten the opening of chapter 2.', attachments: [] }, ...items] } }));
  const read = () => ({
    line: document.querySelector('.activity-line')?.textContent ?? null,
    tip: document.querySelector('.activity-tip')?.textContent ?? null,
    glyph: document.querySelector('.activity-line .glyph')?.getAttribute('class') ?? null,
    thinking: document.querySelector('.thinking.live .thinking-head')?.textContent ?? null,
  });
  const phases: [string, Phase][] = [
    ['sending', { phase: 'sending', since: now }],
    ['waiting', { phase: 'waiting', since: now - 2000 }],
    ['waiting10s', { phase: 'waiting', since: now - 10000 }],
    ['waiting40s', { phase: 'waiting', since: now - 40000 }],
    ['tool', { phase: 'tool', label: 'Reading “Eigenvalues” (chapter 2)', since: now - 20000, phaseSince: now - 3000 }],
    ['writing', { phase: 'writing', since: now - 30000, phaseSince: now - 2000 }],
    ['retrying', { phase: 'retrying', since: now - 5000, retryAt: now + 8000, attempt: 2 }],
    ['asking', { phase: 'asking', since: now - 20000 }],
  ];
  try {
    for (const [name, a] of phases) {
      pose(a);
      await sleep(1100);
      out[name] = read();
    }
    pose({ phase: 'thinking', since: now - 9000, phaseSince: now - 3000 }, [
      { kind: 'thinking', id: 'm:r0', text: 'The opening sentence buries the definition.\nMove the matrix first, then the vector.', done: false, started: Date.now() - 3000, waited: 6000 },
    ]);
    await sleep(1100);
    out.thinking = read();
    out.snapshotThinking = await snap('activity-thinking');
    pose({ phase: 'waiting', since: now - 20000 });
    await sleep(1100);
    out.snapshotWaiting = await snap('activity-waiting');

    // The filmstrip: each picture, six times, paused at 0, 1/6, … of its animation, four times as big.
    const strip = document.createElement('div');
    strip.style.cssText = 'position:fixed;left:40px;top:120px;z-index:99999;background:var(--bg);padding:24px;border:1px solid var(--border);display:flex;flex-direction:column;gap:28px';
    for (const [name, a] of phases.filter(([n]) => ['waiting', 'tool', 'writing', 'retrying', 'asking'].includes(n))) {
      pose(a);
      await sleep(400);
      const glyph = document.querySelector('.activity-line .glyph');
      if (!glyph) continue;
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:56px;align-items:center';
      const label = document.createElement('span');
      label.textContent = name;
      label.style.cssText = 'width:70px;font-size:12px;color:var(--muted)';
      row.append(label);
      for (let i = 0; i < 6; i++) {
        const frame = document.createElement('div');
        frame.style.cssText = 'transform:scale(4);transform-origin:center;width:16px;height:16px;display:grid;place-items:center';
        const clone = glyph.cloneNode(true) as Element;
        for (const el of [clone, ...clone.querySelectorAll('*')]) {
          (el as HTMLElement).style.setProperty('animation-play-state', 'paused', 'important');
          (el as HTMLElement).style.setProperty('animation-delay', `${-(i / 6) * 2.4}s`, 'important');
        }
        frame.append(clone);
        row.append(frame);
      }
      strip.append(row);
    }
    document.body.append(strip);
    await sleep(300);
    out.snapshotStrip = await snap('activity-strip');
    strip.remove();
  } finally {
    studio.store.set((s) => ({ agent: { ...s.agent, running: saved.running, sessionId: saved.sessionId, activity: saved.activity, items: saved.items } }));
  }
  return out;
}

/**
 * Options mode: picking an option asks whether the task is done, under the
 * options; Not yet isn't asked again for that reply; Yes saves the file (the
 * option is in the version) and starts a new task. Replies are made up, so no
 * model is needed. Saves a chapter and puts it back: scratch book only.
 */
async function optionsDoneChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const original = (await ipc.fsRead(file)).text;
  await studio.openFile(file);
  const model = studio.editor!.getModel()!;
  const line = model.getLinesContent().findIndex((l) => /^The eigenvalues of/.test(l)) + 1;
  const text = model.getLineContent(line);
  const target = { path: file, start: { line, column: 1 }, end: { line, column: text.length + 1 }, text };
  // The second is the assistant's pick.
  const reply = (tag: string) =>
    [1, 2, 3].map((n) => `### Option ${n}: ${tag} ${n}${n === 2 ? ' (my pick)' : ''}\n\`\`\`typst\n${tag} ${n}: the eigenvalues of $A$ are the roots.\n\`\`\`\nVersion ${n}.`).join('\n\n');
  // Each reply is about the line as it is when it's asked.
  const optionsItem = (id: string, tag: string) => {
    const now = model.getLineContent(line);
    const t = { ...target, end: { line, column: now.length + 1 }, text: now };
    return { kind: 'assistant' as const, id, text: reply(tag), done: true, options: { target: t, original: t, applied: null } };
  };
  studio.store.set((s) => ({ agent: { ...s.agent, sessionId: 'selftest-options', running: false, mode: 'options', items: [{ kind: 'user', id: 'u1', text: 'Simpler', attachments: [] }, optionsItem('a1', 'First')] } }));
  await sleep(200);
  const use = async (n: number) => {
    [...document.querySelectorAll('.options-reply')].at(-1)?.querySelectorAll<HTMLButtonElement>('.option-card .option-actions button.primary, .option-card .option-actions button:first-child')[n]?.click();
    await sleep(400);
  };
  const check = () => [...document.querySelectorAll('.options-reply')].at(-1)?.querySelector('.task-check')?.textContent ?? null;
  // Its pick is marked on its card (expect [false, true, false]), and "(my pick)" isn't in the label.
  const cards = [...([...document.querySelectorAll('.options-reply')].at(-1)?.querySelectorAll<HTMLElement>('.option-card') ?? [])];
  out.pick = {
    badge: cards.map((c) => c.querySelector('.option-pick')?.textContent ?? null),
    picked: cards.map((c) => c.classList.contains('picked')),
    labels: cards.map((c) => c.querySelector('.option-label')?.textContent),
  };
  // Preview: each option set as it would print (an image as wide as its card at most); Text puts the Typst back.
  const view = localStorage.getItem('studio.optionsView');
  const tab = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('.options-view [role="tab"]')].find((b) => b.textContent === name);
  tab('Preview')?.click();
  await waitFor(() => document.querySelectorAll('.option-preview img').length === 3, 20000, 'the options set').catch(() => {});
  out.preview = {
    set: [...document.querySelectorAll<HTMLImageElement>('.option-preview img')].map((img) => img.getBoundingClientRect().width <= img.closest('.option-preview')!.getBoundingClientRect().width),
    selected: tab('Preview')?.getAttribute('aria-selected'),
  };
  tab('Text')?.click();
  await sleep(100);
  out.preview = { ...(out.preview as object), backToText: document.querySelectorAll('.option-card pre.option-text').length };
  if (view == null) localStorage.removeItem('studio.optionsView');
  else localStorage.setItem('studio.optionsView', view);
  out.beforePick = check();
  await use(1);
  out.picked = { check: check(), inEditor: model.getLineContent(line), dirty: !!studio.state.dirty[file] };
  [...document.querySelectorAll<HTMLButtonElement>('.task-check button')].find((b) => b.textContent === 'Not yet')?.click();
  await sleep(200);
  out.notYet = { check: check(), state: (studio.state.agent.items.find((i) => i.id === 'a1') as { taskCheck?: string }).taskCheck };
  await use(2);
  out.pickedAgain = { check: check(), inEditor: model.getLineContent(line) };

  // Another reply: picked, then Yes.
  studio.store.set((s) => ({ agent: { ...s.agent, items: [...s.agent.items, { kind: 'user', id: 'u2', text: 'Shorter', attachments: [] }, optionsItem('a2', 'Second')] } }));
  await sleep(200);
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  await use(0);
  out.second = { check: check() };
  out.snapshot = await snap('options-done');
  still.remove();
  document.querySelector<HTMLButtonElement>('.task-check .primary')?.click();
  await waitFor(() => studio.state.agent.sessionId === null, 10000, 'a new task').catch(() => {});
  await sleep(500);
  out.done = {
    newTask: studio.state.agent.sessionId === null && studio.state.agent.items.length === 0,
    saved: !studio.state.dirty[file] && (await ipc.fsRead(file)).text.includes('Second 1: the eigenvalues'),
    version: studio.state.history.versions[0]?.label,
  };
  await ipc.fsWrite(file, original, await ipc.fsHash(file));
  await studio.reloadFromDisk(file);
  studio.store.set((s) => ({ agent: { ...s.agent, mode: 'write' } }));
  return out;
}

/**
 * Options, a cut: an option with nothing in it shows the passage it takes out,
 * struck through, in Text and Preview alike; its button says Cut it, with no
 * More like this or Copy; cutting takes the passage out, and another option
 * goes in where it was. Made-up reply; saves nothing (the file is put back).
 */
async function optionsCutChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const original = (await ipc.fsRead(file)).text;
  await studio.openFile(file);
  const model = studio.editor!.getModel()!;
  const line = model.getLinesContent().findIndex((l) => /^The eigenvalues of/.test(l)) + 1;
  const text = model.getLineContent(line);
  const target = { path: file, start: { line, column: 1 }, end: { line, column: text.length + 1 }, text };
  const reply = 'One cut, one rewrite.\n\n### Option 1: Cut it\n```typst\n\n```\nThe next paragraph says it already.\n\n### Option 2: Shorter\n```typst\nShorter: the eigenvalues of $A$ are the roots.\n```\nHalf as long.';
  studio.store.set((s) => ({
    agent: { ...s.agent, sessionId: 'selftest-options', running: false, mode: 'options', items: [{ kind: 'user', id: 'u1', text: 'Cut this?', attachments: [] }, { kind: 'assistant', id: 'a1', text: reply, done: true, options: { target, original: target, applied: null } }] },
  }));
  await sleep(200);
  const cards = () => [...([...document.querySelectorAll('.options-reply')].at(-1)?.querySelectorAll<HTMLElement>('.option-card') ?? [])];
  const buttons = (card?: HTMLElement) => [...(card?.querySelectorAll<HTMLButtonElement>('.option-actions button') ?? [])];
  const look = () =>
    cards().map((c) => ({
      cut: c.querySelector('.option-cut-head')?.textContent ?? null,
      struck: c.querySelector('.option-cut del')?.textContent === text,
      shown: c.querySelectorAll('.option-text, .option-preview').length,
      buttons: buttons(c).map((b) => b.textContent),
    }));
  const view = localStorage.getItem('studio.optionsView');
  const tab = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('.options-view [role="tab"]')].find((b) => b.textContent === name);
  tab('Text')?.click();
  await sleep(100);
  out.text = look();
  tab('Preview')?.click();
  await sleep(300);
  out.preview = look();
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  out.snapshot = await snap('options-cut');
  still.remove();
  tab('Text')?.click();
  if (view == null) localStorage.removeItem('studio.optionsView');
  else localStorage.setItem('studio.optionsView', view);
  buttons(cards()[0])[0]?.click();
  await sleep(400);
  out.cut = { line: model.getLineContent(line), gone: !model.getValue().includes(text), buttons: cards().map((c) => buttons(c)[0]?.textContent) };
  buttons(cards()[1])[0]?.click();
  await sleep(400);
  out.instead = { line: model.getLineContent(line), buttons: cards().map((c) => buttons(c)[0]?.textContent) };
  await ipc.fsWrite(file, original, await ipc.fsHash(file));
  await studio.reloadFromDisk(file);
  studio.store.set((s) => ({ agent: { ...s.agent, mode: 'write', sessionId: null, items: [] } }));
  return out;
}

/**
 * Options, the passage followed: a picked option goes in where its passage is
 * now, wherever the cursor is, whatever else is selected, and whatever is
 * written before, after or right beside it; picking again and ⌘Z; the
 * author's own changes to it, or its deletion, ask first (Replace mine anyway,
 * which won't overwrite anything newer than it showed, New options for it as
 * it is, Put it where it was, Cancel); a follow-up with nothing selected is
 * about the same passage, and a second reply about it takes over from the
 * first; a queued message's reply gets its own passage. Replies are made up
 * (through the agent event handler), so no model is needed. Never saves;
 * undoes everything. Scratch book only.
 */
/**
 * The selection bar's Revise and Ask card with a long comment: the box starts
 * one line tall, grows a line at a time as the words wrap (⇧⏎ lines too), up
 * to its cap, and the card stays in the editor; ⏎ sends it all. Then the
 * assistant pane's New task at the top. No model: the send is caught.
 */
/**
 * The modes told apart by what comes back (no model): a Review turn's card
 * (Verdict, Suggested changes), Discuss's ways forward as cards that go to
 * Write or Options, a change from History waiting in the message box for a
 * question in Ask, and the selection bar's Review. Pictures in both themes.
 */
async function modeCardsChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  const s = studio as any;
  const SID = 'selftest-modecards';
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => /^A vector in/.test(l)) + 1;
  const words = model.getLineContent(line).slice(0, 24);
  const saved = { mode: studio.state.agent.mode, auto: studio.state.agent.auto, sessionId: studio.state.agent.sessionId, items: studio.state.agent.items, running: studio.state.agent.running, change: studio.state.agent.change };
  // The cards in their own modes first; Auto after.
  studio.store.set((st) => ({ agent: { ...st.agent, auto: false } }));
  const { send, setMode, sendForOptions } = studio as any;
  const sent: { text: string; mode: string }[] = [];
  studio.send = async (text: string) => {
    sent.push({ text, mode: studio.state.agent.mode });
    return true;
  };
  studio.setMode = async (mode) => {
    studio.store.set((st) => ({ agent: { ...st.agent, ...(mode === 'auto' ? { auto: true } : { mode, auto: false }) } }));
  };
  s.sendForOptions = async (text: string) => {
    sent.push({ text, mode: 'options' });
  };
  const zoom = studio.state.zoom;
  const reply = (id: string, body: string) => s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: id, ordinal: 0, text: body });
  const pictures = async (name: string) => {
    const scroller = document.querySelector<HTMLElement>('.agent-pane .transcript');
    const shots: unknown[] = [];
    for (let i = 0, at = 0; i < 6; i++) {
      if (scroller) scroller.scrollTop = at;
      await sleep(150);
      shots.push(await snap(`${name}-${i}`));
      if (!scroller || at + scroller.clientHeight >= scroller.scrollHeight) break;
      at += Math.round(scroller.clientHeight * 0.8);
    }
    return shots;
  };
  const REVIEW = [
    '```answer',
    'asked: Is the opening of chapter 1 clear, for a reader new to vectors?',
    '```',
    '```answer',
    'answer: Mostly clear, but it uses *magnitude* before it says what it means.',
    'sure: fairly sure | read the chapter’s first section',
    `where: ${file}:${line} | Magnitude, unexplained`,
    'next: Should the definition come first? | discuss',
    '```',
    '',
    'The rest reads well; the one snag is the word a new reader won’t have.',
    '',
    '```change',
    `at: ${file}:${line}`,
    `find: ${words}`,
    `replace: ${words} (its size)`,
    'why: Says what magnitude means',
    '```',
  ].join('\n');
  const DISCUSS = [
    'It mostly repeats the section before it: its one new point is the picture.',
    '',
    'What should a reader come away with here: the picture, or the proof?',
    '',
    '```directions',
    'direction: Cut it | Delete the section, and move its picture into the one before. | *',
    'direction: Give it a job | Keep it, but open with the question the next section answers.',
    '```',
  ].join('\n');
  try {
    await studio.setZoom(1.25, { persist: false, write: false });
    studio.store.set((st) => ({
      agent: {
        ...st.agent,
        sessionId: SID,
        running: false,
        mode: 'discuss',
        items: [
          { kind: 'user', id: 'u1', text: reviewPrompt('For clarity: where a reader could get lost'), attachments: [`${file}:${line}`], at: Date.now() - 60000, ended: Date.now() - 50000, mode: 'review' },
          { kind: 'user', id: 'u2', text: 'I’m not sure the section on arrows adds anything.', attachments: [], at: Date.now() - 9000, ended: Date.now() - 2000, mode: 'discuss' },
        ],
        attachments: [],
        queued: [],
      },
    }));
    studio.events.emit('show-agent-pane');
    // Each reply after its message.
    reply('m1', REVIEW);
    const items = studio.state.agent.items;
    const r1 = items.find((i) => i.kind === 'assistant')!;
    studio.store.set((st) => ({ agent: { ...st.agent, items: [items[0], r1, items[1]] } }));
    reply('m2', DISCUSS);
    await sleep(300);
    // The earlier turn folds to a line: open it.
    for (const b of document.querySelectorAll<HTMLButtonElement>('.turn-folded')) b.click();
    await sleep(200);
    const card = document.querySelector('.review-card');
    out.review = {
      card: !!card,
      label: card?.querySelector('.answer-main .answer-label')?.textContent ?? null,
      changesLabel: card?.querySelector('.answer-changes .answer-label')?.textContent ?? null,
      changes: card?.querySelectorAll('.answer-change').length ?? 0,
      next: [...document.querySelectorAll('.answer-next-q')].map((b) => b.textContent?.replace(/\s+/g, ' ').trim()),
    };
    const dirs = [...document.querySelectorAll('.directions .direction')];
    out.directions = {
      count: dirs.length,
      names: dirs.map((d) => d.querySelector('.direction-name')?.textContent),
      pick: dirs.map((d) => !!d.querySelector('.direction-pick')),
      buttons: dirs.map((d) => [...d.querySelectorAll('.direction-go')].map((b) => b.textContent?.trim())),
      blockHidden: !document.querySelector('.agent-pane .msg.assistant')?.textContent?.includes('direction:'),
    };
    // A change from History, waiting in the box.
    studio.store.set((st) => ({
      agent: {
        ...st.agent,
        change: {
          path: file,
          version: { id: 'v1', label: 'Agent: Tighten the opening', time: Math.round(Date.now() / 1000) - 3600, byAssistant: true },
          hunks: [{ from: line - 1, before: `${model.getLineContent(line - 1)}\nA vector in the plane has a size.`, after: `${model.getLineContent(line - 1)}\n${model.getLineContent(line)}` }],
          more: 0,
          turn: { asked: 'Tighten the opening' },
        },
      },
    }));
    await sleep(250);
    out.changeCard = { card: !!document.querySelector('.change-card'), where: document.querySelector('.change-card .context-where')?.textContent?.replace(/\s+/g, ' ').trim() ?? null, placeholder: document.querySelector<HTMLTextAreaElement>('.agent-pane textarea')?.placeholder ?? null };
    document.querySelector<HTMLButtonElement>('.change-card .context-text')?.click();
    await sleep(150);
    out.changeLines = [...document.querySelectorAll('.change-card .change-card-del, .change-card .change-card-add')].map((l) => l.textContent);
    await setAppTheme('light');
    await sleep(300);
    out.lightPictures = await pictures('modecards-light');
    await setAppTheme('dark');
    await sleep(400);
    out.darkPictures = await pictures('modecards-dark');
    await setAppTheme(null);
    // The ways forward: Write it goes in Write, Options in Options; the one taken says so.
    dirs[0].querySelector<HTMLButtonElement>('.direction-go.mode-write')?.click();
    await sleep(200);
    dirs[1].querySelector<HTMLButtonElement>('.direction-go.mode-options')?.click();
    await sleep(200);
    out.sent = sent.map((x) => ({ mode: x.mode, action: stockAction(x.text) }));
    studio.store.set((st) => ({ agent: { ...st.agent, items: [...st.agent.items, { kind: 'user', id: 'u3', text: sent[0]?.text ?? '', attachments: [], at: Date.now(), mode: 'write' }] } }));
    await sleep(200);
    for (const b of document.querySelectorAll<HTMLButtonElement>('.turn-folded')) b.click();
    await sleep(200);
    out.taken = [...document.querySelectorAll('.directions .direction-taken')].map((t) => t.textContent);
    studio.dropChange();
    await sleep(150);
    out.changeDropped = !document.querySelector('.change-card');
    // The selection bar's Review, and its card.
    editor.revealLineInCenter(line);
    editor.setSelection(new monaco.Range(line, 1, line, 30), 'mouse');
    await sleep(300);
    editor.render(true);
    studio.events.emit('selection-card', 'review');
    await sleep(400);
    editor.render(true);
    out.reviewTab = { open: !!document.querySelector('.selection-card.sel-review'), box: document.querySelector<HTMLTextAreaElement>('.selection-card .sel-input')?.placeholder ?? null, presets: [...document.querySelectorAll('.selection-card .sel-preset')].map((b) => b.textContent) };
    out.reviewTabPicture = await snap('modecards-selcard');
    document.querySelector<HTMLButtonElement>('.selection-card .sel-close')?.click();
    await sleep(150);
    // Auto: the mode a message would go in, beside the box as it's typed, and the message tagged with it.
    const still = document.createElement('style');
    still.textContent = '*{animation:none!important;transition:none!important}';
    document.head.appendChild(still);
    editor.setSelection(new monaco.Range(line, 1, line, 1));
    studio.store.set((st) => ({ agent: { ...st.agent, auto: true, mode: 'write', items: [], sessionId: null, change: null, autoFor: null } }));
    await sleep(300);
    out.autoState = { auto: studio.state.agent.auto, mode: studio.state.agent.mode, running: studio.state.agent.running };
    const trigger = () => document.querySelector<HTMLButtonElement>('.agent-pane .mode-trigger');
    const chip = () => ({
      label: trigger()?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
      shown: [...(trigger()?.querySelectorAll('span') ?? [])].filter((e) => e.childElementCount === 0 && getComputedStyle(e).display !== 'none').map((e) => e.textContent).join(''),
      mode: /\bmode-(?!trigger)(\w+)/.exec(trigger()?.className ?? '')?.[1] ?? null,
      colour: trigger() ? getComputedStyle(trigger()!).color : null,
      fit: document.querySelector<HTMLElement>('.agent-pane .composer-controls')?.dataset.fit ?? null,
      title: trigger()?.title ?? null,
    });
    out.autoEmpty = { ...chip(), placeholder: document.querySelector<HTMLTextAreaElement>('.agent-pane textarea')?.placeholder ?? null };
    const typedPicks: Record<string, unknown> = {};
    for (const t of ['make this paragraph shorter', 'what is this section trying to say?', 'proofread this', 'I’m not sure this section adds anything', 'three versions of this line', 'draw a diagram of the dot product']) {
      studio.events.emit('fill-composer', t);
      await sleep(120);
      typedPicks[t] = { ...chip(), optionCount: !!document.querySelector('.agent-pane .composer-controls .option-count') };
    }
    out.autoPicks = typedPicks;
    studio.events.emit('fill-composer', 'proofread this');
    await sleep(150);
    out.autoChipPicture = await snap('modecards-auto-chip');
    await studio.setZoom(0.8, { persist: false, write: false });
    await sleep(400);
    out.autoChipWide = chip();
    out.autoChipWidePicture = await snap('modecards-auto-chip-wide');
    await studio.setZoom(zoom, { persist: false, write: false });
    await sleep(300);
    trigger()?.click();
    await sleep(150);
    out.autoMenu = [...document.querySelectorAll('.mode-popover .mode-option')].map((o) => ({ name: o.querySelector('.mode-name')?.textContent, checked: o.getAttribute('aria-checked') }));
    out.autoMenuPin = !!document.querySelector('.mode-popover .mode-pin');
    out.autoMenuPicture = await snap('modecards-auto-menu');
    trigger()?.click();
    studio.events.emit('fill-composer', '');
    // Sent: in the mode picked, still in Auto, and tagged with it.
    sent.length = 0;
    await studio.sendTyped('proofread this');
    out.autoSent = { sent: sent.map((x) => x.mode), auto: studio.state.agent.auto, mode: studio.state.agent.mode };
    studio.store.set((st) => ({ agent: { ...st.agent, items: [{ kind: 'user', id: 'ua', text: 'proofread this', attachments: [], at: Date.now(), mode: 'review', picked: studio.autoPick('proofread this').why }] } }));
    await sleep(300);
    out.autoUsers = [...document.querySelectorAll('.agent-pane .msg.user')].map((e) => e.outerHTML.slice(0, 300));
    out.autoItems = studio.state.agent.items.map((it) => ({ kind: it.kind, id: it.id, ...(it.kind === 'user' ? { mode: it.mode, picked: it.picked } : {}) }));
    const tag = document.querySelector<HTMLElement>('.msg.user .mode-tag');
    out.autoTag = { text: tag?.textContent ?? null, title: tag?.title ?? null, mode: /\bmode-(?!tag)(\w+)/.exec(tag?.className ?? '')?.[1] ?? null };
    out.autoTagPicture = await snap('modecards-auto-tag');
    // A follow-up goes on in the mode before; a card's Continue in chat keeps its tab's mode.
    studio.events.emit('fill-composer', 'what about chapter 2?');
    await sleep(120);
    out.autoFollowUp = chip();
    studio.store.set((st) => ({ agent: { ...st.agent, autoFor: 'options' } }));
    studio.events.emit('fill-composer', 'punchier');
    await sleep(120);
    out.autoFor = chip();
    studio.store.set((st) => ({ agent: { ...st.agent, autoFor: null } }));
    studio.events.emit('fill-composer', '');
    // /ask leaves Auto; /auto comes back to it.
    await studio.runSlash('/ask');
    const afterAsk = studio.state.agent.auto;
    await studio.runSlash('/auto');
    out.autoSlash = { afterAsk, afterAuto: studio.state.agent.auto };
    still.remove();
  } finally {
    studio.send = send;
    studio.setMode = setMode;
    s.sendForOptions = sendForOptions;
    studio.store.set((st) => ({ agent: { ...st.agent, ...saved } }));
    await studio.setZoom(zoom, { persist: false, write: false });
  }
  return out;
}

async function selectionCardChecks() {
  const out: Record<string, unknown> = {};
  await studio.openFile('chapters/ch1-vectors.typ');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => /^A vector in/.test(l)) + 1;
  const { sendFromBar } = studio;
  const sent: { kind: string; instruction: string }[] = [];
  studio.sendFromBar = async (kind, instruction) => {
    sent.push({ kind, instruction });
    return false;
  };
  const zoom = studio.state.zoom;
  try {
    await studio.setZoom(1.25, { persist: false, write: false });
    editor.revealLineInCenter(line);
    editor.setSelection(new monaco.Range(line, 1, line, 30), 'mouse');
    await sleep(200);
    studio.events.emit('selection-card', 'revise');
    await sleep(400);
    editor.render(true);
    const box = () => document.querySelector<HTMLTextAreaElement>('.selection-card .sel-input');
    const type = async (text: string) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box()!, text);
      box()!.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(250);
      editor.render(true);
    };
    const measure = () => {
      const b = box()?.getBoundingClientRect();
      const card = document.querySelector('.selection-card')?.getBoundingClientRect();
      const ed = editor.getDomNode()!.getBoundingClientRect();
      return {
        box: b && Math.round(b.height),
        scrolls: !!box() && box()!.scrollHeight > box()!.clientHeight + 1,
        cardInEditor: !!card && card.top >= ed.top - 1 && card.bottom <= ed.bottom + 1 && card.left >= ed.left - 1 && card.right <= ed.right + 1,
        width: card && Math.round(card.width),
      };
    };
    out.textarea = box()?.tagName;
    out.focused = document.activeElement === box();
    out.empty = measure();
    await type('Shorter');
    out.oneLine = measure();
    const long = 'Make it read more like a conversation with the reader, keep the definition exact, and say in plain words why a vector has both a size and a direction before the notation comes in.';
    await type(long);
    out.long = { ...measure(), hint: document.querySelector('.selection-card .sel-hint')?.textContent };
    out.longSnapshot = await snap('selcard-long');
    await type(`${long}\nAnd keep the example with the arrow.`);
    out.withNewLine = measure();
    await type(Array.from({ length: 14 }, (_, i) => `Line ${i + 1}`).join('\n'));
    out.capped = measure();
    out.cappedSnapshot = await snap('selcard-capped');
    // ⇧⏎ is a new line (the box keeps it), ⏎ sends.
    await type(long);
    const shift = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
    box()!.dispatchEvent(shift);
    out.shiftEnterKept = { sent: sent.length, defaultPrevented: shift.defaultPrevented };
    box()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await sleep(200);
    out.sent = sent.splice(0);
    // The Ask tab's box is the same.
    editor.setSelection(new monaco.Range(line, 1, line, 30), 'mouse');
    studio.events.emit('selection-card', 'ask');
    await sleep(400);
    await type(long);
    out.ask = { tab: document.querySelector('.selection-card')?.className, ...measure() };
    document.querySelector<HTMLButtonElement>('.selection-card .sel-close')?.click();
    await sleep(100);

    // New task at the top of the assistant pane, beside the settings; the message box's stays.
    studio.events.emit('show-agent-pane');
    await sleep(200);
    const header = document.querySelector<HTMLElement>('.agent-pane .pane-header');
    const top = header?.querySelector<HTMLButtonElement>('.agent-new-task');
    const saved = { taskId: studio.state.agent.taskId, items: studio.state.agent.items };
    const { newTask } = studio;
    let pressed = 0;
    studio.newTask = () => void pressed++;
    try {
      top?.click();
    } finally {
      studio.newTask = newTask;
    }
    const r = top?.getBoundingClientRect();
    const gear = header?.querySelector('.agent-settings')?.getBoundingClientRect();
    out.newTaskTop = { shown: !!top, label: top?.getAttribute('aria-label'), title: top?.title, pressed, leftOfSettings: !!r && !!gear && r.right <= gear.left + 1, size: r && [Math.round(r.width), Math.round(r.height)] };
    out.headerSnapshot = await snap('agent-header-new-task');
    studio.store.set((st) => ({ agent: { ...st.agent, ...saved } }));
  } finally {
    studio.sendFromBar = sendFromBar;
    await studio.setZoom(zoom, { persist: false, write: false });
  }
  return out;
}

/**
 * The note under a revised passage, from a made-up reply (no model): it stays
 * through clicks while the assistant works, and through clicks on itself (Show
 * change) once it's done; then a click anywhere else takes it away, in the
 * editor or the preview (a native view: its own event), as a key does.
 */
async function selectionNoteChecks() {
  const out: Record<string, unknown> = {};
  await studio.openFile('chapters/ch1-vectors.typ');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => /^A vector in/.test(l)) + 1;
  const original = model.getLineContent(line);
  const saved = { items: studio.state.agent.items, running: studio.state.agent.running, sessionId: studio.state.agent.sessionId };
  const { sendFromBar } = studio;
  const id = 'selftest-selnote';
  studio.sendFromBar = async (kind, instruction) => {
    const text = barMessage(kind, instruction, studio.state.settings.optionCount);
    studio.store.set((s) => ({ agent: { ...s.agent, running: true, sessionId: id, items: [{ kind: 'user', id, text, attachments: [], at: Date.now() }] } }));
    return true;
  };
  const note = () => document.querySelector<HTMLElement>('.selection-note');
  const said = () => note()?.textContent ?? null;
  const press = (el: Element | null | undefined) => el?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true }));
  /** Revise from the card, then the "assistant" changes the passage and the turn ends. */
  const revised = async () => {
    editor.setSelection(new monaco.Range(line, 1, line, 30), 'mouse');
    studio.events.emit('selection-card', 'revise');
    await sleep(300);
    document.querySelector<HTMLButtonElement>('.selection-card .sel-preset')?.click();
    await sleep(200);
    const working = said();
    press(document.querySelector('.explorer') ?? document.body);
    await sleep(100);
    const afterClick = said();
    editor.executeEdits('selftest', [{ range: new monaco.Range(line, 1, line, 30), text: 'A vector, put simply, is' }]);
    studio.store.set((s) => ({ agent: { ...s.agent, running: false, items: s.agent.items.map((it) => (it.id === id && it.kind === 'user' ? { ...it, ended: Date.now() } : it)) } }));
    // Redrawn from the store, on React's schedule.
    await waitFor(() => /^Revised/.test(said() ?? ''), 3000, 'Revised').catch(() => {});
    return { working, keptWhileWorking: afterClick, done: said() };
  };
  try {
    out.first = await revised();
    // On the note itself: it stays (and Show change opens it).
    const show = note()?.querySelector<HTMLButtonElement>('.sel-revise');
    press(show);
    show?.click();
    await sleep(150);
    out.onItself = { shown: !!note(), open: !!note()?.classList.contains('open') };
    // In the editor, away from it.
    press(editor.getDomNode()?.querySelector('.view-lines'));
    await sleep(100);
    out.clickInEditor = { gone: !note() };
    editor.executeEdits('selftest', [{ range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)), text: original }]);
    out.second = await revised();
    studio.events.emit('preview-click');
    await sleep(100);
    out.clickInPreview = { gone: !note() };
  } finally {
    studio.sendFromBar = sendFromBar;
    editor.executeEdits('selftest', [{ range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)), text: original }]);
    studio.store.set((s) => ({ agent: { ...s.agent, ...saved } }));
  }
  return out;
}

/**
 * Ask mode's answer card, from made-up replies (no model): the card while the
 * answer comes (before and after "You asked"), then done: the answer, how
 * sure, the stats, a chart, Where in the book and Why folded to a line, then
 * opened: the places quoted from the book and pinned on the file, and the
 * reasoning; a change made in the editor and undone, one whose words aren't
 * there (Write makes it), Not quite?, Answer that instead and Ask next (the
 * messages they send), and a reply without blocks drawn as before. In both
 * themes. Edits the buffer only, and puts it back.
 */
async function askCardChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  const s = studio as any;
  const SID = 'selftest-askcard';
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const line = model.getLinesContent().findIndex((l) => l.includes('Two vectors are orthogonal')) + 1;
  const saved = { mode: studio.state.agent.mode, auto: studio.state.agent.auto, sessionId: studio.state.agent.sessionId, items: studio.state.agent.items, running: studio.state.agent.running };
  studio.store.set((st) => ({ agent: { ...st.agent, auto: false } }));
  const { send, setMode } = studio;
  const sent: { text: string; mode: string }[] = [];
  studio.send = async (text: string) => {
    sent.push({ text, mode: studio.state.agent.mode });
    return true;
  };
  studio.setMode = async (mode) => {
    studio.store.set((st) => ({ agent: { ...st.agent, ...(mode === 'auto' ? { auto: true } : { mode, auto: false }) } }));
  };
  const card = () => [...document.querySelectorAll('.answer-card')].pop() ?? null;
  // Pictures at a readable size, of the whole chat: a screenful at a time, from the top.
  const zoom = studio.state.zoom;
  const pictures = async (name: string) => {
    const scroller = document.querySelector<HTMLElement>('.agent-pane .transcript');
    const shots: unknown[] = [];
    for (let i = 0, at = 0; i < 6; i++) {
      if (scroller) scroller.scrollTop = at;
      await sleep(150);
      shots.push(await snap(`${name}-${i}`));
      if (!scroller || at + scroller.clientHeight >= scroller.scrollHeight) break;
      at += Math.round(scroller.clientHeight * 0.8);
    }
    return shots;
  };
  const text = (sel: string) => card()?.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const reply = (id: string, body: string) => s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: id, ordinal: 0, text: body });
  const EARLY = '```answer\nasked: Do I define *orthogonal* before I use it in chapter 1?\nother: Do I define it anywhere in the book?\n```';
  const FINAL = [
    '```answer',
    `answer: Yes. Line ${line} defines it as it first uses it, after inner products.`,
    'sure: certain | read the whole chapter',
    `where: ${file}:${line} | Definition | Says what it means`,
    `where: ch1-vectors.typ:27-31 | Inner products`,
    `where: chapters/nowhere.typ:3 | Not in the book`,
    'stat: 1 | use',
    'stat: 41 | lines read',
    'next: Do I use it in chapter 2?',
    'next: Should it get its own heading? | discuss',
    '```',
    '',
    `It comes in the same sentence that defines it (${file}:${line}).`,
    '',
    '```chart',
    'title: Uses by chapter',
    'bar: Ch 1 | 1 | *',
    'bar: Ch 2 | 0',
    '```',
    '',
    '```change',
    `at: ${file}:${line}`,
    'find: Two vectors are orthogonal',
    'replace: Two vectors are _orthogonal_ (perpendicular)',
    'why: Gloss it',
    '```',
    '```change',
    `at: ${file}:${line}`,
    'find: words that are not in the file',
    'replace: other words',
    'why: Misquoted',
    '```',
  ].join('\n');
  try {
    studio.store.set((st) => ({ agent: { ...st.agent, sessionId: SID, running: true, mode: 'ask', items: [{ kind: 'user', id: 'u1', text: 'is orthogonal defined before i use it', attachments: [], at: Date.now() - 9000, mode: 'ask' }], attachments: [], queued: [] } }));
    studio.events.emit('show-agent-pane');
    await studio.setZoom(1.25, { persist: false, write: false });
    await sleep(250);
    out.beforeAsked = { card: !!card(), asked: text('.answer-asked-q'), waiting: !!card()?.querySelector('.answer-asked-q.shimmer'), skeleton: !!card()?.querySelector('.answer-skeleton') };
    reply('m1', EARLY);
    studio.store.set((st) => ({ agent: { ...st.agent, items: [...st.agent.items, { kind: 'tool', id: 't1', name: 'read', summary: file, status: 'running', detail: '', input: { filePath: file }, read: { path: file, from: 1, to: 41 }, started: Date.now() }] } }));
    await sleep(250);
    out.working = {
      label: text('.answer-asked-head .answer-label'),
      asked: text('.answer-asked-q'),
      other: text('.answer-other-q'),
      stepsOpen: card()?.querySelector('.answer-steps-toggle')?.getAttribute('aria-expanded'),
      liveStep: !!card()?.querySelector('.trace-step.live'),
      skeleton: !!card()?.querySelector('.answer-skeleton'),
      noRephraseWhileRunning: !card()?.querySelector('.answer-rephrase'),
      snapshot: await pictures('askcard-working'),
    };
    studio.store.set((st) => ({ agent: { ...st.agent, items: st.agent.items.map((it) => (it.kind === 'tool' ? { ...it, status: 'done', ended: Date.now() } : it)) } }));
    reply('m2', FINAL);
    studio.store.set((st) => ({ agent: { ...st.agent, running: false, items: st.agent.items.map((it) => (it.kind === 'user' ? { ...it, ended: Date.now() } : it)) } }));
    await setAppTheme('light');
    await sleep(600);
    const c = card();
    // Where in the book and Why come folded, each to a line; the chart stays with the answer. Then open, for the rest.
    const fold = (name: string) => ({ open: c?.querySelector(`.answer-${name} .answer-fold-toggle`)?.getAttribute('aria-expanded') ?? null, line: text(`.answer-${name} .answer-fold-toggle`) });
    out.folded = { where: fold('where'), why: fold('why'), placesHidden: !c?.querySelector('.place-row, .place-map'), chartWithAnswer: !!c?.querySelector('.answer-main .chart'), snapshot: await pictures('askcard-folded') };
    c?.querySelectorAll<HTMLButtonElement>('.answer-fold-toggle').forEach((b) => b.click());
    await sleep(500);
    out.unfolded = { where: fold('where'), why: fold('why') };
    out.done = {
      cards: document.querySelectorAll('.answer-card').length,
      stepsOpen: c?.querySelector('.answer-steps-toggle')?.getAttribute('aria-expanded'),
      steps: text('.answer-steps-toggle'),
      headline: text('.answer-headline'),
      sure: text('.answer-sure'),
      stats: [...(c?.querySelectorAll('.answer-stat') ?? [])].map((e) => e.textContent),
      chart: { bars: c?.querySelectorAll('.chart-row').length, on: c?.querySelector('.chart-row.on .chart-row-label')?.textContent },
      maps: c?.querySelectorAll('.place-map').length,
      pins: [...(c?.querySelectorAll('.place-pin') ?? [])].map((e) => e.textContent),
      bands: c?.querySelectorAll('.place-band').length,
      places: [...(c?.querySelectorAll('.place-row') ?? [])].map((r) => ({ label: r.querySelector('.place-label')?.textContent, where: r.querySelector('.place-where')?.textContent, quote: r.querySelector('.place-quote')?.textContent, marked: [...r.querySelectorAll('mark')].map((m) => m.textContent) })),
      why: text('.answer-why'),
      changes: [...(c?.querySelectorAll('.answer-change') ?? [])].map((e) => ({ why: e.querySelector('.answer-change-why')?.textContent, cut: [...e.querySelectorAll('del')].map((d) => d.textContent), put: [...e.querySelectorAll('ins')].map((d) => d.textContent) })),
      next: [...document.querySelectorAll('.answer-next-q')].map((b) => b.textContent),
      footer: !!document.querySelector('.turn-foot'),
      blocksHidden: !document.querySelector('.agent-pane')?.textContent?.includes('```'),
      snapshot: await pictures('askcard-done'),
    };
    await setAppTheme(null);
    // A place: the editor at its line.
    c?.querySelectorAll<HTMLButtonElement>('.place-row')[0]?.click();
    await sleep(400);
    out.showPlace = { active: studio.state.active, line: editor.getPosition()?.lineNumber, want: line, shown: card()?.querySelector('.place-row.on .place-show')?.textContent };
    // Make this change: in the editor, its new words selected as Show selects them; Undo puts it back.
    const NEW = 'Two vectors are _orthogonal_ (perpendicular)';
    const fromChat = (b: HTMLButtonElement | null | undefined) => {
      b?.focus();
      const blurred = !editor.hasTextFocus();
      b?.click();
      return blurred;
    };
    const shown = () => ({ focused: editor.hasTextFocus(), active: !!editor.getDomNode()?.contains(document.activeElement), selected: model.getValueInRange(editor.getSelection()!) });
    const blurred = fromChat(card()?.querySelectorAll<HTMLButtonElement>('.answer-make')[0]);
    await sleep(500);
    out.made = { line: model.getLineContent(line), state: (studio.state.agent.items.find((i) => i.id === 'm2:0') as any)?.made, card: card()?.querySelector('.answer-change .answer-change-done')?.textContent };
    out.madeShown = { blurred, ...shown(), ok: shown().focused && shown().selected === NEW };
    // Show, from the chat: the same.
    editor.setPosition({ lineNumber: 1, column: 1 });
    const blurredShow = fromChat([...(card()?.querySelectorAll<HTMLButtonElement>('.answer-change button') ?? [])].find((b) => b.textContent === 'Show'));
    await sleep(300);
    out.showShown = { blurred: blurredShow, ...shown(), ok: shown().focused && shown().selected === NEW };
    [...(card()?.querySelectorAll<HTMLButtonElement>('.answer-change button') ?? [])].find((b) => b.textContent === 'Undo')?.click();
    await sleep(500);
    out.undone = { line: model.getLineContent(line), back: model.getValue() === original, state: (studio.state.agent.items.find((i) => i.id === 'm2:0') as any)?.made };
    // Words that aren't in the file: Write mode makes it.
    card()?.querySelectorAll<HTMLButtonElement>('.answer-make')[1]?.click();
    await sleep(400);
    out.misquoted = { sent: sent.splice(0), mode: studio.state.agent.mode, card: [...(card()?.querySelectorAll('.answer-change-done') ?? [])].map((e) => e.textContent) };
    studio.store.set((st) => ({ agent: { ...st.agent, mode: 'ask' } }));
    // Not quite? and Answer that instead.
    card()?.querySelector<HTMLButtonElement>('.answer-rephrase')?.click();
    await sleep(200);
    const area = card()?.querySelector<HTMLTextAreaElement>('.answer-rephrase-form textarea');
    out.rephraseBox = area?.value ?? null;
    card()?.querySelector<HTMLFormElement>('.answer-rephrase-form')?.requestSubmit();
    await sleep(200);
    card()?.querySelector<HTMLButtonElement>('.answer-other button')?.click();
    await sleep(200);
    document.querySelectorAll<HTMLButtonElement>('.answer-next-q')[1]?.click();
    await sleep(200);
    out.sent = sent.splice(0);
    studio.store.set((st) => ({ agent: { ...st.agent, mode: 'ask' } }));
    // Make all changes, with both still to make: the one found is made in the editor, the misquoted one goes to Write.
    studio.store.set((st) => ({ agent: { ...st.agent, items: st.agent.items.map((it) => (it.id === 'm2:0' ? { ...it, made: {} } : it)) } }));
    await sleep(300);
    const makeAll = () => card()?.querySelector<HTMLButtonElement>('.answer-make-all') ?? null;
    out.makeAllShown = { label: makeAll()?.textContent ?? null, buttons: card()?.querySelectorAll('.answer-make').length };
    card()?.querySelector('.answer-changes')?.scrollIntoView({ block: 'center' });
    await sleep(150);
    out.makeAllSnapshot = await snap('askcard-make-all');
    const blurredAll = fromChat(makeAll());
    await sleep(600);
    out.madeAll = {
      line: model.getLineContent(line),
      state: (studio.state.agent.items.find((i) => i.id === 'm2:0') as any)?.made,
      sent: sent.splice(0),
      mode: studio.state.agent.mode,
      toast: studio.state.toast?.text,
      buttonGone: !makeAll(),
      shown: { blurred: blurredAll, ...shown(), ok: shown().focused && shown().selected === NEW },
    };
    editor.trigger('selftest', 'undo', null);
    await sleep(200);
    out.madeAllUndone = model.getValue() === original;
    studio.store.set((st) => ({ agent: { ...st.agent, mode: 'ask' } }));
    // Dark.
    try {
      await setAppTheme('dark');
      await sleep(500);
      out.darkSnapshot = await pictures('askcard-dark');
    } finally {
      await setAppTheme(null);
    }
    // A reply without the blocks: drawn as before.
    studio.store.set((st) => ({ agent: { ...st.agent, items: [...st.agent.items, { kind: 'user', id: 'u2', text: 'And chapter 2?', attachments: [], at: Date.now(), ended: Date.now(), mode: 'ask' }] } }));
    reply('m3', 'Chapter 2 never uses it.');
    await sleep(300);
    out.plainReply = { cards: document.querySelectorAll('.answer-card').length, lastIsPlain: [...document.querySelectorAll('.turn')].pop()?.classList.contains('ask-turn') === false };
    // A change that only takes words out (a heading): made with its line and the blank line it would leave doubled, Show puts the cursor there, Undo puts them back.
    const heading = model.getLinesContent().indexOf('== Exercises') + 1;
    studio.store.set((st) => ({ agent: { ...st.agent, items: [...st.agent.items, { kind: 'user', id: 'u3', text: 'do i need the exercises heading', attachments: [], at: Date.now(), ended: Date.now(), mode: 'ask' }] } }));
    reply('m4', ['```answer', 'answer: No: the numbered list says what it is.', '```', '', '```change', `at: ${file}:${heading}`, 'find: == Exercises', 'replace:', 'why: Cut the heading', '```'].join('\n'));
    await sleep(300);
    const cutButtons = () => [...(card()?.querySelectorAll<HTMLButtonElement>('.answer-change button') ?? [])];
    out.cutCard = cutButtons().map((b) => `${b.textContent}${b.disabled ? ' (disabled)' : ''}`);
    cutButtons()
      .find((b) => b.classList.contains('answer-make'))
      ?.click();
    await sleep(500);
    out.cutMade = {
      heading,
      lines: model.getLinesContent().slice(heading - 3, heading + 1),
      twoFewer: model.getLineCount() === original.split('\n').length - 2,
      cursor: editor.getPosition()?.toString(),
      toast: studio.state.toast?.text,
      card: cutButtons().map((b) => b.textContent),
    };
    editor.setPosition({ lineNumber: 1, column: 1 });
    cutButtons()
      .find((b) => b.textContent === 'Show')
      ?.click();
    await sleep(300);
    out.cutShown = editor.getPosition()?.toString();
    cutButtons()
      .find((b) => b.textContent === 'Undo')
      ?.click();
    await sleep(500);
    out.cutUndone = { back: model.getValue() === original, selected: model.getValueInRange(editor.getSelection()!), toast: studio.state.toast?.text, item: studio.state.agent.items.find((i) => i.id === 'm4:0') };
  } finally {
    studio.send = send;
    studio.setMode = setMode;
    await studio.setZoom(zoom, { persist: false, write: false });
    if (model.getValue() !== original) model.setValue(original);
    studio.store.set((st) => ({ agent: { ...st.agent, ...saved } }));
  }
  return out;
}

/**
 * Try again (TryAgain.tsx): an Ask turn whose run broke off, as Antigravity's
 * does when its server has no capacity (the reads fail, it says only the
 * error, and ends the turn as finished), shows as failed: no answer, the
 * failure in sight under the card, Try again in words. It sends the message
 * again with the passage it went with (not the box's), in its mode; its menu
 * on another effort or model. A turn that finished keeps the quiet icon.
 */
async function tryAgainChecks() {
  const out: Record<string, unknown> = {};
  const s = studio as any;
  const SID = 'selftest-tryagain';
  const file = 'chapters/ch1-vectors.typ';
  await studio.openFile(file);
  const a = studio.state.agent;
  const saved = { mode: a.mode, auto: a.auto, sessionId: a.sessionId, items: a.items, running: a.running, stopped: a.stopped, status: a.status, models: a.models, model: a.model, efforts: a.efforts, effort: a.effort, attachments: a.attachments, files: a.files, change: a.change };
  const { send, setMode, selectEffort, selectModel, loadModels } = studio;
  const sent: Record<string, unknown>[] = [];
  studio.send = async (text, opts) => {
    const now = studio.state.agent;
    sent.push({ text, files: opts?.files, again: opts?.again?.attachments.map((x) => x.label), mode: now.mode, model: now.model?.id, effort: now.effort });
    return true;
  };
  studio.setMode = async (mode) => {
    studio.store.set((st) => ({ agent: { ...st.agent, ...(mode === 'auto' ? { auto: true } : { mode, auto: false }) } }));
  };
  studio.selectEffort = async (value) => {
    studio.store.set((st) => ({ agent: { ...st.agent, effort: value } }));
    return true;
  };
  studio.selectModel = async (m) => {
    studio.store.set((st) => ({ agent: { ...st.agent, model: { providerID: m.providerID, id: m.id } } }));
  };
  studio.loadModels = async () => {};
  const zoom = studio.state.zoom;
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  const words = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const pane = () => document.querySelector('.agent-pane');
  const foot = () => [...document.querySelectorAll('.turn-foot')].pop() ?? null;
  const menu = () => document.querySelector('.try-again-menu');
  const fake = (label: string) => ({ id: `a-${label}`, label, selection: { relativePath: file, start: { line: 3, column: 1 }, end: { line: 5, column: 1 }, selectedText: label } as any });
  const passage = fake(`${file}:3–5`);
  try {
    document.head.append(still);
    studio.store.set((st) => ({
      agent: {
        ...st.agent,
        sessionId: SID,
        status: 'ready',
        running: true,
        mode: 'ask',
        auto: false,
        models: [
          { providerID: 'antigravity', id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', providerName: 'Antigravity', supportsTools: true },
          { providerID: 'antigravity', id: 'gemini-4-neon', name: 'Gemini 4 Neon', providerName: 'Antigravity', supportsTools: true },
        ],
        model: { providerID: 'antigravity', id: 'gemini-4-hydrogen' },
        efforts: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
        effort: 'high',
        // In the box now: another passage, which Try again leaves there.
        attachments: [fake(`${file}:40–41`)],
        items: [{ kind: 'user', id: 'u1', text: 'wtf is PC1 and PC2 ? i dont recall that appearing here ever ?', attachments: [passage.label], at: Date.now() - 14000, mode: 'ask' }],
        queued: [],
      },
    }));
    s.sentWith.set('u1', { attachments: [passage], change: null });
    studio.events.emit('show-agent-pane');
    await studio.setZoom(1.25, { persist: false, write: false });
    await setAppTheme('light');
    // As it came: the question given back, two searches, the reads failing with the 503, the error as its words, finished.
    s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: 'm1', ordinal: 0, text: '```answer\nasked: What are "PC1" and "PC2" in chapter 18, and are they ever introduced before line 1108?\n```' });
    const broke = 'Agent execution terminated due to error. ("agent executor error: Error 503, Message: No capacity available for model gemini-4-hydrogen-high on the server, Status: UNAVAILABLE")';
    studio.store.set((st) => ({
      agent: {
        ...st.agent,
        items: [
          ...st.agent.items,
          { kind: 'tool', id: 't1', name: 'grep', summary: 'PC[0-9]', status: 'done', detail: '', input: { pattern: 'PC[0-9]' }, started: Date.now() - 9000, ended: Date.now() - 8900 },
          { kind: 'tool', id: 't2', name: 'read', summary: file, status: 'failed', detail: broke, input: { filePath: file }, started: Date.now() - 8000, ended: Date.now() - 100 },
        ],
      },
    }));
    s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: 'm2', ordinal: 0, text: 'No capacity available for model gemini-4-hydrogen-high on the server' });
    s.onAgentEvent({ type: 'turn-finished', sessionId: SID, outcome: 'failed', error: 'No capacity available for model gemini-4-hydrogen-high on the server (error 503)' });
    studio.store.set((st) => ({ agent: { ...st.agent, items: st.agent.items.map((it) => (it.kind === 'user' ? { ...it, ended: Date.now() } : it)) } }));
    await sleep(400);
    const turn = [...document.querySelectorAll('.turn')].pop();
    out.failed = {
      replyGone: !studio.state.agent.items.some((it) => it.id === 'm2:0'),
      noAnswer: !turn?.querySelector('.answer-main'),
      failureInSight: words(turn?.querySelector(':scope > .trace.after .notice.error')),
      notInSteps: !turn?.querySelector('.answer-steps .notice'),
      outcome: words(foot()?.querySelector('.turn-outcome')),
      footFailed: foot()?.classList.contains('failed'),
      button: words(foot()?.querySelector('.try-again.failed .try-again-go')),
      snapshot: await snap('tryagain-failed'),
    };
    // Try again: the same words, the passage it went with, in Ask; the box keeps its own passage.
    foot()?.querySelector<HTMLButtonElement>('.try-again-go')?.click();
    await sleep(200);
    out.again = { sent: sent.splice(0), boxKept: studio.state.agent.attachments.map((x) => x.label) };
    // Its menu: the efforts, the models; Medium, then Neon.
    foot()?.querySelector<HTMLButtonElement>('.try-again-more')?.click();
    await sleep(300);
    out.menu = {
      open: !!menu(),
      expanded: foot()?.querySelector('.try-again-more')?.getAttribute('aria-expanded'),
      title: words(menu()?.querySelector('.setup-title')),
      efforts: [...(menu()?.querySelectorAll('.setup-effort') ?? [])].map((b) => `${words(b)}${b.classList.contains('current') ? ' (now)' : ''}`),
      models: [...(menu()?.querySelectorAll('.model-option') ?? [])].map((m) => words(m)),
      snapshot: await snap('tryagain-menu'),
    };
    await setAppTheme('dark');
    await sleep(400);
    out.menuDark = await snap('tryagain-menu-dark');
    await setAppTheme('light');
    [...(menu()?.querySelectorAll<HTMLButtonElement>('.setup-effort') ?? [])].find((b) => words(b) === 'Medium')?.click();
    await sleep(200);
    out.withMedium = { sent: sent.splice(0), closed: !menu() };
    foot()?.querySelector<HTMLButtonElement>('.try-again-more')?.click();
    await sleep(300);
    [...(menu()?.querySelectorAll<HTMLElement>('.model-option') ?? [])].find((m) => words(m)?.includes('Neon'))?.click();
    await sleep(200);
    out.withNeon = { sent: sent.splice(0), closed: !menu() };
    // Escape closes it, as clicking away does.
    foot()?.querySelector<HTMLButtonElement>('.try-again-more')?.click();
    await sleep(200);
    menu()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(200);
    out.escapeCloses = !menu();
    // While a reply runs, nothing to try again (the store tells the page by the frame, or 250 ms on in a covered window).
    studio.store.set((st) => ({ agent: { ...st.agent, running: true } }));
    await sleep(350);
    out.whileRunning = { running: studio.state.agent.running, tryAgain: !!document.querySelector('.try-again'), enabled: [...document.querySelectorAll<HTMLButtonElement>('.try-again-go')].some((b) => !b.disabled) };
    studio.store.set((st) => ({ agent: { ...st.agent, running: false } }));
    // A turn that finished: the quiet icon, with its menu.
    studio.store.set((st) => ({ agent: { ...st.agent, stopped: false, items: [...st.agent.items, { kind: 'user', id: 'u2', text: 'And in chapter 19?', attachments: [], at: Date.now() - 6000, ended: Date.now(), mode: 'ask' }] } }));
    s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: 'm3', ordinal: 0, text: '```answer\nasked: Does chapter 19 use PC1 and PC2?\nanswer: No: chapter 19 writes them as $v_1$ and $v_2$.\nsure: certain | searched the chapter\n```' });
    await sleep(400);
    out.done = {
      outcome: words(foot()?.querySelector('.turn-outcome')),
      quiet: !foot()?.querySelector('.try-again.failed') && words(foot()?.querySelector('.try-again-go')) === '',
      more: !!foot()?.querySelector('.try-again-more'),
      onlyLast: document.querySelectorAll('.try-again').length,
      snapshot: await snap('tryagain-done'),
    };
    out.pane = !!pane();
  } finally {
    studio.send = send;
    studio.setMode = setMode;
    studio.selectEffort = selectEffort;
    studio.selectModel = selectModel;
    studio.loadModels = loadModels;
    s.sentWith.delete('u1');
    still.remove();
    await setAppTheme(null);
    await studio.setZoom(zoom, { persist: false, write: false });
    studio.store.set((st) => ({ agent: { ...st.agent, ...saved } }));
  }
  return out;
}

async function optionsPassageChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const s = studio as any;
  const SID = 'selftest-passage';
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const diskBefore = await ipc.fsHash(file);
  const saved = { mode: studio.state.agent.mode, sessionId: studio.state.agent.sessionId, items: studio.state.agent.items };
  const sentence = 'The eigenvalues of $A$ are the roots of its characteristic polynomial';
  const line = model.getLinesContent().indexOf(sentence) + 1;
  const OPTIONS = ['Eigenvalues are roots.', 'The roots of the characteristic polynomial of $A$ are its eigenvalues.', "Each root of $A$'s characteristic polynomial is an eigenvalue."];
  const reply = (tag: string) => OPTIONS.map((t, i) => `### Option ${i + 1}: ${tag} ${i + 1}\n\`\`\`typst\n${t}\n\`\`\`\nVersion ${i + 1}.`).join('\n\n');
  const edit = (r: monaco.IRange, text: string) => editor.executeEdits('selftest', [{ range: r, text }]);
  const offsetRange = (start: number, end: number) => monaco.Range.fromPositions(model.getPositionAt(start), model.getPositionAt(end));
  const find = (t: string) => offsetRange(model.getValue().indexOf(t), model.getValue().indexOf(t) + t.length);
  const replies = () => [...document.querySelectorAll('.options-reply')];
  // As a click does: the button takes the focus from the editor first.
  const use = async (r: number, n: number) => {
    const b = replies()[r]?.querySelectorAll('.option-card')[n]?.querySelector<HTMLButtonElement>('.option-actions button');
    b?.focus();
    b?.click();
    await sleep(300);
  };
  // The option put in: selected, with the editor focused (as Show selects a change).
  const shown = (text: string) => ({ focused: editor.hasTextFocus(), selected: model.getValueInRange(editor.getSelection()!) === text });
  const conflict = (r: number) => {
    const c = replies()[r]?.querySelector('.option-conflict');
    return c
      ? {
          says: c.querySelector('.option-conflict-head')?.textContent,
          buttons: [...c.querySelectorAll('button')].map((b) => b.textContent),
          cut: [...c.querySelectorAll('.diff-text del')].map((e) => e.textContent),
          put: [...c.querySelectorAll('.diff-text ins')].map((e) => e.textContent),
        }
      : null;
  };
  const press = async (r: number, label: string) => {
    const b = [...(replies()[r]?.querySelectorAll<HTMLButtonElement>('.option-conflict button') ?? [])].find((b) => b.textContent === label);
    b?.focus();
    b?.click();
    await sleep(300);
  };
  const states = () => studio.state.agent.items.filter((i) => i.kind === 'assistant' && i.options).map((i: any) => ({ applied: i.options.applied, passage: i.options.passage, conflict: i.options.conflict?.kind ?? null }));
  // As send does: what the message is about (the selection, or else the passage last asked about), followed from then on, and the reply.
  let n = 0;
  const ask = async (select: monaco.IRange | null) => {
    n++;
    studio.store.set((st) => ({ agent: { ...st.agent, attachments: [] } }));
    if (select) {
      editor.setSelection(select, 'mouse');
      await studio.attachSelection({ focus: false });
    } else await s.attachForOptions();
    const a = studio.state.agent.attachments[0];
    s.optionsTurn = s.turnAsItIs(s.optionsTurnFor(a));
    studio.store.set((st) => ({ agent: { ...st.agent, attachments: [], items: [...st.agent.items, { kind: 'user', id: `u${n}`, text: 'Shorter', attachments: a ? [a.label] : [], at: Date.now() }] } }));
    s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: `m${n}`, ordinal: 0, text: reply(`Reply ${n}`) });
    await sleep(250);
    return { label: a?.label, passage: a?.passage ?? null, sent: a?.selection.selectedText };
  };
  try {
    studio.store.set((st) => ({ agent: { ...st.agent, sessionId: SID, running: false, mode: 'options', items: [], attachments: [], queued: [] } }));
    studio.events.emit('show-agent-pane');
    await sleep(200);
    out.asked = { ...(await ask(new monaco.Range(line, 1, line, sentence.length + 1))), replies: replies().length };

    // Elsewhere: the cursor, another selection, lines added above, words typed right before and right after it.
    edit(new monaco.Range(1, 1, 1, 1), '// added above\n');
    edit(new monaco.Range(line + 1, sentence.length + 1, line + 1, sentence.length + 1), ' (typed after)');
    edit(new monaco.Range(line + 1, 1, line + 1, 1), 'Indeed, ');
    editor.setSelection(new monaco.Range(3, 1, 3, 5), 'mouse');
    const around = (t: string) => `Indeed, ${t} (typed after)`;
    const lineNow = () => model.getLineContent(line + 1);
    await use(0, 1);
    out.movedAndTypedAround = { line: lineNow(), ok: lineNow() === around(OPTIONS[1]), addedAbove: model.getLineContent(1), states: states(), button: replies()[0]?.querySelectorAll('.option-card')[1]?.querySelector('button')?.textContent, shown: shown(OPTIONS[1]) };
    await use(0, 2);
    out.instead = { ok: lineNow() === around(OPTIONS[2]), shown: shown(OPTIONS[2]) };
    // ⌘Z twice: the original back (the range then covers only part of it), then a shorter one over all of it.
    editor.trigger('selftest', 'undo', null);
    await sleep(100);
    const once = lineNow();
    editor.trigger('selftest', 'undo', null);
    await sleep(100);
    out.undone = { ok: lineNow() === around(sentence), once, twice: lineNow() };
    await use(0, 0);
    out.afterUndo = { line: lineNow(), ok: lineNow() === around(OPTIONS[0]) };

    // The author changes it: picking asks first, and changes nothing.
    edit(find('roots.'), 'zeros.');
    const authors = model.getValue();
    await use(0, 1);
    out.changed = { unchanged: model.getValue() === authors, conflict: conflict(0), states: states() };
    // Photographed in dark and light (this window only: nothing's saved), still and drawn (a window behind others doesn't animate or paint).
    const still = document.createElement('style');
    still.textContent = '*{animation:none!important;transition:none!important}';
    document.head.append(still);
    replies()[0]?.querySelector('.option-conflict')?.scrollIntoView({ block: 'center' });
    for (const theme of ['dark', 'light'] as const) {
      await setAppTheme(theme);
      await sleep(400);
      editor.render(true);
      out[`snapshot-${theme}`] = await snap(`options-conflict-${theme}`);
    }
    await setAppTheme(null);
    still.remove();
    // Changed again before Replace mine anyway: shown again, not overwritten.
    edit(find('zeros.'), 'the zeros.');
    const authors2 = model.getValue();
    await press(0, 'Replace mine anyway');
    out.changedAgain = { unchanged: model.getValue() === authors2, conflict: conflict(0) };
    await press(0, 'Replace mine anyway');
    out.replacedAnyway = { ok: lineNow() === around(OPTIONS[1]), conflict: conflict(0), states: states(), shown: shown(OPTIONS[1]) };
    editor.trigger('selftest', 'undo', null);
    await sleep(100);
    out.undoBringsMineBack = { ok: model.getValue() === authors2 };
    await use(0, 2);
    await press(0, 'Cancel');
    out.cancelled = { unchanged: model.getValue() === authors2, conflict: conflict(0) };

    // New options for it as it is: sent in Options mode with the passage as the author has it.
    await use(0, 2);
    const send = studio.send;
    const sent: { text: string; attachments: typeof studio.state.agent.attachments }[] = [];
    studio.send = async (text: string) => {
      sent.push({ text, attachments: studio.state.agent.attachments });
      return true;
    };
    try {
      await press(0, 'New options for it as it is');
    } finally {
      studio.send = send;
    }
    out.askedAgain = { text: sent[0]?.text, passage: sent[0]?.attachments[0]?.passage === states()[0].passage, selection: sent[0]?.attachments[0]?.selection.selectedText, conflict: conflict(0) };
    studio.store.set((st) => ({ agent: { ...st.agent, attachments: [] } }));

    // A follow-up with the cursor elsewhere and nothing selected: about the same passage, as it is now.
    editor.setPosition({ lineNumber: 3, column: 1 });
    out.followUp = await ask(null);
    // The first turn folds under the second: opened, so both replies' options are there to pick.
    for (const b of document.querySelectorAll<HTMLButtonElement>('.turn-folded')) b.click();
    await sleep(200);
    out.followUp = { ...(out.followUp as object), samePassage: (out.followUp as any).passage === states()[0].passage, replies: replies().length };
    await use(1, 0);
    out.secondReply = { ok: lineNow() === around(OPTIONS[0]), states: states() };
    // The first reply's option over the second's: the assistant's words both, so no asking.
    await use(0, 2);
    out.firstAgain = { ok: lineNow() === around(OPTIONS[2]), states: states() };

    // Deleted: put it back where it was.
    edit(find(OPTIONS[2]), '');
    await use(0, 1);
    out.deleted = { conflict: conflict(0), line: lineNow() };
    await press(0, 'Put it where it was');
    out.putBack = { ok: lineNow() === around(OPTIONS[1]), states: states() };

    // From another file's tab: its file comes forward, and it goes in there.
    await studio.openFile('chapters/ch1-vectors.typ');
    await use(0, 0);
    out.fromAnotherTab = { active: studio.state.active, ok: model.getLineContent(line + 1) === around(OPTIONS[0]) };

    // A message queued in Options mode: its reply is about its own passage, given when it's handed over.
    const before = states().length;
    const other = model.getLinesContent().findIndex((l) => l.startsWith('The two eigenvectors are orthogonal')) + 1;
    const otherRange = new monaco.Range(other, 1, other, model.getLineMaxColumn(other));
    editor.setSelection(otherRange, 'mouse');
    studio.store.set((st) => ({ agent: { ...st.agent, attachments: [] } }));
    await studio.attachSelection({ focus: false });
    const turn = s.optionsTurnFor(studio.state.agent.attachments[0]);
    s.queuedOptions.set('inbox-1', turn);
    studio.store.set((st) => ({ agent: { ...st.agent, attachments: [], queued: [{ id: 'inbox-1', text: 'Plainer', attachments: [], delivery: 'queue', sending: false }] } }));
    s.queuedDelivered('inbox-1');
    s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: 'mq', ordinal: 0, text: reply('Queued') });
    await sleep(200);
    const q = studio.state.agent.items.filter((i) => i.kind === 'assistant' && i.options).at(-1) as any;
    out.queued = { replies: states().length - before, ownPassage: q?.options.passage === turn.passage && turn.passage !== states()[0].passage, target: q?.options.target?.start?.line === otherRange.startLineNumber };
  } finally {
    for (let i = 0; i < 40 && model.getValue() !== original && model.canUndo(); i++) editor.trigger('selftest', 'undo', null);
    await sleep(300);
    out.restored = { buffer: model.getValue() === original, diskUnchanged: (await ipc.fsHash(file)) === diskBefore };
    s.optionsTurn = null;
    studio.store.set((st) => ({ agent: { ...st.agent, mode: saved.mode, sessionId: saved.sessionId, items: saved.items, attachments: [], queued: [] } }));
  }
  return out;
}

/**
 * Options that say what they replace (a ```replaces block), with nothing
 * selected and the cursor elsewhere, as after talking about a passage: Use
 * this puts the option over the passage the reply names, found by its words
 * though its line is off, not at the cursor. Also an insertion at the line
 * and column it names, on a line of its own; and with no block, or words that
 * aren't in the file, no Use this, and the card says why. With a line far off
 * selected (left from a discussion), a reply that names another place whose
 * words aren't there doesn't fall back on the selection; one that names the
 * selection's lines does. Made-up replies; restores the buffer.
 */
async function optionsAnchorChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const s = studio as any;
  const SID = 'selftest-anchor';
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const diskBefore = await ipc.fsHash(file);
  const saved = { mode: studio.state.agent.mode, sessionId: studio.state.agent.sessionId, items: studio.state.agent.items };
  const sentence = 'The eigenvalues of $A$ are the roots of its characteristic polynomial';
  const line = model.getLinesContent().indexOf(sentence) + 1;
  const far = Math.min(model.getLineCount(), line + 12);
  const farText = model.getLineContent(far);
  const OPTIONS = ['Eigenvalues are roots.', 'The roots of the characteristic polynomial of $A$ are its eigenvalues.'];
  const reply = (anchor: string) => `Two ways.\n\n${anchor}\n\n${OPTIONS.map((t, i) => `### Option ${i + 1}: Way ${i + 1}\n\`\`\`typst\n${t}\n\`\`\`\nVersion ${i + 1}.`).join('\n\n')}`;
  const last = () => [...document.querySelectorAll('.options-reply')].at(-1);
  const card = () => ({
    says: last()?.querySelector('.options-target')?.textContent,
    buttons: [...(last()?.querySelectorAll('.option-card')[0]?.querySelectorAll('.option-actions button') ?? [])].map((b) => b.textContent),
    shownBlock: !!last()?.textContent?.includes('find:'),
  });
  const item = () => [...studio.state.agent.items].reverse().find((i) => i.kind === 'assistant' && i.options) as any;
  let n = 0;
  // As send does with nothing selected: the cursor goes with the message (attachForOptions), followed; then the reply.
  // `select`: the far line selected instead, as it goes with the message.
  const ask = async (text: string, select = false) => {
    n++;
    if (select) editor.setSelection({ startLineNumber: far, startColumn: 1, endLineNumber: far, endColumn: farText.length + 1 });
    else editor.setPosition({ lineNumber: far, column: 3 });
    studio.store.set((st) => ({ agent: { ...st.agent, attachments: [] } }));
    await s.attachForOptions();
    const a = studio.state.agent.attachments[0];
    s.optionsTurn = s.turnAsItIs(s.optionsTurnFor(a));
    studio.store.set((st) => ({ agent: { ...st.agent, attachments: [], items: [...st.agent.items, { kind: 'user', id: `u${n}`, text: 'Shorter', attachments: a ? [a.label] : [], at: Date.now() }] } }));
    s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: `m${n}`, ordinal: 0, text });
    await sleep(400);
    return { attached: a?.label };
  };
  const use = async () => {
    const b = last()?.querySelectorAll('.option-card')[0]?.querySelector<HTMLButtonElement>('.option-actions button');
    b?.focus();
    b?.click();
    await sleep(400);
  };
  try {
    studio.store.set((st) => ({ agent: { ...st.agent, sessionId: SID, running: false, mode: 'options', items: [], attachments: [], queued: [] } }));
    studio.events.emit('show-agent-pane');
    await sleep(200);

    // Named by its words, its line two off: over the sentence, the cursor's line untouched.
    out.anchored = await ask(reply(`\`\`\`replaces\nat: ${file}:${line + 2}\nfind:\n${sentence}\n\`\`\``));
    out.anchored = { ...(out.anchored as object), target: item()?.options?.target?.start, card: card() };
    await use();
    out.anchoredUsed = { inPlace: model.getLineContent(line) === OPTIONS[0], sentenceGone: !model.getValue().includes(sentence), cursorLine: model.getLineContent(far) === farText, applied: item()?.options?.applied };
    model.setValue(original);
    await sleep(200);

    // Nothing replaced: in at the line and column it names, on a line of its own (not run into the sentence).
    out.insert = await ask(reply(`\`\`\`replaces\nat: ${file}:${line}:1\nfind:\n\`\`\``));
    out.insert = { ...(out.insert as object), card: card() };
    await use();
    out.insertUsed = { ok: model.getLineContent(line) === OPTIONS[0] && model.getLineContent(line + 1) === sentence, cursorLine: model.getLineContent(far + 1) === farText };
    model.setValue(original);
    await sleep(200);

    // No block, a bare cursor: nowhere to put them.
    out.unsaid = await ask(reply(''));
    out.unsaid = { ...(out.unsaid as object), target: item()?.options?.target ?? null, unplaced: item()?.options?.unplaced, card: card() };

    // Words that aren't in the file: nowhere either, and the card names the place.
    out.notThere = await ask(reply(`\`\`\`replaces\nat: ${file}:${line}\nfind:\nA sentence the chapter never had.\n\`\`\``));
    out.notThere = { ...(out.notThere as object), target: item()?.options?.target ?? null, unplaced: item()?.options?.unplaced, card: card() };
    out.unchanged = model.getValue() === original;
    try {
      last()?.scrollIntoView({ block: 'center' });
      await sleep(200);
      out.snapshot = await snap('options-anchor');
    } catch (e) {
      out.snapshot = errorMessage(e);
    }

    // A line far off selected, and a reply that names the sentence's line with words that aren't there: not the selection.
    out.elsewhere = await ask(reply(`\`\`\`replaces\nat: ${file}:${line}\nfind:\nA sentence the chapter never had.\n\`\`\``), true);
    out.elsewhere = { ...(out.elsewhere as object), target: item()?.options?.target ?? null, unplaced: item()?.options?.unplaced, card: card() };
    // The same, naming the selected line: its words are just off, so the selection.
    out.selectedLine = await ask(reply(`\`\`\`replaces\nat: ${file}:${far}\nfind:\nA sentence the chapter never had.\n\`\`\``), true);
    out.selectedLine = { ...(out.selectedLine as object), target: item()?.options?.target?.start ?? null, card: card() };
    editor.setPosition({ lineNumber: far, column: 1 });
  } finally {
    if (model.getValue() !== original) model.setValue(original);
    await sleep(300);
    out.restored = { buffer: model.getValue() === original, diskUnchanged: (await ipc.fsHash(file)) === diskBefore };
    s.optionsTurn = null;
    studio.store.set((st) => ({ agent: { ...st.agent, mode: saved.mode, sessionId: saved.sessionId, items: saved.items, attachments: [], queued: [] } }));
  }
  return out;
}

/**
 * The bug as the author hit it, with a real assistant (Claude Code on Haiku, or Codex on Luna):
 * a conversation about a sentence nobody selected (Ask), then options for it
 * in Options mode, the cursor far away. The reply says what it replaces, and
 * Use this puts the option in place of the sentence, not at the cursor. The
 * chapter is put back on disk at the end: scratch book only.
 */
async function optionsAnchorLiveChecks(kind: 'claude' | 'codex' = 'claude') {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions, mode: studio.state.agent.mode };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.usualSetup', 'studio.modePins'].map((k) => [k, localStorage.getItem(k)] as const);
  const original = (await ipc.fsRead(file)).text;
  try {
    studio.updateSettings({ assistant: kind, permissions: PRESETS.edit.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { status: studio.state.agent.status, error: studio.state.agent.error };
    const small = studio.state.agent.models.find((m) => /haiku|luna/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    if (small) await studio.selectModel(small);
    out.model = studio.state.agent.model?.id;
    studio.newSession();
    await studio.openFile(file);
    const editor = studio.editor!;
    const model = editor.getModel()!;
    const sentence = 'The eigenvalues of $A$ are the roots of its characteristic polynomial';
    const line = model.getLinesContent().indexOf(sentence) + 1;
    const far = Math.min(model.getLineCount(), line + 12);
    const farText = model.getLineContent(far);
    // Talking about it, nothing selected.
    await studio.setMode('ask');
    editor.setPosition({ lineNumber: far, column: 1 });
    await sleep(300);
    await askAgent(`In ${file}, is the sentence that starts "The eigenvalues of $A$ are the roots" clear for a first-time reader?`);
    out.asked = { mode: studio.state.agent.mode, replied: !!studio.state.agent.items.filter((i) => i.kind === 'assistant').length };
    // Then options for it, the cursor still far away.
    await studio.setMode('options');
    editor.setPosition({ lineNumber: far, column: 1 });
    await sleep(300);
    const reply = await askAgent('Give me options for that sentence: shorter and plainer.');
    await sleep(500);
    const item = [...studio.state.agent.items].reverse().find((i) => i.kind === 'assistant' && i.options) as any;
    const parsed = parseOptions(reply);
    out.reply = {
      attached: ([...studio.state.agent.items].reverse().find((i) => i.kind === 'user') as any)?.attachments,
      anchor: parsed.anchor,
      options: parsed.options.map((o) => o.text),
      target: item?.options?.target ? { start: item.options.target.start, end: item.options.target.end, text: item.options.target.text } : null,
      unplaced: item?.options?.unplaced,
      says: [...document.querySelectorAll('.options-reply')].at(-1)?.querySelector('.options-target')?.textContent,
    };
    if (!parsed.options[0]?.text) return out;
    [...document.querySelectorAll('.options-reply')].at(-1)?.querySelectorAll('.option-card')[0]?.querySelector<HTMLButtonElement>('.option-actions button')?.click();
    await sleep(600);
    // Its lines where the sentence was (an option may start with the sentence's words: they don't tell).
    const put = parsed.options[0].text;
    out.used = {
      inPlace: model.getLinesContent().slice(line - 1, line - 1 + put.split('\n').length).join('\n') === put,
      lineNow: model.getLineContent(line),
      cursorLine: model.getLineContent(far) === farText,
    };
  } finally {
    await ipc.fsWrite(file, original, await ipc.fsHash(file));
    await studio.reloadFromDisk(file);
    studio.newSession();
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    studio.store.set((s) => ({ agent: { ...s.agent, mode: saved.mode } }));
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  out.restored = { disk: (await ipc.fsRead(file)).text === original };
  return out;
}

/**
 * Options left while they're written (Claude Code on Haiku): asked for a
 * selected sentence, the author goes to another task as the reply comes, and
 * back once it has finished out of sight, or back while it's still going.
 * Either way the reply is option cards with Use this, and Use this puts the
 * option in place of the sentence.
 */
async function optionsAwayChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions, mode: studio.state.agent.mode };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.usualSetup', 'studio.modePins'].map((k) => [k, localStorage.getItem(k)] as const);
  const original = (await ipc.fsRead(file)).text;
  const a = () => studio.state.agent;
  const last = () => [...document.querySelectorAll('.options-reply')].at(-1);
  const item = () => [...a().items].reverse().find((i) => i.kind === 'assistant' && i.options) as any;
  const shown = () => ({
    cards: last()?.querySelectorAll('.option-card').length ?? 0,
    buttons: [...(last()?.querySelectorAll('.option-card')[0]?.querySelectorAll('.option-actions button') ?? [])].map((b) => b.textContent),
    says: last()?.querySelector('.options-target')?.textContent,
    target: item()?.options?.target ? { start: item().options.target.start, text: item().options.target.text } : null,
    unplaced: item()?.options?.unplaced,
  });
  const sentence = 'The eigenvalues of $A$ are the roots of its characteristic polynomial';
  // Asked in a new task, the sentence selected; Use this on the first, and the file back as it was.
  const ask = async () => {
    studio.newSession();
    await studio.openFile(file);
    const editor = studio.editor!;
    const model = editor.getModel()!;
    const line = model.getLinesContent().findIndex((l) => l.includes(sentence)) + 1;
    editor.setSelection({ startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: model.getLineMaxColumn(line) });
    await sleep(300);
    void studio.send('Give me options for this sentence: shorter and plainer.');
    const sessionId = await waitFor(() => a().sessionId, 30000, 'session');
    return { taskId: a().taskId!, sessionId };
  };
  const use = async () => {
    const put = parseOptions(item()?.text ?? '').options[0]?.text;
    last()?.querySelectorAll('.option-card')[0]?.querySelector<HTMLButtonElement>('.option-actions button.primary')?.click();
    await sleep(800);
    const text = studio.editor!.getModel()!.getValue();
    const result = { inPlace: !!put && text.includes(put), sentenceGone: !text.includes(sentence), applied: item()?.options?.applied };
    await ipc.fsWrite(file, original, await ipc.fsHash(file));
    await studio.reloadFromDisk(file);
    return result;
  };
  try {
    studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(a().status) && (a().status === 'error' || a().models.length > 0), 180000, 'agent').catch(() => {});
    if (a().status !== 'ready') return { status: a().status, error: a().error };
    const small = a().models.find((m) => /haiku/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    if (small) await studio.selectModel(small);
    out.model = a().model?.id;
    await studio.setMode('options');

    // Away until it has finished: back to a turn its assistant finished out of sight.
    const one = await ask();
    await waitFor(() => a().activity && a().activity!.phase !== 'sending', 60000, 'working');
    studio.newSession();
    out.leftRunning = !!a().background[one.sessionId]?.running;
    await waitFor(() => a().background[one.sessionId] && !a().background[one.sessionId].running, 180000, 'done out of sight').catch(() => {});
    await sleep(500);
    await studio.switchTask(one.taskId);
    await sleep(1500);
    out.backAfter = shown();
    out.backAfterUsed = await use();

    // Back while it's still being written: the rest comes live.
    const two = await ask();
    await waitFor(() => a().activity?.phase === 'writing', 120000, 'writing').catch(() => {});
    studio.newSession();
    out.leftWriting = !!a().background[two.sessionId]?.running;
    await sleep(1500);
    await studio.switchTask(two.taskId);
    out.backWhileRunning = a().running;
    await waitFor(() => !a().running, 180000, 'done').catch(() => {});
    await sleep(1500);
    out.backDuring = shown();
    out.backDuringUsed = await use();
  } finally {
    await ipc.fsWrite(file, original, await ipc.fsHash(file));
    await studio.reloadFromDisk(file);
    studio.newSession();
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    studio.store.set((s) => ({ agent: { ...s.agent, mode: saved.mode } }));
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  out.restored = { disk: (await ipc.fsRead(file)).text === original };
  return out;
}

/**
 * Options with a real assistant (Claude Code on Haiku), as the author hit it:
 * Options from the selection bar on a sentence; while the reply is written,
 * they click elsewhere, select other words and add a line above; Use this
 * puts the option in place of the sentence, not at the cursor. Then a
 * follow-up typed in the chat with nothing selected is about the same
 * sentence, as it is now. Sending saves the open files, so the chapter is put
 * back on disk at the end: scratch book only.
 */
async function optionsLiveChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions, mode: studio.state.agent.mode };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.usualSetup', 'studio.modePins'].map((k) => [k, localStorage.getItem(k)] as const);
  const original = (await ipc.fsRead(file)).text;
  try {
    studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { status: studio.state.agent.status, error: studio.state.agent.error };
    const haiku = studio.state.agent.models.find((m) => /haiku/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    if (haiku) await studio.selectModel(haiku);
    out.model = studio.state.agent.model?.id;
    studio.newSession();
    await studio.openFile(file);
    const editor = studio.editor!;
    const model = editor.getModel()!;
    const sentence = 'The eigenvalues of $A$ are the roots of its characteristic polynomial';
    const line = model.getLinesContent().indexOf(sentence) + 1;
    editor.setSelection(new monaco.Range(line, 1, line, sentence.length + 1), 'mouse');
    const sending = studio.sendFromBar('options', 'Shorter');
    await waitFor(() => studio.state.agent.running, 30000, 'the reply to start').catch(() => {});
    // Meanwhile, elsewhere.
    editor.setSelection(new monaco.Range(3, 5, 3, 8), 'mouse');
    editor.executeEdits('selftest', [{ range: new monaco.Range(1, 1, 1, 1), text: '// added while it wrote\n' }]);
    editor.setPosition({ lineNumber: 30, column: 1 });
    await sending;
    await waitFor(() => !studio.state.agent.running, 180000, 'the options').catch(() => {});
    await sleep(500);
    const replyOf = () => [...studio.state.agent.items].reverse().find((i) => i.kind === 'assistant' && i.options) as any;
    const first = replyOf();
    const options = first ? parseOptions(first.text).options : [];
    out.first = { mode: studio.state.agent.mode, options: options.map((o) => o.text), target: first?.options?.target?.start, passage: first?.options?.passage };
    const lastReply = () => [...document.querySelectorAll('.options-reply')].at(-1);
    const use = async (n: number) => {
      lastReply()?.querySelectorAll('.option-card')[n]?.querySelector<HTMLButtonElement>('.option-actions button')?.click();
      await sleep(400);
    };
    await use(0);
    out.used = {
      inPlace: model.getLineContent(line + 1) === options[0]?.text,
      lineAbove: model.getLineContent(1),
      cursorLineUntouched: model.getLineContent(31) === original.split('\n')[29],
      selectedWordsUntouched: model.getLineContent(4) === original.split('\n')[2],
      sentenceGone: !model.getValue().includes(sentence),
    };
    // A follow-up, nothing selected, the cursor far away.
    editor.setPosition({ lineNumber: 30, column: 1 });
    await sleep(300);
    await studio.send('Even shorter, please.');
    await sleep(1000);
    await waitFor(() => !studio.state.agent.running, 180000, 'the second options').catch(() => {});
    await sleep(500);
    const user = [...studio.state.agent.items].reverse().find((i) => i.kind === 'user') as { attachments: string[] } | undefined;
    const second = replyOf();
    const options2 = second && second !== first ? parseOptions(second.text).options : [];
    out.followUp = { attachments: user?.attachments, samePassage: !!second && second !== first && second.options.passage === first?.options?.passage, options: options2.map((o) => o.text) };
    await use(1);
    out.followUpUsed = { inPlace: !!options2[1]?.text && model.getLineContent(line + 1) === options2[1].text, firstNoLongerInUse: (studio.state.agent.items.find((i) => i.id === first?.id) as any)?.options?.applied ?? null };
    // More like this on the first of those: as many again, for the same sentence, from that one.
    editor.setPosition({ lineNumber: 30, column: 1 });
    const more = [...(lastReply()?.querySelectorAll('.option-card')[0]?.querySelectorAll<HTMLButtonElement>('.option-actions button') ?? [])].find((b) => b.textContent === 'More like this');
    out.moreButton = { found: !!more, title: more?.title, disabled: more?.disabled };
    more?.click();
    await waitFor(() => studio.state.agent.running, 30000, 'more like this to start').catch(() => {});
    await waitFor(() => !studio.state.agent.running, 180000, 'more like this').catch(() => {});
    await sleep(500);
    const asked = [...studio.state.agent.items].reverse().find((i) => i.kind === 'user') as { text: string; attachments: string[] } | undefined;
    const third = replyOf();
    const options3 = third && third !== second ? parseOptions(third.text).options : [];
    out.moreLikeThis = {
      shown: [...document.querySelectorAll('.msg.user.by-button .step-verb')].at(-1)?.textContent,
      row: [...document.querySelectorAll('.msg.user.by-button .user-action-rows li')].at(-1)?.textContent,
      carriesOption: !!options2[0]?.text && !!asked?.text.includes(options2[0].text),
      attachments: asked?.attachments,
      samePassage: !!third && third !== second && third.options.passage === first?.options?.passage,
      options: options3.map((o) => o.text),
    };
    await use(2);
    out.moreLikeThisUsed = { inPlace: !!options3[2]?.text && model.getLineContent(line + 1) === options3[2].text };
    // Like this, but… on the second of those: a box for what to change, Escape closes it, Enter sends it.
    const butButton = () => [...(lastReply()?.querySelectorAll('.option-card')[1]?.querySelectorAll<HTMLButtonElement>('.option-actions button') ?? [])].find((b) => b.textContent === 'Like this, but…');
    const steerBox = () => lastReply()?.querySelector<HTMLTextAreaElement>('.option-card .option-steer textarea') ?? null;
    butButton()?.click();
    await sleep(200);
    const opened = { found: !!butButton(), expanded: butButton()?.getAttribute('aria-expanded'), box: !!steerBox(), focused: document.activeElement === steerBox(), label: lastReply()?.querySelector('.option-steer label')?.textContent };
    steerBox()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(200);
    const closedByEscape = !steerBox();
    butButton()?.click();
    await sleep(200);
    const box = steerBox();
    if (box) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Make it a question.');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(100);
      steerBox()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }
    await waitFor(() => studio.state.agent.running, 30000, 'like this, but to start').catch(() => {});
    await waitFor(() => !studio.state.agent.running, 180000, 'like this, but').catch(() => {});
    await sleep(500);
    const steered = [...studio.state.agent.items].reverse().find((i) => i.kind === 'user') as { text: string; attachments: string[] } | undefined;
    const fourth = replyOf();
    const options4 = fourth && fourth !== third ? parseOptions(fourth.text).options : [];
    out.likeThisBut = {
      opened,
      closedByEscape,
      boxGoneAfterSending: !document.querySelector('.option-steer'),
      shown: [...document.querySelectorAll('.msg.user.by-button .step-verb')].at(-1)?.textContent,
      row: [...document.querySelectorAll('.msg.user.by-button .user-action-rows li')].at(-1)?.textContent,
      carriesOption: !!options3[1]?.text && !!steered?.text.includes(options3[1].text),
      // The follow-up went with the passage selected, so it's the ask now.
      carriesAsk: !!steered?.text.includes('What I asked for:\n\n> Even shorter, please.') && !steered.text.includes('> Shorter'),
      carriesChange: !!steered?.text.includes('What to change about it:\n\n> Make it a question.'),
      samePassage: !!fourth && fourth !== third && fourth.options.passage === first?.options?.passage,
      options: options4.map((o) => o.text),
      allQuestions: options4.length > 0 && options4.every((o) => /\?\W*$/.test(o.text?.trim() ?? '')),
    };
  } finally {
    await ipc.fsWrite(file, original, await ipc.fsHash(file));
    await studio.reloadFromDisk(file);
    studio.newSession();
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    studio.store.set((s) => ({ agent: { ...s.agent, mode: saved.mode } }));
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  out.restored = { disk: (await ipc.fsRead(file)).text === original };
  return out;
}

/**
 * History (TODO #8): automatic versions, the panel and diff, restores, and
 * undoing an agent turn. Writes files: scratch book only.
 */
async function historyChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const h = studio.history;
  const hs = () => studio.state.history;
  await waitFor(() => ['ready', 'unavailable'].includes(hs().status), 30000, 'history');
  out.start = { status: hs().status, error: hs().error, versions: hs().versions.length, latest: hs().versions[0] && { kind: hs().versions[0].kind, label: hs().versions[0].label } };
  if (hs().status !== 'ready') return out;
  const savedConfirm = h.confirm;
  h.confirm = async () => true;
  const file = 'chapters/ch1-vectors.typ';
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const disk = async () => (await ipc.fsRead(file)).text;
  const lastToast = () => studio.state.toast?.text ?? '';

  // A save becomes a version once things are quiet.
  const count = hs().versions.length;
  const end = model.getFullModelRange().getEndPosition();
  editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(end), text: '\nA sentence added by the history self-test.\n' }]);
  const edited = model.getValue();
  await studio.save(file);
  const t0 = clock();
  await waitFor(() => hs().versions.length > count && hs().versions[0].kind === 'save', 30000, 'save version').catch(() => {});
  const saveVersion = hs().versions[0];
  out.saveVersion = { label: saveVersion?.label, kind: saveVersion?.kind, files: saveVersion?.files, added: saveVersion?.added, afterMs: Math.round(clock() - t0) };
  const before = hs().versions[1];

  // Panel: expand the version, open the file's diff.
  studio.showSidebar('history');
  await sleep(400);
  (document.querySelector('.history-row') as HTMLElement | null)?.click();
  await waitFor(() => hs().open?.changes != null, 10000, 'changes').catch(() => {});
  await sleep(200);
  out.panel = { rows: document.querySelectorAll('.history-row').length, files: [...document.querySelectorAll('.history-file .history-path')].map((e) => e.textContent) };
  // A file opens its diff in a tab, in Monaco's diff editor.
  (document.querySelector('.history-file') as HTMLElement | null)?.click();
  await waitFor(() => !!hs().diff, 10000, 'diff').catch(() => {});
  await sleep(1200);
  out.diff = {
    open: !!hs().diff,
    tab: studio.state.viewTab,
    path: hs().diff?.path,
    beforeIsOriginal: hs().diff?.before === original,
    afterIsEdited: hs().diff?.after === edited,
    monacoDiff: !!document.querySelector('.changes-tab .monaco-diff-editor'),
    insertedLines: document.querySelectorAll('.changes-tab .line-insert, .changes-tab .char-insert').length,
  };
  // What changed in the whole version, in its tab: lines, or words.
  await h.showChanges(hs().versions[0]);
  await waitFor(() => hs().changes?.files, 10000, 'what changed').catch(() => {});
  await sleep(800);
  const switchTo = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.changes-mode button')].find((b) => b.textContent === label)?.click();
  const diffEditors = document.querySelectorAll('.changes-tab .monaco-diff-editor').length;
  switchTo('Words');
  await sleep(200);
  out.whatChanged = { tab: studio.state.viewTab, files: hs().changes?.files?.map((f) => f.path), diffEditors, added: document.querySelector('.change-body ins')?.textContent };
  switchTo('Lines');
  try {
    out.snapshotDiff = await ipc.previewSnapshot('history-diff', 'main');
  } catch (e) {
    out.snapshotDiff = errorMessage(e);
  }
  h.closeDiff();
  h.closeChanges();
  await sleep(200);

  // Restore the version before the edit: the file (and its open buffer) go back.
  await h.restoreVersion(before);
  await sleep(500);
  out.restoreVersion = {
    disk: (await disk()) === original,
    buffer: model.getValue() === original,
    dirty: !!studio.state.dirty[file],
    latest: { kind: hs().versions[0]?.kind, label: hs().versions[0]?.label },
    toast: lastToast(),
  };

  // One file from a version (as the diff's "Restore this file" does).
  await h.restoreFile(saveVersion, file);
  await sleep(500);
  out.restoreFile = { disk: (await disk()) === edited, buffer: model.getValue() === edited, toast: lastToast() };

  // Unsaved edits are never overwritten.
  editor.pushUndoStop();
  editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(model.getFullModelRange().getEndPosition()), text: 'unsaved' }]);
  const dirtyText = model.getValue();
  await h.restoreVersion(before);
  await sleep(300);
  out.unsavedBlocks = { buffer: model.getValue() === dirtyText, disk: (await disk()) === edited, toast: lastToast() };
  editor.pushUndoStop();
  model.undo();
  await sleep(100);
  out.undoneTyping = { buffer: model.getValue() === edited, dirty: !!studio.state.dirty[file] };
  await h.restoreVersion(before);
  await sleep(300);
  out.cleanAgain = { disk: (await disk()) === original, dirty: !!studio.state.dirty[file] };

  if (withAgent) {
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
    const policy = studio.state.settings.permissions;
    studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
    await studio.setMode('write');
    studio.newSession();
    const textBefore = await disk();
    await askAgent(`Add one short sentence at the very end of ${file} saying that vectors can also be added geometrically, tip to tail. Edit the file directly.`);
    await sleep(1500);
    await waitFor(() => hs().versions[0]?.kind === 'agent', 15000, 'agent version').catch(() => {});
    const agentVersion = hs().versions[0];
    const agentChanged = (await disk()) !== textBefore;
    out.agentTurn = { latest: { kind: agentVersion?.kind, label: agentVersion?.label, files: agentVersion?.files }, fileChanged: agentChanged };
    if (agentVersion?.kind === 'agent') {
      studio.showSidebar('history');
      await sleep(300);
      try {
        out.snapshotPanel = await ipc.previewSnapshot('history-panel', 'main');
      } catch (e) {
        out.snapshotPanel = errorMessage(e);
      }
      await h.undoVersion(agentVersion);
      await sleep(500);
      out.undoAgent = { disk: (await disk()) === textBefore, buffer: model.getValue() === textBefore, latest: hs().versions[0]?.label, toast: lastToast() };
    }
    studio.updateSettings({ permissions: policy });
  }
  h.confirm = savedConfirm;
  studio.showSidebar('files');
  return out;
}

/**
 * A file changed on disk while the author edits it (an assistant at work, git,
 * another editor): merged into the buffer, unsaved edits and all, with a card
 * where both changed the same words; a save made during a turn survives a
 * write from an older copy; saving over a newer disk version merges it first;
 * auto save. Simulated writes, and with the assistant one real edit made
 * while the author types and a conflict resolved by it. Writes a chapter and
 * puts it back: scratch book only.
 */
async function mergeChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const disk = async () => (await ipc.fsRead(file)).text;
  // The author typing: one undoable edit.
  const type = (find: string, text: string) => {
    const at = model.getValue().indexOf(find);
    if (at < 0) throw new Error(`not in the buffer: ${find}`);
    editor.pushUndoStop();
    editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(model.getPositionAt(at), model.getPositionAt(at + find.length)), text }]);
    editor.pushUndoStop();
  };
  // Another program writing the file.
  const write = async (transform: (text: string) => string) => {
    const { text, hash } = await ipc.fsRead(file);
    await ipc.fsWrite(file, transform(text), hash);
  };
  const questions = () => studio.state.questions[file] ?? [];
  const cards = () => [...document.querySelectorAll('.comment-card.merge')].map((c) => c.querySelector('.comment-id')?.textContent);
  const reset = async () => {
    for (const q of questions()) studio.keepMine(file, q.id);
    await ipc.fsWrite(file, original, await ipc.fsHash(file));
    await studio.reloadFromDisk(file);
    studio.docs?.markSeen();
  };
  const A = 'A vector in $RR^n$ is an ordered list of $n$ real numbers.';
  const B = 'Two vectors are orthogonal when their inner product is zero.';
  try {
    // 1. Apart: typing in one paragraph, a write to another. Both stay; nothing asked.
    type('ordered list', 'ordered tuple');
    await write((t) => t.replace(B, 'Two vectors are orthogonal if and only if their inner product is zero.'));
    await waitFor(() => model.getValue().includes('if and only if'), 5000, 'merge').catch(() => {});
    const merged = model.getValue();
    out.apart = {
      both: merged.includes('ordered tuple') && merged.includes('if and only if'),
      dirty: !!studio.state.dirty[file],
      questions: questions().length,
      banner: !!document.querySelector('.banner.warn'),
    };
    // ⌘Z takes off the merged-in change only; ⌘⇧Z puts it back.
    await model.undo();
    out.undoMerge = { typingKept: model.getValue().includes('ordered tuple'), theirsGone: !model.getValue().includes('if and only if') };
    await model.redo();
    await studio.save(file);
    out.savedBoth = { disk: (await disk()) === model.getValue(), dirty: !!studio.state.dirty[file] };

    // 2. The same words: the buffer keeps the author's, and a card offers theirs.
    await reset();
    type('real numbers', 'real values');
    await write((t) => t.replace('real numbers', 'real scalars'));
    await waitFor(() => questions().length > 0, 5000, 'question').catch(() => {});
    await sleep(500);
    editor.render(true);
    out.clash = {
      buffer: model.getValue().includes('real values') && !model.getValue().includes('real scalars'),
      questions: questions().map((q) => ({ kind: q.kind, mine: q.mine.trim(), theirs: q.theirs.trim() })),
      cards: cards(),
      buttons: [...document.querySelectorAll('.comment-card.merge button')].map((b) => b.textContent),
      highlighted: document.querySelectorAll('.merge-question').length > 0,
    };
    out.clashSnap = await snap('merge-clash');
    // Use theirs: in the buffer, undoable; the card goes.
    studio.useTheirs(file, questions()[0]?.id ?? '');
    await sleep(300);
    out.useTheirs = { buffer: model.getValue().includes('real scalars'), questions: questions().length, cards: cards().length };
    // Keep mine.
    type('real scalars', 'real entries');
    await write((t) => t.replace(B, B.replace('zero', 'exactly zero')).replace('real numbers', 'real reals'));
    await waitFor(() => questions().length > 0, 5000, 'question 2').catch(() => {});
    const id = questions()[0]?.id ?? '';
    studio.keepMine(file, id);
    await sleep(300);
    out.keepMine = { buffer: model.getValue().includes('real entries'), apartMerged: model.getValue().includes('exactly zero'), questions: questions().length };

    // 3. Saved during a turn, then a write from the copy read before it: the save stays, on disk too.
    await reset();
    const bg = { running: true, attention: null, unread: false, label: 'selftest', since: Date.now() };
    studio.store.set((s) => ({ agent: { ...s.agent, background: { ...s.agent.background, 'selftest-merge': bg } } }));
    const before = await disk();
    type(A, 'A vector in $RR^n$ is an ordered list of $n$ real numbers, its entries.');
    await studio.save(file);
    // The other program wrote from `before`, which lacks that save.
    await ipc.fsWrite(file, before.replace(B, 'Two vectors are perpendicular when their inner product is zero.'), await ipc.fsHash(file));
    await waitFor(() => model.getValue().includes('perpendicular'), 5000, 'stale merge').catch(() => {});
    await sleep(500);
    const onDisk = await disk();
    out.staleWrite = {
      buffer: model.getValue().includes('its entries.') && model.getValue().includes('perpendicular'),
      disk: onDisk.includes('its entries.') && onDisk.includes('perpendicular'),
      dirty: !!studio.state.dirty[file],
      questions: questions().map((q) => ({ kind: q.kind, by: q.by })),
      cards: cards(),
    };
    out.staleSnap = await snap('merge-stale');
    studio.store.set((s) => {
      const background = { ...s.agent.background };
      delete background['selftest-merge'];
      return { agent: { ...s.agent, background } };
    });

    // 4. Saving over a newer version on disk (before the watcher says): merged, then saved.
    await reset();
    type('ordered list', 'ordered tuple');
    await write((t) => t.replace(B, 'Two vectors are orthogonal if their inner product is zero.'));
    await studio.save(file);
    const saved = await disk();
    out.saveOverNewer = { both: saved.includes('ordered tuple') && saved.includes('orthogonal if'), dirty: !!studio.state.dirty[file], toast: studio.state.toast?.text ?? null };

    // 5. Deleted on disk: a banner; "Save it again" puts it back.
    const scratch = 'chapters/selftest-merge.typ';
    await ipc.fsWrite(scratch, '= Scratch\n\nText.\n', null);
    await studio.openFile(scratch);
    await ipc.fsTrash(scratch);
    await waitFor(() => !!studio.state.conflicts[scratch], 5000, 'deleted banner').catch(() => {});
    await sleep(200);
    const banner = document.querySelector('.banner.warn');
    out.deleted = { banner: banner?.querySelector('span')?.textContent, buttons: [...(banner?.querySelectorAll('button') ?? [])].map((b) => b.textContent) };
    (banner?.querySelector('button') as HTMLButtonElement | null)?.click();
    await sleep(800);
    out.savedAgain = { exists: (await ipc.fsHash(scratch)) !== null, banner: !!studio.state.conflicts[scratch] };
    await studio.closeTab(scratch);
    await ipc.fsTrash(scratch).catch(() => {});
    await studio.openFile(file);

    // 6. Auto save: every minute here, unformatted.
    await reset();
    const minutes = studio.state.settings.autoSaveMinutes;
    studio.updateSettings({ autoSaveMinutes: 1 }, { write: false });
    type('ordered list', 'ordered  list');
    const t0 = Date.now();
    await waitFor(() => !studio.state.dirty[file], 75000, 'auto save').catch(() => {});
    out.autoSave = { saved: !studio.state.dirty[file], afterS: Math.round((Date.now() - t0) / 1000), unformatted: (await disk()).includes('ordered  list') };
    studio.updateSettings({ autoSaveMinutes: minutes }, { write: false });

    if (withAgent) {
      // 7. The real thing: the assistant edits one paragraph while the author types in another.
      await reset();
      const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
      const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
      studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
      await sleep(500);
      await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.models.length > 0, 180000, 'agent');
      const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
      if (haiku) await studio.selectModel(haiku);
      await studio.setMode('write');
      studio.newSession();
      void studio.send(`In ${file}, change the sentence “${B}” to say “perpendicular” instead of “orthogonal”. Edit the file directly; change nothing else.`);
      await sleep(1500);
      type(A, `${A} Typed while the assistant worked.`);
      await waitFor(() => !studio.state.agent.running, 180000, 'agent turn').catch(() => {});
      await waitFor(() => model.getValue().includes('perpendicular'), 5000, 'agent merge').catch(() => {});
      out.agentWhileTyping = {
        typing: model.getValue().includes('Typed while the assistant worked.'),
        agent: model.getValue().includes('Two vectors are perpendicular'),
        dirty: !!studio.state.dirty[file],
        questions: questions().length,
        banner: !!document.querySelector('.banner.warn'),
      };
      // 8. A conflict resolved by the assistant: it writes one passage with both changes.
      await studio.save(file);
      type('real numbers', 'real numbers (its entries)');
      await write((t) => t.replace('real numbers', 'numbers from $RR$'));
      await waitFor(() => questions().length > 0, 5000, 'question for the assistant').catch(() => {});
      const q = questions()[0];
      if (q) {
        await studio.resolveWithAssistant(file, q.id);
        await sleep(1500);
        await waitFor(() => !studio.state.agent.running, 180000, 'resolve turn').catch(() => {});
        await sleep(1000);
        const user = [...studio.state.agent.items].reverse().find((i) => i.kind === 'user') as { text: string } | undefined;
        out.resolved = { sent: user?.text.slice(0, 120), questions: questions().length, line: model.getValue().split('\n').find((l) => l.startsWith('A vector in')) };
      }
      studio.newSession();
      studio.updateSettings(saved, { write: false });
      for (const [k, v] of savedKeys) {
        if (v === null) localStorage.removeItem(k);
        else localStorage.setItem(k, v);
      }
    }
  } catch (e) {
    out.error = errorMessage(e);
  } finally {
    await reset().catch(() => {});
  }
  return out;
}

/**
 * Book templates (TODO #12): create a book from each template next to the
 * scratch workspace, open it, and check it compiles and previews. Then reopen
 * the original workspace.
 */
async function templateChecks() {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  const stamp = Date.now().toString(36);
  studio.openNewBook();
  await sleep(500);
  out.dialog = { open: !!document.querySelector('.new-book'), cards: document.querySelectorAll('.template-card').length };
  try {
    out.snapshotDialog = await ipc.previewSnapshot('new-book', 'main');
  } catch (e) {
    out.snapshotDialog = errorMessage(e);
  }
  studio.closeNewBook();
  const books: Record<string, unknown> = {};
  for (const t of TEMPLATES) {
    const title = `Selftest ${t.id} ${stamp} "quoted"`;
    try {
      await studio.createBook(t.id, { title, author: 'Ada Example' }, parent);
      await waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok', 60000, `${t.id} compile`).catch(() => {});
      await sleep(1500);
      books[t.id] = {
        root: studio.state.workspace?.root,
        active: studio.state.active,
        firstFileOpen: studio.state.active === t.firstFile,
        compile: studio.state.compile,
        problems: studio.state.problems,
        styleGuide: studio.state.styleGuide.exists,
        history: { status: studio.state.history.status, versions: studio.state.history.versions.map((v) => v.label) },
        snapshot: await ipc.previewSnapshot(`template-${t.id}`, 'preview').catch(errorMessage),
      };
    } catch (e) {
      books[t.id] = { error: errorMessage(e) };
    }
  }
  out.books = books;
  // The same title again: refused, nothing overwritten.
  try {
    await studio.createBook('blank', { title: `Selftest blank ${stamp} "quoted"`, author: 'x' }, parent);
    out.duplicate = 'created (unexpected)';
  } catch (e) {
    out.duplicate = errorMessage(e);
  }
  // A folder the author chose for the book itself: the files go right in it, not in one named after the title.
  const chosen = `${parent}/selftest-chosen-${stamp}`;
  try {
    await studio.createBook('blank', { title: `Selftest chosen ${stamp}`, author: 'x' }, { root: chosen });
    const files = studio.state.workspace?.files ?? [];
    out.chosen = {
      root: studio.state.workspace?.root,
      rightThere: studio.state.workspace?.root === chosen,
      main: files.some((f) => f === 'main.typ' || f.endsWith('/main.typ')),
      nested: files.some((f) => f.includes('Selftest chosen')),
      active: studio.state.active,
    };
    try {
      out.peek = await ipc.folderPeek(chosen);
    } catch (e) {
      out.peek = errorMessage(e);
    }
    // Chosen again: the book's files are there already, so it's refused and nothing is replaced.
    try {
      await studio.createBook('blank', { title: 'Another', author: 'y' }, { root: chosen });
      out.chosenAgain = 'created (unexpected)';
    } catch (e) {
      out.chosenAgain = errorMessage(e);
    }
  } catch (e) {
    out.chosen = { error: errorMessage(e) };
  }
  studio.closeNewBook();
  await studio.openWorkspace(original);
  return out;
}

/**
 * Onboarding (TODO #11): the Typst basics guide (in the pane and on the
 * welcome screen), inserting examples, the chat starter, and jumping to /
 * fixing a Typst error with the assistant. Edits a chapter: scratch book only.
 */
async function onboardingChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => /^A vector in/.test(l)) + 1;

  out.guide = await guideChecks();

  // Chat starter: a suggestion starts the conversation right away.
  studio.newSession();
  await sleep(300);
  const suggestions = [...document.querySelectorAll<HTMLButtonElement>('.starter .suggestion')];
  out.starter = { shown: !!document.querySelector('.starter'), suggestions: suggestions.length, labels: suggestions.map((b) => b.textContent) };
  if (studio.state.agent.status === 'ready') {
    suggestions[3]?.click();
    await sleep(800);
    await waitFor(() => !studio.state.agent.running, 120000, 'suggestion turn').catch(() => {});
    const items = studio.state.agent.items;
    (out.starter as any).sent = (items.find((i) => i.kind === 'user') as any)?.text;
    (out.starter as any).reply = ((items.filter((i) => i.kind === 'assistant').pop() as any)?.text ?? '').slice(0, 200);
    studio.newSession();
  }
  try {
    out.snapshotStarter = await ipc.previewSnapshot('starter', 'main');
  } catch (e) {
    out.snapshotStarter = errorMessage(e);
  }

  // A Typst error: the status bar jumps to it, and the assistant fixes it.
  const policy = studio.state.settings.permissions;
  studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
  await studio.setMode('write');
  editor.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
  editor.trigger('selftest', 'type', { text: ' See #undefined-thing here.' });
  await waitFor(() => studio.state.problems.errors > 0, 15000, 'error').catch(() => {});
  editor.setPosition({ lineNumber: 1, column: 1 });
  await sleep(300);
  document.querySelector<HTMLButtonElement>('.statusbar .problems .indicator.bad')?.click();
  await sleep(500);
  const sel = editor.getSelection();
  out.problem = {
    errors: studio.state.problems.errors,
    statusText: document.querySelector('.statusbar .problems')?.textContent,
    jumpedTo: sel && { line: sel.startLineNumber, text: model.getValueInRange(sel) },
  };
  try {
    out.snapshotProblem = await ipc.previewSnapshot('problem', 'main');
  } catch (e) {
    out.snapshotProblem = errorMessage(e);
  }
  if (studio.state.agent.status === 'ready') {
    await studio.fixProblem();
    await sleep(1000);
    await waitFor(() => !studio.state.agent.running, 180000, 'fix').catch(() => {});
    await sleep(2500);
    const replies = studio.state.agent.items.filter((i) => i.kind === 'assistant');
    out.fix = {
      sent: (studio.state.agent.items.find((i) => i.kind === 'user') as any)?.text,
      attachments: (studio.state.agent.items.find((i) => i.kind === 'user') as any)?.attachments,
      reply: (replies[replies.length - 1] as any)?.text?.slice(0, 400),
      errorsAfter: studio.state.problems.errors,
      lineAfter: model.getLineContent(line),
    };
  }
  studio.updateSettings({ permissions: policy });

  // Welcome screen and the guide as a dialog there.
  const root = studio.state.workspace!.root;
  await (studio as any).closeWorkspace();
  await sleep(500);
  out.welcome = { shown: !!document.querySelector('.welcome'), setupRows: document.querySelectorAll('.setup li').length, learn: !!document.querySelector('.welcome-learn') };
  try {
    out.snapshotWelcome = await ipc.previewSnapshot('welcome', 'main');
  } catch (e) {
    out.snapshotWelcome = errorMessage(e);
  }
  studio.openGuide();
  await sleep(300);
  out.welcomeGuide = !!document.querySelector('.guide-modal .guide');
  studio.closeGuide();
  await studio.openWorkspace(root);
  return out;
}

/**
 * Typst basics in its own tab, beside the files: examples go in at the cursor
 * of the file behind it, which comes to the front. Touches the chapter only
 * with edits it undoes.
 */
async function guideChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const line = model.getLinesContent().findIndex((l) => /^A vector in/.test(l)) + 1;
  editor.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
  const tabNames = () => [...document.querySelectorAll('.tab')].map((t) => `${t.querySelector('.tab-name')?.textContent}${t.classList.contains('active') ? ' (front)' : ''}`);

  studio.openGuide();
  await sleep(400);
  const button = (title: string, label: string) =>
    [...document.querySelectorAll('.guide-item')].find((e) => e.querySelector('h3')?.textContent === title)?.querySelector<HTMLButtonElement>(`.guide-actions button:${label === 'Insert' ? 'first-child' : 'last-child'}`);
  out.tab = {
    tabs: tabNames(),
    inEditorPane: !!document.querySelector('.editor-pane .guide'),
    overAssistant: !!document.querySelector('.agent-pane .guide'),
    editorHidden: !!document.querySelector<HTMLElement>('.editor-host')?.hidden,
    guideOpen: studio.state.guideOpen,
    sections: document.querySelectorAll('.guide-section').length,
    items: document.querySelectorAll('.guide-item').length,
    insertButtons: [...document.querySelectorAll('.guide-actions button')].filter((b) => b.textContent === 'Insert').length,
    insertTitle: button('Footnotes', 'Insert')?.title,
    snapshot: await snap('guide-tab'),
  };
  // Insert: into the file behind the tab, which comes to the front.
  button('Footnotes', 'Insert')?.click();
  await sleep(200);
  out.insertInline = {
    lineEndsWith: model.getLineContent(line).endsWith('The letter was never sent.#footnote[It is now in the county archive.]'),
    fileInFront: studio.state.viewTab === null && studio.state.active === file,
    tabs: tabNames(),
  };
  editor.trigger('selftest', 'undo', null);
  editor.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
  studio.openGuide();
  await sleep(300);
  button('A new page', 'Insert')?.click();
  await sleep(200);
  out.insertBlock = { ownParagraph: model.getValue().includes(`${model.getLineContent(line)}\n\n#pagebreak()\n`) };
  editor.trigger('selftest', 'undo', null);
  await sleep(200);
  out.undoRestores = model.getValue() === original;
  // Back and forth between the guide and the file: the file is where it was.
  editor.setPosition({ lineNumber: line, column: 3 });
  const scrolledNow = editor.getScrollTop();
  studio.activate('view:guide');
  await sleep(200);
  studio.activate(file);
  await sleep(200);
  out.fileKeptItsPlace = { cursor: editor.getPosition()?.toString(), want: `(${line},3)`, scroll: editor.getScrollTop() === scrolledNow };
  // ⌃⇥ and ⌘W treat it as a tab; the tabs saved for next time are files only.
  studio.activate('view:guide');
  studio.tabCommand('next');
  out.nextFromGuide = { viewTab: studio.state.viewTab, active: studio.state.active };
  studio.activate('view:guide');
  await sleep(350);
  studio.tabCommand('close');
  await sleep(200);
  out.closedWithCmdW = { tabs: tabNames(), guideOpen: studio.state.guideOpen, viewTab: studio.state.viewTab, editorShown: !document.querySelector<HTMLElement>('.editor-host')?.hidden };
  studio.openGuide();
  await sleep(300);
  const saved = JSON.parse(localStorage.getItem(`studio.tabs:${studio.state.workspace!.root}`) ?? '{}');
  out.savedTabs = saved.tabs;
  // Its × closes it too, and the ? icon toggles it.
  [...document.querySelectorAll('.tab')].find((t) => t.querySelector('.tab-name')?.textContent === 'Typst basics')?.querySelector<HTMLButtonElement>('.tab-close')?.click();
  await sleep(200);
  out.closedWithX = { tabs: tabNames(), guideOpen: studio.state.guideOpen };
  return out;
}

/**
 * A button's request goes in the mode its task is done in, not the mode the
 * chat was left in: Fix this error after Options goes in Write (and stays in
 * Figures, which edits too), a TODO goes in Write or the mode picked from its
 * bar's ▾, a starter in its own, and one asked for while a reply in another
 * mode runs waits for it and says so. send() is recorded: nothing reaches a
 * model. The TODO typed into the chapter is undone.
 */
async function actionModeChecks(chapter: string) {
  const out: Record<string, unknown> = {};
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const layout = localStorage.getItem('react-resizable-panels:studio-panes');
  const s = studio as unknown as { readSetups(): { usual: unknown; pins: Record<string, unknown> }; setAgent(p: Record<string, unknown>): void };
  const saved = { send: studio.send, state: studio.state.agent, readSetups: s.readSetups };
  // No mode pinned to another assistant (the author's pins are in this origin's storage too): a switch never starts one.
  s.readSetups = () => ({ ...saved.readSetups.call(studio), pins: {} });
  const sent: { text: string; mode: string }[] = [];
  studio.send = async (text: string) => (sent.push({ text: text.slice(0, 50), mode: studio.state.agent.mode }), true);
  const last = () => sent[sent.length - 1] ?? null;
  const notices = () => studio.state.agent.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []));
  s.setAgent({ status: 'ready', sessionId: null, taskId: null, items: [], running: false, queued: [] });
  const error = { path: chapter, d: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, message: 'unknown variable: selftest', severity: 1 } } as unknown as Parameters<typeof studio.fixProblem>[0];
  try {
    await studio.setMode('options');
    await studio.fixProblem(error);
    out.fixAfterOptions = { mode: studio.state.agent.mode, sent: last() };
    await studio.setMode('figures');
    await studio.fixProblem(error);
    out.fixInFigures = { mode: studio.state.agent.mode, sent: last() };

    // Asked for while a reply in another mode is at work: it waits, and says so.
    await studio.setMode('ask');
    s.setAgent({ running: true });
    const before = sent.length;
    const waiting = studio.fixProblem(error);
    await sleep(600);
    out.whileRunning = { mode: studio.state.agent.mode, sentMeanwhile: sent.length - before, notice: notices().at(-1) ?? null };
    s.setAgent({ running: false });
    await waiting;
    out.afterRunning = { mode: studio.state.agent.mode, sent: last() };

    // A TODO on the chapter's first line: its bar, its ▾, and each way.
    await studio.openFile(chapter);
    editor.executeEdits('selftest', [{ range: new monaco.Range(1, 1, 1, 1), text: '// TODO: selftest draw the flow of chapter one\n' }]);
    const todo = { path: chapter, line: 1, text: 'selftest draw the flow of chapter one', kind: 'line-comment' } as const;
    await studio.setMode('options');
    await studio.askTodo(todo);
    out.todoAfterOptions = { mode: studio.state.agent.mode, sent: last() };
    await studio.askTodo(todo, 'discuss');
    out.todoInDiscuss = { mode: studio.state.agent.mode, sent: last() };
    await studio.setMode('write');
    out.menuInWrite = JSON.parse(JSON.stringify(todoMenu(todo)));
    await studio.setMode('figures');
    out.menuInFigures = JSON.parse(JSON.stringify(todoMenu(todo)));
    await studio.setMode('options');
    editor.focus();
    editor.setPosition({ lineNumber: 1, column: 6 });
    await waitFor(() => document.querySelector('.todo-hover'), 3000, 'todo bar').catch(() => null);
    const bar = document.querySelector<HTMLElement>('.todo-hover');
    let recorded: { label?: string; action?: () => void }[] = [];
    menuRecorder.record = (entries) => (recorded = entries as typeof recorded);
    bar?.querySelector<HTMLButtonElement>('.todo-hover-ways')?.click();
    await sleep(100);
    menuRecorder.record = undefined;
    out.todoBar = {
      shown: !!bar,
      ask: bar?.querySelector('.todo-hover-ask')?.getAttribute('title') ?? null,
      ways: recorded.map((e) => e.label),
      snapshot: bar ? await snap('action-modes-todo-bar') : null,
    };
    recorded.find((e) => e.label?.includes('Figures'))?.action?.();
    await waitFor(() => last()?.mode === 'figures', 5000, 'figures way').catch(() => null);
    out.todoWayFigures = { mode: studio.state.agent.mode, sent: last(), barGone: !document.querySelector('.todo-hover') };

    // The chat: a change asked for in another mode than Write is drawn in it (one turn at a time: earlier ones fold).
    const steps: Record<string, unknown> = {};
    for (const mode of ['discuss', 'write'] as const) {
      s.setAgent({ items: [{ kind: 'user', id: `selftest-${mode}`, text: todoPrompt(todo), attachments: [], at: Date.now(), mode }] });
      await sleep(300);
      const el = document.querySelector('.agent-pane .user-action');
      steps[mode] = el && { className: el.className, glyph: el.querySelector('.mode-glyph')?.textContent ?? null, words: el.querySelector('.user-action-words')?.textContent };
    }
    out.steps = steps;

    // The empty chat's starters, from Options: each in its own mode.
    s.setAgent({ items: [] });
    await studio.setMode('options');
    studio.events.emit('show-agent-pane');
    await sleep(300);
    const starters: Record<string, unknown> = {};
    for (const label of ['Explain how this book fits together', 'Outline my next chapter']) {
      await studio.setMode('options');
      const button = [...document.querySelectorAll<HTMLButtonElement>('.starter .suggestion')].find((b) => b.textContent?.includes(label));
      button?.click();
      await waitFor(() => last()?.text.startsWith(label.startsWith('Explain') ? 'Explain' : 'Suggest'), 5000, label).catch(() => null);
      starters[label] = { found: !!button, title: button?.title, mode: studio.state.agent.mode, sent: last() };
    }
    out.starters = starters;
  } finally {
    menuRecorder.record = undefined;
    while (model.getValue().startsWith('// TODO: selftest') && model.canUndo()) await model.undo();
    out.todoUndone = !model.getValue().startsWith('// TODO: selftest');
    studio.send = saved.send;
    s.readSetups = saved.readSetups;
    studio.store.set({ agent: saved.state });
    if (layout) localStorage.setItem('react-resizable-panels:studio-panes', layout);
  }
  return out;
}

/**
 * Report mode (no model unless `live`): Foreword's own counts of the book, a
 * Report reply made up with places in the book, saved in .foreword/reports
 * and shown in its tab (verdict, findings, the numbers chart and table), its
 * steps (a TODO at its place, Figures, Discuss, Run again, caught rather than
 * sent), the chat's card, and the tab with no report. With `live`, a real
 * turn in Report mode on the whole book. Writes the book: scratch copy only.
 */
async function reportChecks(live: boolean) {
  const out: Record<string, unknown> = {};
  const s = studio as any;
  const SID = 'selftest-report';
  const files = () => studio.state.workspace?.files ?? [];
  const ch = (stem: string) => files().find((f) => f.includes(`/${stem}`) && f.endsWith('.typ')) ?? stem;
  const ch18 = ch('ch18_');
  const ch01 = ch('ch01_');
  const ch22 = ch('ch22_');
  // Cards that fade in stay invisible in a window behind others: no animations while it's photographed.
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  const t0 = performance.now();
  const profile = await studio.bookProfile();
  out.profile = {
    ms: Math.round(performance.now() - t0),
    chapters: profile?.chapters.length,
    all: profile?.all.length,
    parts: profile?.parts,
    elements: profile?.elements,
    ch18: profile?.chapters.find((c) => c.path === ch18) && (({ title, number, part, words, sections, code, figures, elements }) => ({ title, number, part, words, sections, code, figures, elements }))(profile.chapters.find((c) => c.path === ch18)!),
    tool: (await handleMcp(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'book_profile', arguments: { chapters: '18', headings: true } } }), studio.toolsHost).then((r) => JSON.parse(r!).result.content[0].text.slice(0, 600)).catch((e) => errorMessage(e))),
  };
  const ch18Before = (await ipc.fsRead(ch18)).text;
  const saved = { mode: studio.state.agent.mode, auto: studio.state.agent.auto, sessionId: studio.state.agent.sessionId, items: studio.state.agent.items, running: studio.state.agent.running };
  const sendIn = s.sendIn;
  const sent: { mode: string; text: string }[] = [];
  s.sendIn = async (mode: string, text: string) => {
    sent.push({ mode, text });
    return true;
  };
  const REPLY = [
    'I counted every chapter with book_profile and read chapters 1, 18 and 22.',
    '',
    '```report',
    'title: How consistent are my chapters?',
    'about: book',
    'verdict: The frame is consistent. What goes inside it drifts.',
    'summary: Every chapter opens with its goals and closes on exercises, but pictures give way to code from Part 4 on.',
    '',
    'working: Every chapter keeps the same frame',
    'why: All 25 open with #chaptergoals and close on 7 to 13 exercises (book_profile).',
    `at: ${ch01}:5 | Chapter 1's goals`,
    `at: ${ch22}:6 | The same in chapter 22`,
    '',
    'not: Chapter 18 talks about a plot it never shows',
    'why: "The scree plot" describes a picture, but the chapter has no figure at all.',
    `at: ${ch18}:319 | "The scree plot", with no plot`,
    'next: Draw the scree plot in chapter 18 | figures',
    '',
    'not: Pictures give way to code',
    'why: Part 1 averages 6.8 figures a chapter and Part 5 2.5, while its code blocks go from 11 to 32.',
    '',
    'change: Give chapter 18 the pictures it describes',
    'why: It is the only chapter with no figure.',
    `at: ${ch18}:319`,
    'next: Should chapter 18 have its plots, or lose the words? | discuss',
    '',
    'read: Counted all 25 chapters; read chapters 1, 18 and 22 whole.',
    '```',
  ].join('\n');
  try {
    studio.store.set((st) => ({
      agent: { ...st.agent, sessionId: SID, running: true, mode: 'report', auto: false, items: [{ kind: 'user', id: 'u1', text: 'How consistent are my chapters?', attachments: [], at: Date.now() - 60000, mode: 'report', by: { assistant: 'claude', model: 'Sonnet 4.6', effort: null } }], attachments: [], queued: [] },
    }));
    await sleep(400);
    out.writing = { card: document.querySelector('.report-card')?.textContent };
    s.onAgentEvent({ type: 'text-ended', sessionId: SID, messageId: 'm1', ordinal: 0, text: REPLY });
    studio.store.set((st) => ({ agent: { ...st.agent, running: false } }));
    const toasts: string[] = [];
    const offToast = studio.store.subscribe(() => {
      const t = studio.state.toast;
      if (t && !toasts.includes(t.text)) toasts.push(t.text);
    });
    await waitFor(() => (studio.state.agent.items.find((i) => i.id === 'm1:0') as any)?.report, 10000, 'report saved').catch(() => null);
    out.afterReply = { saved: (studio.state.agent.items.find((i) => i.id === 'm1:0') as any)?.report ?? null, viewTab: studio.state.viewTab, files: files().filter((f) => f.startsWith('.foreword/reports')) };
    await waitFor(() => studio.state.viewTab === 'view:report' && studio.state.reportTab.report, 10000, 'report tab').finally(() => {
      offToast();
      out.toasts = toasts;
    });
    await sleep(600);
    const path = studio.state.reportTab.path!;
    const text = (await ipc.fsRead(path)).text;
    out.saved = {
      path,
      inFiles: files().includes(path),
      item: (studio.state.agent.items.find((i) => i.id === 'm1:0') as any)?.report,
      head: text.split('\n').slice(0, 9),
      numbersRows: (text.match(/^\| \d+ \| /gm) ?? []).length,
    };
    const q = (sel: string) => [...document.querySelectorAll(sel)].map((e) => e.textContent?.trim());
    out.tab = {
      name: q('.tabs .tab.active .tab-name'),
      title: q('.report-doc h1'),
      verdict: q('.report-verdict'),
      sections: q('.report-section h2'),
      findings: q('.finding-title'),
      places: q('.finding-place'),
      steps: q('.finding-step'),
      bars: document.querySelectorAll('.report-bar').length,
      parts: q('.report-part-name'),
      metrics: q('.report-metric'),
      readout: q('.report-readout'),
    };
    out.card = { title: q('.report-card-title'), found: q('.report-card-found'), open: q('.report-open'), file: q('.report-card-file') };
    out.snapshot = await snap('report-tab');
    const scroller = document.querySelector<HTMLElement>('.report-scroll');
    const numbers = document.querySelector<HTMLElement>('.report-numbers');
    if (scroller && numbers) scroller.scrollTop = numbers.offsetTop - 20;
    // The figures, per chapter: chapter 18's bar is empty.
    [...document.querySelectorAll<HTMLButtonElement>('.report-metric')].find((b) => b.textContent === 'Figures')?.click();
    await sleep(400);
    const bars = [...document.querySelectorAll<HTMLElement>('.report-bar-fill')].map((e) => e.style.height);
    out.figures = { metric: studio.state.reportTab.metric, ch18: bars[17], caption: q('.report-chart-caption') };
    document.querySelectorAll<HTMLElement>('.report-bar')[17]?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    document.querySelectorAll<HTMLElement>('.report-bar')[17]?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    await sleep(300);
    out.figures = { ...(out.figures as object), readout: q('.report-readout') };
    out.snapshotNumbers = await snap('report-numbers');
    [...document.querySelectorAll<HTMLButtonElement>('.report-numbers .kind-switch button')].find((b) => b.textContent === 'Table')?.click();
    await sleep(300);
    out.table = { rows: document.querySelectorAll('.report-table tbody tr').length, head: q('.report-table thead th').slice(0, 6), median: q('.report-median-row th') };
    out.snapshotTable = await snap('report-table');
    [...document.querySelectorAll<HTMLButtonElement>('.report-numbers .kind-switch button')].find((b) => b.textContent === 'Chart')?.click();

    // The steps: a TODO at the place, Figures and Discuss with the finding, Run again.
    const step = (words: string) => [...document.querySelectorAll<HTMLButtonElement>('.finding-step')].find((b) => b.textContent?.includes(words));
    step('Add as TODO')?.click();
    let after: string[] = [];
    for (let i = 0; i < 25; i++) {
      await sleep(200);
      const now = studio.docs?.get(ch18)?.model.getValue() ?? (await ipc.fsRead(ch18)).text;
      after = now.split('\n');
      if (now !== ch18Before) break;
    }
    out.todo = { line319: after[318], line320: after[319] };
    step('Draw the scree plot')?.click();
    await sleep(200);
    step('Should chapter 18')?.click();
    await sleep(200);
    (document.querySelector('.report-again') as HTMLButtonElement | null)?.click();
    await sleep(200);
    out.sent = sent.map((x) => ({ mode: x.mode, text: x.text.slice(0, 220) }));
    // A place opens its file at its line.
    [...document.querySelectorAll<HTMLButtonElement>('.finding-place')].find((b) => b.textContent?.includes('319'))?.click();
    await sleep(600);
    out.place = { active: studio.state.active, line: studio.editor?.getPosition()?.lineNumber, viewTab: studio.state.viewTab };

    // The tab with no report: the book by the numbers now, and questions to ask.
    await studio.openReport(null);
    await waitFor(() => document.querySelector('.report-none'), 5000, 'no report').catch(() => null);
    await sleep(400);
    out.none = { title: q('.report-doc h1'), starters: q('.report-starter'), bars: document.querySelectorAll('.report-bar').length, pick: q('.report-tab-pick-name') };
    out.snapshotNone = await snap('report-none');
    // In the dark.
    await studio.openReport(path);
    await sleep(500);
    await setAppTheme('dark');
    await sleep(500);
    out.snapshotDark = await snap('report-tab-dark');
    await setAppTheme(null);
    await sleep(300);
  } finally {
    s.sendIn = sendIn;
    still.remove();
    if (studio.docs?.get(ch18)) studio.docs.get(ch18)!.model.setValue(ch18Before);
    await ipc.fsWrite(ch18, ch18Before, await ipc.fsHash(ch18));
    if (studio.docs?.get(ch18)) await studio.docs.reload(ch18);
    studio.store.set((st) => ({ agent: { ...st.agent, ...saved } }));
  }

  if (live) {
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
    studio.newSession();
    await studio.setMode('report');
    const started = Date.now();
    await studio.send('How consistent are my chapters? Do they use similar numbers of code blocks and figures, and do they have a similar structure?');
    // It may ask to read every chapter first: not here.
    await sleep(1000);
    await waitFor(() => !studio.state.agent.running, 300_000, 'first reply');
    (document.querySelector('.read-choice .report-skim') as HTMLButtonElement | null)?.click();
    await sleep(1000);
    await waitFor(() => !studio.state.agent.running, 900000, 'live report').catch(() => {});
    await sleep(1500);
    const items = studio.state.agent.items;
    const reply = [...items].reverse().find((i) => i.kind === 'assistant' && /```report/.test((i as any).text)) as any;
    out.live = {
      seconds: Math.round((Date.now() - started) / 1000),
      model: studio.state.agent.model,
      tools: items.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} ${(i as any).summary} → ${(i as any).status}`),
      saved: reply?.report ?? null,
      tab: studio.state.viewTab,
      report: studio.state.reportTab.report && (({ title, verdict, findings, read, about }) => ({ title, verdict, about, read, findings: findings.map((f) => `${f.kind}: ${f.title} [${f.at.map((p) => p.place).join(', ')}] → ${f.next.map((n) => `${n.text} (${n.to})`).join('; ')}`) }))(studio.state.reportTab.report),
      text: reply ? null : ((items.filter((i) => i.kind === 'assistant').pop() as any)?.text ?? '').slice(0, 1500),
    };
    out.snapshotLive = await snap('report-live');
  }
  return out;
}

/**
 * A whole-book report's read, chapter by chapter (no model: the assistant's
 * conversations are stood in for, each chapter's with notes, the report's
 * with a report): the read's card, the notes going with the message, the
 * notes saved beside the report, the reading conversations kept out of the
 * Tasks view, Stop (nothing sent) and Write it now (a report from what's
 * read). Writes the book's .foreword: scratch copy only.
 */
async function reportReadChecks() {
  const out: Record<string, unknown> = {};
  const s = studio as any;
  const agent = s.agent;
  if (!agent || studio.state.agent.status !== 'ready') return { skipped: 'no assistant running' };
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  const methods = ['createSession', 'send', 'setInstructions', 'removeInstructions', 'setPermissions', 'cancel', 'efforts', 'replyPermission', 'cancelForm'] as const;
  const orig = Object.fromEntries(methods.map((m) => [m, agent[m]]));
  const saved = { mode: studio.state.agent.mode, auto: studio.state.agent.auto };
  let n = 0;
  const created: string[] = [];
  const sent: { id: string; text: string; context: any[] }[] = [];
  const cancelled: string[] = [];
  const REPORT = '```report\ntitle: How consistent are my chapters?\nabout: book\nverdict: Read every chapter: the frame holds.\nworking: Same frame\nwhy: All chapters open with goals.\nread: Foreword read every chapter for me.\n```';
  agent.createSession = async () => {
    const id = `selftest-read-${++n}`;
    created.push(id);
    return id;
  };
  for (const m of ['setInstructions', 'removeInstructions', 'setPermissions', 'replyPermission', 'cancelForm'] as const) agent[m] = async () => {};
  agent.efforts = async () => null;
  agent.cancel = async (id: string) => {
    cancelled.push(id);
    setTimeout(() => s.onAgentEvent({ type: 'turn-finished', sessionId: id, outcome: 'stopped' }), 10);
  };
  agent.send = async (id: string, text: string, context: any[]) => {
    sent.push({ id, text, context });
    // Each reply its own message, as an assistant's are.
    const messageId = `m-${id}-${sent.length}`;
    const main = id === studio.state.agent.sessionId;
    const path = /\(([^)]+\.typ)\) whole/.exec(text)?.[1] ?? '';
    if (!main && path)
      setTimeout(() => {
        if (cancelled.includes(id)) return;
        s.onAgentEvent({ type: 'tool-started', sessionId: id, callId: `r-${id}`, name: 'read' });
        s.onAgentEvent({ type: 'tool-called', sessionId: id, callId: `r-${id}`, input: { path } });
        s.onAgentEvent({ type: 'tool-succeeded', sessionId: id, callId: `r-${id}`, output: Array.from({ length: 200 }, (_, i) => `${i + 1}: line`).join('\n') });
        s.onAgentEvent({ type: 'text-delta', sessionId: id, messageId, ordinal: 0, delta: 'Here' });
      }, 60);
    setTimeout(
      () => {
        if (cancelled.includes(id)) return;
        s.onAgentEvent({ type: 'turn-started', sessionId: id });
        // The assistant judges what the question takes: here, all but the chapter 3 one take the whole book, until the author has answered.
        const asks = main && !/every chapter|chapter 3/.test(text);
        const body = asks ? '```wholebook\nwhy: It rests on the text of every chapter.\n```' : main ? REPORT : `Here are the notes.\n\n\`\`\`notes\nholds: what ${path} holds\nnot: something thin | ${path}:5\n\`\`\``;
        s.onAgentEvent({ type: 'text-ended', sessionId: id, messageId, ordinal: 0, text: body });
        s.onAgentEvent({ type: 'turn-finished', sessionId: id, outcome: 'succeeded' });
      },
      main ? 300 : 500 + (n % 3) * 150,
    );
    return null;
  };
  const q = (sel: string) => [...document.querySelectorAll(sel)].map((e) => e.textContent?.trim());
  // A question the assistant asks to read the whole book for, and the author's answer on its card.
  const askThen = async (question: string, button: '.report-open' | '.report-skim') => {
    await studio.send(question);
    await waitFor(() => document.querySelector('.read-choice .report-open') && !studio.state.agent.running, 10000, 'the card that asks');
    await waitFor(() => /all \d+ chapters/.test(document.querySelector('.read-choice .report-open')?.textContent ?? ''), 10000, 'how many chapters');
    await sleep(350);
    return () => (document.querySelector(`.read-choice ${button}`) as HTMLButtonElement).click();
  };
  const idle = () => waitFor(() => !studio.state.agent.running, 15000, 'the turn to end');
  try {
    // Asked first: nothing is read until the author says so.
    studio.newSession();
    await studio.setMode('report');
    const yes = await askThen('How consistent are my chapters?', '.report-open');
    out.asks = { reading: studio.state.agent.reading, sessions: created.length, title: q('.read-choice .report-card-title'), why: q('.read-choice .report-card-verdict'), note: q('.read-choice .report-card-note'), buttons: q('.read-choice .report-card-ways button'), reportCards: document.querySelectorAll('.report-card').length };
    out.snapshotAsks = await snap('report-asks');
    // The whole read.
    yes();
    await waitFor(() => document.querySelector('.reading-card') && (studio.state.agent.reading?.chapters.filter((c) => c.state === 'done').length ?? 0) >= 5, 10000, 'reading card');
    await sleep(350);
    out.reading = {
      title: q('.reading-card .report-card-title'),
      chips: document.querySelectorAll('.reading-chip').length,
      read: document.querySelectorAll('.reading-chip.done').length,
      writing: document.querySelectorAll('.reading-chip.writing').length,
      fill: [...document.querySelectorAll<HTMLElement>('.reading-chip.reading')].map((e) => e.style.getPropertyValue('--p')),
      chipTitles: [...document.querySelectorAll<HTMLElement>('.reading-chip')].slice(0, 9).map((e) => e.title),
      bar: document.querySelector('.reading-bar')?.getAttribute('aria-valuenow'),
      clock: q('.reading-clock'),
      note: q('.reading-card .report-card-note'),
      reader: studio.state.agent.reading?.reader,
      writer: studio.state.agent.reading?.writer,
      activity: studio.state.agent.activity?.label,
      skim: q('.report-skim'),
    };
    out.snapshotReading = await snap('report-reading');
    await waitFor(() => studio.state.viewTab === 'view:report' && studio.state.reportTab.report, 15000, 'report');
    await sleep(400);
    const mainId = studio.state.agent.sessionId!;
    const main = sent.filter((x) => x.id === mainId).pop();
    const reminder = (main?.context ?? []).map((c) => c.reminder).find((r: string | undefined) => r?.startsWith('(Foreword, the chapter-by-chapter read'));
    const user = studio.state.agent.items.findLast((i) => i.kind === 'user') as any;
    const report = studio.state.reportTab.report!;
    const record = (s.taskRecords() as any[]).find((r) => r.id === studio.state.agent.taskId);
    out.whole = {
      sessions: created.length,
      workers: sent.filter((x) => x.id !== mainId).length,
      firstWorker: sent.find((x) => x.id !== mainId)?.text.slice(0, 160),
      record: q('.mode-choice-record'),
      choice: studio.state.agent.items.flatMap((i) => (i.kind === 'assistant' && i.readChoice ? [i.readChoice] : [])),
      reminder: reminder?.slice(0, 300),
      notesSent: (reminder?.match(/<chapter-notes /g) ?? []).length,
      userRead: user?.read,
      notesFile: report.notes,
      notesHead: report.notes ? (await ipc.fsRead(report.notes)).text.split('\n').slice(0, 8) : null,
      inFiles: !!report.notes && (studio.state.workspace?.files ?? []).includes(report.notes),
      listedAsReport: studio.state.reportTab.reports.map((r) => r.path),
      helpers: record?.helpers?.length,
      tasksWithReadIds: studio.state.agent.tasks.filter((t) => created.includes(t.sessionId ?? '') && t.sessionId !== mainId).length,
      howItGotHere: q('.report-read .report-quiet'),
      folded: q('.report-steps-toggle'),
    };
    out.snapshotNotes = await snap('report-read-tab');

    // Stop: nothing is sent.
    studio.newSession();
    await studio.setMode('report');
    const yesStop = await askThen('Look through my table of contents and the chapter layout: what should change?', '.report-open');
    const before = sent.length;
    yesStop();
    await waitFor(() => (studio.state.agent.reading?.chapters.filter((c) => c.state === 'done').length ?? 0) >= 4, 10000, 'some read');
    await studio.cancel();
    await idle();
    await sleep(300);
    const mainStop = studio.state.agent.sessionId;
    out.stop = {
      sentToMain: sent.slice(before).some((x) => x.id === mainStop),
      running: studio.state.agent.running,
      reading: studio.state.agent.reading,
      notice: (studio.state.agent.items.filter((i) => i.kind === 'notice').pop() as any)?.text,
      cancelledWorkers: cancelled.length,
    };

    // Write it now: the report from what's read so far.
    studio.newSession();
    await studio.setMode('report');
    const yesSkim = await askThen('What are the strengths and weaknesses of the book?', '.report-open');
    const before2 = sent.length;
    yesSkim();
    await waitFor(() => (studio.state.agent.reading?.chapters.filter((c) => c.state === 'done').length ?? 0) >= 6, 10000, 'some read');
    (document.querySelector('.reading-card .report-skim') as HTMLButtonElement | null)?.click();
    await idle();
    await sleep(300);
    const mainSkim = studio.state.agent.sessionId;
    const skimMain = sent.slice(before2).find((x) => x.id === mainSkim);
    const skimNote = (skimMain?.context ?? []).map((c) => c.reminder).find((r: string | undefined) => r?.startsWith('(Foreword, the chapter-by-chapter read'));
    out.skim = { sent: !!skimMain, cut: /cut short, so skim those/.test(skimNote ?? ''), notes: (skimNote?.match(/<chapter-notes /g) ?? []).length, userRead: (studio.state.agent.items.findLast((i) => i.kind === 'user') as any)?.read };

    // Try again after it: the same notes go, and nothing is read twice.
    const before4 = created.length;
    const from4 = sent.length;
    await studio.tryAgain(studio.state.agent.items.findLast((i) => i.kind === 'user')!.id);
    await idle();
    out.again = { sessions: created.length - before4, notes: (JSON.stringify(sent[from4]?.context ?? []).match(/<chapter-notes /g) ?? []).length };

    // Write it without: no reading, and the question's report is written.
    studio.newSession();
    await studio.setMode('report');
    const no = await askThen('How consistent are my chapters?', '.report-skim');
    const before5 = created.length;
    const from5 = sent.length;
    no();
    await sleep(100);
    await idle();
    await sleep(350);
    out.without = { sessions: created.length - before5, text: sent[from5]?.text, notes: JSON.stringify(sent[from5]?.context ?? []).includes('<chapter-notes '), record: q('.mode-choice-record'), report: document.querySelectorAll('.report-card-ways .report-open').length };

    // A question the assistant takes to be about one chapter isn't read chapter by chapter, and isn't asked about.
    studio.newSession();
    await studio.setMode('report');
    const before3 = created.length;
    await studio.send("What's working in chapter 3, and what isn't?");
    await sleep(800);
    out.oneChapter = { sessions: created.length - before3, asked: document.querySelectorAll('.read-choice').length };
  } finally {
    for (const m of methods) agent[m] = orig[m];
    still.remove();
    studio.newSession();
    if (saved.auto) await studio.setMode('auto');
    else await studio.setMode(saved.mode);
  }
  return out;
}

/**
 * A whole-book report with a real assistant, as set up by default: the
 * conversation on its usual model, each chapter read by the faster one at low
 * effort in a conversation of its own, the report written at high effort for
 * that turn only; the notes, the report, and the reading conversations kept
 * out of the Tasks view. Scratch copy only.
 */
async function reportReadLive() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  const settings = { reportReadModel: studio.state.settings.reportReadModel, reportReadEffort: studio.state.settings.reportReadEffort, reportWriteEffort: studio.state.settings.reportWriteEffort };
  studio.updateSettings({ reportReadModel: 'fast', reportReadEffort: 'low', reportWriteEffort: 'high' });
  const agent = (studio as any).agent;
  const switchEffort = agent.switchEffort;
  const switches: string[] = [];
  agent.switchEffort = async (id: string, model: { id: string }, effort: string) => {
    switches.push(`${model.id} → ${effort}`);
    return switchEffort.call(agent, id, model, effort);
  };
  const created: string[] = [];
  const createSession = agent.createSession;
  agent.createSession = async (model: { id: string } | null, opts: { effort?: string | null }) => {
    created.push(`${model?.id ?? '-'} @ ${opts?.effort ?? '-'}`);
    return createSession.call(agent, model, opts);
  };
  out.before = { model: studio.state.agent.model, effort: studio.state.agent.effort, efforts: studio.state.agent.efforts.map((e) => e.value), reader: await studio.chapterReader(), writer: studio.reportWriteEffort() };
  studio.newSession();
  await studio.setMode('report');
  const started = Date.now();
  let peak = 0;
  let firstNotes = 0;
  const seen: string[] = [];
  const watch = window.setInterval(() => {
    const r = studio.state.agent.reading;
    if (!r) return;
    const t = document.querySelector('.reading-card .report-card-title')?.textContent;
    if (t && seen[seen.length - 1] !== t) seen.push(t);
    peak = Math.max(peak, r.chapters.filter((c) => c.state === 'reading').length);
    if (!firstNotes && r.chapters.some((c) => c.state === 'done')) firstNotes = Date.now() - started;
  }, 500);
  try {
    await studio.send('How consistent are my chapters? Do they use similar numbers of code blocks and figures, and do they have a similar structure?');
    await waitFor(() => document.querySelector('.read-choice .report-open') && !studio.state.agent.running, 300_000, 'asks to read the whole book');
    out.asked = { created: [...created], title: document.querySelector('.read-choice .report-card-title')?.textContent };
    (document.querySelector('.read-choice .report-open') as HTMLButtonElement).click();
    await sleep(1000);
    await waitFor(() => !studio.state.agent.running, 1_500_000, 'live read').catch(() => {});
    await sleep(2500);
  } finally {
    window.clearInterval(watch);
  }
  const items = studio.state.agent.items;
  const user = items.findLast((i) => i.kind === 'user') as any;
  const reply = [...items].reverse().find((i) => i.kind === 'assistant' && /```report/.test((i as any).text)) as any;
  const report = studio.state.reportTab.report;
  const notes = report?.notes ? (await ipc.fsRead(report.notes).catch(() => ({ text: '' }))).text : '';
  await studio.loadTasks();
  const record = ((studio as any).taskRecords() as any[]).find((r) => r.id === studio.state.agent.taskId);
  out.result = {
    seconds: Math.round((Date.now() - started) / 1000),
    firstNotesSeconds: Math.round(firstNotes / 1000),
    peakAtOnce: peak,
    cardTitles: seen.filter((_, i) => i % 3 === 0 || i === seen.length - 1).slice(0, 40),
    model: studio.state.agent.model,
    read: user?.read,
    saved: reply?.report ?? null,
    notesFile: report?.notes ?? null,
    notesChapters: (notes.match(/^## /gm) ?? []).length,
    notRead: (notes.match(/_Not read\._/g) ?? []).length,
    notesSample: notes.split('\n## ').slice(1, 3).map((x) => x.slice(0, 700)),
    helpers: record?.helpers?.length ?? 0,
    helperTasks: studio.state.agent.tasks.filter((t) => (record?.helpers ?? []).includes(t.sessionId)).length,
    tools: items.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} → ${(i as any).status}`),
    report: report && { title: report.title, verdict: report.verdict, read: report.read, findings: report.findings.map((f) => `${f.kind}: ${f.title} [${f.at.map((p) => p.place).join(', ')}]`) },
    text: reply ? null : ((items.filter((i) => i.kind === 'assistant').pop() as any)?.text ?? '').slice(0, 1200),
    notices: items.filter((i) => i.kind === 'notice').map((i) => (i as any).text),
  };
  out.snapshot = await snap('report-read-live');
  agent.switchEffort = switchEffort;
  agent.createSession = createSession;
  out.effort = { switches, created: [...new Set(created)], after: studio.state.agent.effort };
  studio.updateSettings(settings);
  return out;
}

async function snap(name: string, target: 'main' | 'preview' = 'main') {
  try {
    return await ipc.previewSnapshot(name, target);
  } catch (e) {
    return errorMessage(e);
  }
}

/**
 * How the assistant talks (Settings ▸ Assistant ▸ How it talks with you, and
 * the book's AGENT_STYLE.md): the dropdown changes the setting and the
 * conversation's instructions; the file is made from its template, says
 * nothing until written in, then is followed. With a live agent, a turn
 * follows the file. Writes AGENT_STYLE.md: scratch book only.
 */
async function agentStyleChecks(live: boolean) {
  const out: Record<string, unknown> = {};
  const saved = { agentStyle: studio.state.settings.agentStyle, assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const entries = () => Object.fromEntries((studio as any).instructionEntries() as [string, string][]);
  const style = document.createElement('style');
  style.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(style);
  try {
    studio.updateSettings({ agentStyle: 'balanced' }, { write: false });
    if (live) {
      studio.updateSettings({ assistant: 'claude', permissions: PRESETS.ask.permissions }, { write: false });
      await sleep(500);
      await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
      out.agent = { status: studio.state.agent.status, model: studio.state.agent.model };
    }
    out.balancedEntry = 'agent-style' in entries();

    studio.openSettings('assistant');
    await sleep(600);
    const select = () => document.querySelector<HTMLSelectElement>('#agent-style');
    const section = () => select()?.closest('.settings-section') as HTMLElement | null;
    out.settings = {
      heading: section()?.querySelector('h2')?.textContent,
      options: [...(select()?.options ?? [])].map((o) => `${o.value}:${o.textContent}`),
      value: select()?.value,
      help: [...(section()?.querySelectorAll('.settings-help') ?? [])].map((p) => p.textContent),
      fileLink: section()?.querySelector('button.link')?.textContent,
      width: Math.round(select()?.getBoundingClientRect().width ?? 0),
    };
    section()?.scrollIntoView({ block: 'center' });
    await sleep(300);
    out.snapBalanced = await snap('agentstyle-settings-balanced');

    // Choose Concise in the dropdown, as the author would.
    const sel = select()!;
    sel.value = 'concise';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(400);
    out.afterPick = {
      setting: studio.state.settings.agentStyle,
      value: select()?.value,
      detail: section()?.querySelector('.settings-field .settings-help')?.textContent,
      entry: (entries()['agent-style'] ?? '').split('\n').filter((l) => l.startsWith('#')),
      keys: Object.keys(entries()),
    };
    out.snapConcise = await snap('agentstyle-settings-concise');

    // The book's page says where the file is, and that there's none yet.
    studio.closeSettings();
    await sleep(250);
    studio.openSettings('book-assistant');
    await sleep(600);
    const bookSection = [...document.querySelectorAll('.settings-section')].find((s) => s.querySelector('h2')?.textContent?.startsWith('How it talks')) as HTMLElement | undefined;
    out.bookPage = { text: bookSection?.querySelector('.settings-help')?.textContent, link: bookSection?.querySelector('button.link')?.textContent };
    out.snapBook = await snap('agentstyle-book-page');

    // "Write one": the template, opened, saying nothing yet.
    (bookSection?.querySelector('button.link') as HTMLButtonElement | null)?.click();
    await waitFor(() => studio.state.active === 'AGENT_STYLE.md', 5000, 'AGENT_STYLE.md open').catch(() => {});
    await sleep(300);
    out.created = {
      settingsOpen: studio.state.settingsOpen,
      active: studio.state.active,
      file: studio.state.agentStyleFile,
      firstLine: studio.editor?.getModel()?.getLineContent(1),
      entryNamesFile: (entries()['agent-style'] ?? '').includes('AGENT_STYLE.md'),
    };

    // Written in: followed, and the conversation is told.
    const cur = await ipc.fsRead('AGENT_STYLE.md');
    await ipc.fsWrite('AGENT_STYLE.md', `${cur.text}- Begin every reply with the word "Ahoy", then a comma.\n`, cur.hash);
    await waitFor(() => studio.state.agentStyleFile.says, 8000, 'file says').catch(() => {});
    await studio.reloadFromDisk('AGENT_STYLE.md').catch(() => {});
    out.written = { file: studio.state.agentStyleFile, entry: (entries()['agent-style'] ?? '').split('\n').filter((l) => l.startsWith('#') || l.includes('Ahoy')) };

    if (live && studio.state.agent.status === 'ready') {
      studio.newSession();
      await sleep(300);
      const reply = await askAgent('Without using any tools: in one sentence, what is a semicolon for?');
      const sid = studio.state.agent.sessionId!;
      const user = studio.state.agent.items.find((i) => i.kind === 'user') as { text: string } | undefined;
      out.turn = {
        reply,
        ahoy: /^\W*ahoy/i.test(reply),
        words: reply.split(/\s+/).filter(Boolean).length,
        keys: (await studio.agent!.getInstructions(sid)).map((e) => e.key),
        userShows: user?.text,
      };
      // Back to Balanced mid-conversation: said in the chat, and the instructions keep only the file.
      studio.updateSettings({ agentStyle: 'balanced' }, { write: false });
      await sleep(500);
      const notices = studio.state.agent.items.filter((i) => i.kind === 'notice').map((i) => (i as { text: string }).text);
      const now = (await studio.agent!.getInstructions(sid)).find((e) => e.key === 'agent-style')?.value as string | undefined;
      out.switched = { notice: notices[notices.length - 1], hasConcise: !!now?.includes('## Concise'), hasFile: !!now?.includes('Ahoy') };
      out.snapChat = await snap('agentstyle-chat');
    }

    // Emptied again: nothing for the assistant from the file.
    const again = await ipc.fsRead('AGENT_STYLE.md');
    await ipc.fsWrite('AGENT_STYLE.md', again.text.replace(/- Begin every reply[^\n]*\n/, ''), again.hash);
    await waitFor(() => !studio.state.agentStyleFile.says, 8000, 'file empty').catch(() => {});
    studio.updateSettings({ agentStyle: 'balanced' }, { write: false });
    await sleep(300);
    out.emptied = { file: studio.state.agentStyleFile, entry: 'agent-style' in entries() };
  } catch (e) {
    out.error = errorMessage(e);
  } finally {
    studio.closeSettings();
    studio.updateSettings(saved, { write: false });
    style.remove();
  }
  return out;
}

/**
 * New-book journey: dialog with a custom page size, create a novel, add
 * chapters (directly and through the prompt dialog). Works next to the
 * scratch book, then reopens it.
 */
async function journeyChecks() {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  const stamp = Date.now().toString(36);

  studio.openNewBook();
  await sleep(400);
  const sizeSelect = document.querySelector<HTMLSelectElement>('.new-book select[aria-label="Page size"]');
  out.sizeOptions = [...(sizeSelect?.options ?? [])].map((o) => o.textContent);
  if (sizeSelect) {
    sizeSelect.value = '-1';
    sizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await sleep(300);
  out.customFields = document.querySelectorAll('.custom-size input').length;
  out.snapshotDialog = await snap('journey-dialog');
  studio.closeNewBook();

  await studio.createBook('novel', { title: `Journey ${stamp}`, author: 'Ada Example', size: { width: '5.5in', height: '8.5in' } }, parent);
  await waitFor(() => studio.state.compile.status === 'ok', 60000, 'compile').catch(() => {});
  const pagesBefore = studio.state.compile.pages;
  const main0 = (await ipc.fsRead('main.typ')).text;
  out.size = /width: 5\.5in, height: 8\.5in/.test(main0);

  const added = await studio.addChapter('The Storm’s *Eye* #2');
  await sleep(1500);
  const main1 = (await ipc.fsRead('main.typ')).text;
  out.addChapter = {
    path: added,
    text: added ? (await ipc.fsRead(added)).text : null,
    includes: main1.split('\n').filter((l) => l.startsWith('#include')),
    mainDirty: !!studio.state.dirty['main.typ'],
    active: studio.state.active,
  };

  // Through the prompt dialog, as the menu and the + button do.
  const pending = studio.newChapter();
  await sleep(300);
  const input = document.querySelector<HTMLInputElement>('.prompt input');
  out.promptShown = !!input;
  if (input) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, 'Morning After');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(100);
    out.snapshotPrompt = await snap('journey-prompt');
    document.querySelector<HTMLFormElement>('.prompt')?.requestSubmit();
  }
  await pending;
  await waitFor(() => studio.state.compile.status === 'ok' && (studio.state.compile.pages ?? 0) > (pagesBefore ?? 0), 30000, 'pages').catch(() => {});
  await sleep(1000);
  out.afterPrompt = {
    files: studio.state.workspace?.files.filter((f) => f.startsWith('chapters/')),
    includes: (await ipc.fsRead('main.typ')).text.split('\n').filter((l) => l.startsWith('#include')),
    errors: studio.state.problems.errors,
    pages: { before: pagesBefore, after: studio.state.compile.pages },
  };
  out.snapshotPreview = await snap('journey-preview', 'preview');
  out.book = studio.state.workspace?.root;
  await studio.openWorkspace(original);
  return out;
}

/**
 * The assistant's reads in the editor: a read tool call (through the same
 * event path as a real one), its marks and the chat row's lines, marks
 * following the text, a new conversation clearing them, and (with the agent)
 * a real read whose conversation is switched away from and back to. Works
 * next to the scratch book, then reopens it.
 */
async function aiReadChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  await studio.createBook('novel', { title: `Reads ${Date.now().toString(36)}`, author: 'Ada Example' }, parent);
  await waitFor(() => studio.state.workspace?.root !== original, 30000, 'book');
  const file = 'chapters/01-chapter-one.typ';
  // The editor is remounted for the new book.
  await waitFor(() => studio.editor, 15000, 'editor');
  await studio.openFile(file);
  await waitFor(() => studio.editor?.getModel(), 15000, 'model');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  // Marks are painted on the file in view.
  const reads = async () => {
    if (studio.state.active !== file) await studio.openFile(file);
    await sleep(400);
    return (studio.editor?.getModel()?.getAllDecorations() ?? [])
      .filter((d) => d.options.linesDecorationsClassName === 'ai-read-line')
      .map((d) => `${d.range.startLineNumber}-${d.range.endLineNumber}`);
  };
  const lines = model.getValue().split('\n');
  const numbered = (from: number, to: number) => lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join('\n');

  // A read of lines 8–13, as OpenCode reports it.
  const emit = (e: Record<string, unknown>) => (studio as unknown as { onAgentEvent(e: unknown): void }).onAgentEvent({ sessionId: studio.state.agent.sessionId, ...e });
  emit({ type: 'tool-started', callId: 'selftest-read', name: 'read' });
  emit({ type: 'tool-called', callId: 'selftest-read', input: { path: file, offset: 8, limit: 6 } });
  emit({ type: 'tool-succeeded', callId: 'selftest-read', output: `Read file ${file}, lines 8-13\n${numbered(8, 13)}` });
  await sleep(400);
  const item = studio.state.agent.items.find((i) => i.id === 'selftest-read');
  out.chatRow = item?.kind === 'tool' ? { summary: item.summary, read: item.read } : null;
  out.marks = await reads();
  out.snapshot = await snap('aireads-marks');

  // Lines added above: the read moves with its text.
  editor.executeEdits('selftest', [{ range: new monaco.Range(1, 1, 1, 1), text: '// one\n// two\n' }]);
  out.afterInsert = await reads();
  editor.trigger('selftest', 'undo', null);
  await sleep(400);

  // The chat row opens the file with those lines selected.
  await studio.openFile('main.typ');
  (document.querySelector('.tool button.tool-label') as HTMLButtonElement | null)?.click();
  await sleep(600);
  const sel = studio.editor?.getSelection();
  out.clicked = { active: studio.state.active, selection: sel && `${sel.startLineNumber}-${sel.endLineNumber}` };

  studio.newSession();
  await sleep(300);
  out.afterNewConversation = await reads();

  if (withAgent) {
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
    await studio.setMode('discuss');
    studio.newSession();
    const reply = await askAgent(`Read ${file} and tell me, in one sentence, what the chapter's heading is. Don't change anything.`);
    await studio.setMode('write');
    await sleep(500);
    const session = studio.state.agent.sessionId;
    const rows = studio.state.agent.items.filter((i) => i.kind === 'tool' && i.read).map((i) => (i.kind === 'tool' ? i.summary : ''));
    out.agent = { reply: reply.slice(0, 160), rows, marks: await reads() };
    out.snapshotAgent = await snap('aireads-agent');
    // Away to a new conversation and back: the reads come back from the transcript.
    studio.newSession();
    await sleep(300);
    const away = await reads();
    if (session) await studio.switchTask(session);
    out.switchedBack = { away, back: await reads(), rows: studio.state.agent.items.filter((i) => i.kind === 'tool' && i.read).length };
  }
  await studio.openWorkspace(original);
  return out;
}

/**
 * The assistant's changes in the editor: a fresh novel, a change recorded as
 * an agent version (as after a turn), the marks and their hover, marks
 * following the text and leaving lines the author rewrote, the context menu,
 * "What changed" from a mark, the file's own history, and (with the agent)
 * one real turn. Works next to the scratch book, then reopens it.
 */
async function aiEditChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  const hs = () => studio.state.history;
  await studio.createBook('novel', { title: `Marks ${Date.now().toString(36)}`, author: 'Ada Example' }, parent);
  await waitFor(() => studio.state.workspace?.root !== original && hs().status === 'ready' && hs().versions.length > 0, 30000, 'history');
  const file = 'chapters/01-chapter-one.typ';
  // The editor is remounted for the new book.
  await waitFor(() => studio.editor, 15000, 'editor');
  await studio.openFile(file);
  await waitFor(() => studio.editor?.getModel(), 15000, 'model');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const marks = () =>
    model
      .getAllDecorations()
      .filter((d) => /ai-edit/.test(d.options.linesDecorationsClassName ?? ''))
      .map((d) => ({
        lines: `${d.range.startLineNumber}-${d.range.endLineNumber}`,
        kind: d.options.linesDecorationsClassName,
        hover: [d.options.lineNumberHoverMessage].flat()[0]?.value.split('\n\n')[0],
      }));

  // What a turn does: the files change on disk, then History records an agent version.
  const { text, hash } = await ipc.fsRead(file);
  const changed = text
    .replace('The storm had been building since noon', 'The storm had been gathering since early morning')
    .replace('"You\'ll catch your death out here," said a voice behind her.', '"You\'ll catch your death out here," said a voice behind her.\n\nShe knew the voice at once.');
  await ipc.fsWrite(file, changed, hash);
  await waitFor(() => model.getValue() === changed, 10000, 'reload').catch(() => {});
  await studio.history.checkpoint('agent', 'Agent: tighten the opening');
  await studio.loadAiEdits(file);
  await sleep(400);
  out.marks = marks();
  out.snapshot = await snap('aiedits-marks');

  // The author rewrites one of the assistant's lines: that mark goes; the others move with the text.
  const line = model.getValue().split('\n').findIndex((l) => l.startsWith('She knew the voice')) + 1;
  editor.executeEdits('selftest', [{ range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)), text: 'She knew that voice, of course.' }]);
  editor.executeEdits('selftest', [{ range: new monaco.Range(1, 1, 1, 1), text: '// note\n' }]);
  await sleep(600);
  out.afterAuthorEdits = marks();

  // Right-click on a marked line.
  let last: Exclude<MenuEntry, null | false | undefined>[] = [];
  menuRecorder.record = (entries) => (last = entries);
  const markLine = Number((marks()[0]?.lines ?? '1').split('-')[0]);
  editor.setPosition({ lineNumber: markLine, column: 3 });
  editor.revealLineInCenter(markLine);
  await sleep(200);
  const p = editor.getScrolledVisiblePosition({ lineNumber: markLine, column: 3 })!;
  const host = editor.getDomNode()!.getBoundingClientRect();
  const x = host.left + p.left;
  const y = host.top + p.top + 5;
  (document.elementFromPoint(x, y) ?? editor.getDomNode()!).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
  await sleep(250);
  menuRecorder.record = undefined;
  out.menu = last.map((e) => (typeof e === 'string' ? `[${e}]` : e.label));
  const item = last.find((e) => typeof e !== 'string' && e.label === 'What the Assistant Changed Here');
  if (item && typeof item !== 'string' && 'action' in item) item.action();
  await waitFor(() => hs().changes?.files, 10000, 'what changed').catch(() => {});
  out.whatChanged = { title: hs().changes?.version.label, words: hs().changes?.files?.map((f) => [f.path, f.diff?.added, f.diff?.removed]) };
  studio.history.closeChanges();
  editor.trigger('selftest', 'undo', null);
  editor.trigger('selftest', 'undo', null);
  await studio.save(file);

  await studio.showFileHistory(file);
  await sleep(300);
  out.fileHistory = { filter: hs().filter, versions: hs().versions.map((v) => `${v.kind}: ${v.label}`), chip: document.querySelector('.history-filter')?.textContent };
  await studio.history.setFilter(null);

  if (withAgent) {
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
    // Edits allowed for this turn only; the author's policy is put back after.
    const policy = studio.state.settings.permissions;
    studio.updateSettings({ permissions: { ...policy, edit: 'allow' } });
    try {
      await studio.setMode('write');
      studio.newSession();
      const reply = await askAgent(`In ${file}, change the words "the colour of slate" to "the colour of wet slate". Edit the file directly and change nothing else.`);
      await waitFor(() => hs().versions[0]?.kind === 'agent' && hs().versions[0].label !== 'Agent: tighten the opening', 15000, 'agent version').catch(() => {});
      await sleep(1000);
      out.agent = { reply: reply.slice(0, 160), latest: hs().versions[0] && `${hs().versions[0].kind}: ${hs().versions[0].label}`, marks: marks() };
      out.snapshotAgent = await snap('aiedits-agent');
    } finally {
      studio.updateSettings({ permissions: policy });
    }
  }
  await studio.openWorkspace(original);
  return out;
}

/**
 * History, what changed: two edits to a fresh novel and a named version, then
 * the word-by-word view, stepping between versions, and comparing with now.
 * Works next to the scratch book, then reopens it.
 */
async function changesChecks() {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const sidebar = studio.state.sidebar;
  const parent = original.slice(0, original.lastIndexOf('/'));
  const hs = () => studio.state.history;
  await studio.createBook('novel', { title: `Changes ${Date.now().toString(36)}`, author: 'Ada Example' }, parent);
  // History starts in the background for the new book: its first version is the sign.
  await waitFor(() => studio.state.workspace?.root !== original && hs().status === 'ready' && hs().versions.length > 0, 30000, 'history');
  const file = 'chapters/01-chapter-one.typ';
  const edit = async (from: string, to: string, label: string) => {
    const { text, hash } = await ipc.fsRead(file);
    await ipc.fsWrite(file, text.replace(from, to), hash);
    await sleep(300);
    await studio.history.checkpoint('save', label);
  };
  await edit('The storm had been building since noon', 'The storm had been building since early morning', 'First edit');
  await studio.history.saveNamed('Draft 1');
  await edit('with her collar turned up', 'with the collar of her coat turned up', 'Second edit');
  const versions = hs().versions;
  out.versions = versions.slice(0, 4).map((v) => `${v.kind}: ${v.label}`);
  if (versions.length < 4) {
    out.error = `expected 4 versions: ${JSON.stringify({ status: hs().status, error: hs().error, root: studio.state.workspace?.root })}`;
    await studio.openWorkspace(original);
    return out;
  }

  studio.showSidebar('history');
  // Word by word (the tab's Words), as the author can choose; Lines is the default.
  const mode = localStorage.getItem('studio.changesMode');
  localStorage.setItem('studio.changesMode', 'words');
  await studio.history.showChanges(versions[0]);
  await waitFor(() => hs().changes?.files, 15000, 'changes');
  out.tab = { viewTab: studio.state.viewTab, name: document.querySelector('.tab.active .tab-name')?.textContent };
  const view = (v = hs().changes!) => ({
    title: v.version.label,
    mode: v.mode,
    files: v.files?.map((f) => ({
      path: f.path,
      added: f.diff?.added,
      removed: f.diff?.removed,
      changes: f.diff?.hunks.map((h) => `line ${h.line}: ${h.pieces.filter((p) => p.kind !== 'same').map((p) => `${p.kind === 'add' ? '+' : '-'}[${p.text}]`).join(' ')}`),
    })),
  });
  out.latest = view();
  await sleep(300);
  const hidden = async () => (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden;
  out.previewHiddenWhileOpen = await hidden();
  out.snapshotLatest = await snap('changes-latest');
  out.dom = {
    ins: [...document.querySelectorAll('.change-body ins')].map((e) => e.textContent),
    del: [...document.querySelectorAll('.change-body del')].map((e) => e.textContent),
    newer: [...document.querySelectorAll<HTMLButtonElement>('.changes-header button')].find((b) => b.textContent?.includes('Newer'))?.textContent,
  };
  // Older: the named version (no files), then the first edit.
  await studio.history.stepChanges(1);
  await waitFor(() => hs().changes?.files, 15000, 'older');
  out.older = view();
  await studio.history.stepChanges(1);
  await waitFor(() => hs().changes?.files, 15000, 'older 2');
  out.older2 = view();
  const firstEdit = hs().changes!.version;
  studio.history.closeChanges();
  // Everything since the version before the first edit.
  const start = hs().versions.find((v) => v.id === firstEdit.parent)!;
  await studio.history.compareWithNow(start);
  await waitFor(() => hs().changes?.files, 15000, 'since');
  out.since = view();
  out.snapshotSince = await snap('changes-since');
  studio.history.closeChanges();
  await sleep(400);
  out.previewShownAfterClose = !(await hidden());
  if (mode === null) localStorage.removeItem('studio.changesMode');
  else localStorage.setItem('studio.changesMode', mode);
  await studio.openWorkspace(original);
  studio.showSidebar(sidebar);
  return out;
}

/**
 * What changed, in tabs beside the files: History's version and one file of
 * it, each in Monaco's diff editor, side by side when the pane is wider than
 * VS Code's 900px and inline when not; the next one shown takes the same tab,
 * and closing the tab clears it. Edits a chapter on disk (and puts it back):
 * scratch book only.
 */
async function diffTabChecks() {
  const out: Record<string, unknown> = {};
  const hs = () => studio.state.history;
  await waitFor(() => hs().status === 'ready', 30000, 'history');
  // Hiding the sidebar changes the pane layout, which is saved for every window: put it back after.
  const layoutKey = 'react-resizable-panels:studio-panes';
  const layout = localStorage.getItem(layoutKey);
  const file = 'chapters/ch1-vectors.typ';
  const { text, hash } = await ipc.fsRead(file);
  await ipc.fsWrite(file, text.replace(/^A vector in/m, 'A vector, in plain words, in'), hash);
  await sleep(300);
  await studio.history.checkpoint('save', 'Diff tab check');
  const version = hs().versions[0];
  const tabs = () => [...document.querySelectorAll('.tab')].map((t) => `${t.querySelector('.tab-name')?.textContent}${t.classList.contains('active') ? ' (front)' : ''}`);
  const shape = () => ({
    editors: document.querySelectorAll('.changes-tab .monaco-diff-editor').length,
    sideBySide: document.querySelectorAll('.changes-tab .monaco-diff-editor.side-by-side').length,
    paneWidth: Math.round(document.querySelector('.editor-pane')!.getBoundingClientRect().width),
    height: Math.round(document.querySelector('.diff-editor')?.getBoundingClientRect().height ?? 0),
    inserted: document.querySelectorAll('.changes-tab .char-insert, .changes-tab .line-insert').length,
  });
  const previewHidden = async () => (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden;
  await studio.openFile(file);
  await studio.history.showChanges(version);
  await waitFor(() => hs().changes?.files, 15000, 'changes');
  await sleep(1200);
  out.version = { label: version.label, tabs: tabs(), viewTab: studio.state.viewTab, files: hs().changes?.files?.map((f) => f.path), narrow: shape(), previewHidden: await previewHidden(), snapshot: await snap('difftab-narrow') };
  // Wider than the breakpoint (the sidebar hidden, ⌘B, and zoomed out): side by side.
  const zoom = studio.state.zoom;
  studio.events.emit('toggle-pane', 'explorer');
  await sleep(800);
  out.sidebarHidden = shape();
  await studio.setZoom(0.5, { persist: false, write: false });
  await sleep(1500);
  out.wide = { ...shape(), snapshot: await snap('difftab-wide') };
  await studio.setZoom(zoom, { persist: false, write: false });
  studio.events.emit('toggle-pane', 'explorer');
  await sleep(1500);
  out.narrowAgain = shape();
  // The preview follows the cursor in the diff, as in the editor. From the book's end each time: an arrow key onto the
  // changed line on each side, then (below) a click on a word-by-word passage. A click in the diff moves the cursor
  // the same way (Explicit), but a JS-dispatched one doesn't reach Monaco: a real AppKit click needs the native harness.
  let jumps = 0;
  const offJumps = await listen<{ tag?: string }>('preview:report', (e) => void (e.payload?.tag === 'jump' && jumps++));
  const follows = async (name: string, act: () => unknown) => {
    await scrollPreview('c.scrollHeight');
    await sleep(800);
    const from = await previewState(`${name}-from`);
    jumps = 0;
    await act();
    await sleep(1500);
    const to = await previewState(`${name}-to`);
    return { jumps, from: from.visible, to: to.visible, scrolledUp: Number(to.scrollTop) < Number(from.scrollTop) };
  };
  const diffs = monaco.editor.getDiffEditors();
  const [oldSide, newSide] = [diffs[0]?.getOriginalEditor(), diffs[0]?.getModifiedEditor()];
  out.previewFollows = {
    diffEditors: diffs.length,
    newSideKey: await follows('diff-new', () => {
      newSide?.setPosition({ lineNumber: 2, column: 5 });
      newSide?.trigger('keyboard', 'cursorDown', null);
    }),
    newSideCursor: newSide?.getPosition()?.lineNumber,
    oldSideKey: await follows('diff-old', () => {
      oldSide?.setPosition({ lineNumber: 2, column: 5 });
      oldSide?.trigger('keyboard', 'cursorDown', null);
    }),
    oldSideCursor: oldSide?.getPosition()?.lineNumber,
    snapshot: await snap('difftab-follows', 'preview'),
  };
  // Words: the passages, with the changed words marked.
  const switchTo = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.changes-mode button')].find((b) => b.textContent === label)?.click();
  switchTo('Words');
  await sleep(300);
  out.words = {
    ins: [...document.querySelectorAll('.change-body ins')].map((e) => e.textContent),
    editors: shape().editors,
    snapshot: await snap('difftab-words'),
    previewFollows: await follows('words-click', () => document.querySelector<HTMLElement>('.changes-tab .change-body')?.click()),
  };
  offJumps();
  switchTo('Lines');
  await sleep(300);
  // One file of it, in a tab of its own beside.
  await studio.history.showDiff(version, file);
  await sleep(1200);
  out.file = { tabs: tabs(), viewTab: studio.state.viewTab, ...shape() };
  // To the file and back: still there. The next version shown takes the same tab, in front.
  studio.activate(file);
  await sleep(200);
  out.backToFile = { viewTab: studio.state.viewTab, editorShown: !document.querySelector<HTMLElement>('.editor-host')?.hidden };
  await studio.history.showChanges(hs().versions[1]);
  await waitFor(() => hs().changes?.files, 15000, 'older');
  await sleep(300);
  out.replaced = { tabs: tabs(), label: hs().changes?.version.label };
  // ⌘W on it, and the other's ×: each clears what it showed.
  await sleep(350);
  studio.tabCommand('close');
  await sleep(200);
  studio.activate('view:history-file');
  await sleep(200);
  document.querySelector<HTMLButtonElement>('.tab.active .tab-close')?.click();
  await sleep(300);
  out.closed = { tabs: tabs(), changes: !!hs().changes, diff: !!hs().diff, front: studio.state.viewTab ?? studio.state.active };
  const now = await ipc.fsRead(file);
  await ipc.fsWrite(file, text, now.hash);
  if (layout) localStorage.setItem(layoutKey, layout);
  return out;
}

/**
 * A diff edits the file, as VS Code's working-tree diffs do: in uncommitted
 * changes and Compare with Now the new side is the file itself (typing there
 * is typing in the file: unsaved ●, ⌘S, undo, and the editor's edits show in
 * the diff); what's staged, a commit and History's versions stay read-only.
 * Run with a scratch Git book as the workspace: main.typ including
 * chapters/one.typ and chapters/two.typ, all committed (two.typ opens first).
 */
/**
 * The editor's tools in a diff that edits its file (editor-tools.tsx): a
 * TODO's bar, its request and Done; the selection bar, its Revise card and
 * the request; ⌘I; a comment; the right-click menu; spelling. Each acts on the
 * diff's file, in the diff, without opening the file's tab. Requests are
 * caught before they reach an assistant; the file is put back as it was.
 */
async function liveDiffTools(file: string, side: monaco.editor.IStandaloneCodeEditor, host: () => HTMLElement | null) {
  const out: Record<string, unknown> = {};
  const model = side.getModel()!;
  const start = model.getValue();
  const s = studio as unknown as { setAgent(p: Record<string, unknown>): void };
  const saved = { send: studio.send, agent: studio.state.agent };
  const sent: { text: string; attachments: string[] }[] = [];
  studio.send = async (text: string) => (sent.push({ text: text.slice(0, 80), attachments: studio.state.agent.attachments.map((a) => a.label) }), true);
  s.setAgent({ status: 'ready', mode: 'write', running: false, queued: [], attachments: [] });
  // Drawn, and on top where it is (not cut off at the diff's edge, nor under the next file or the file's name), and
  // within the diff's width (short of the preview, a native view over the page).
  const within = (selector: string | HTMLElement | null | undefined, bounds = host()) => {
    const el = typeof selector === 'string' ? host()?.querySelector<HTMLElement>(selector) : selector;
    const r = el?.getBoundingClientRect();
    const box = bounds?.getBoundingClientRect();
    const hit = r && document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 10));
    return { shown: !!el, onTop: !!el && !!hit && el.contains(hit), inWidth: !!r && !!box && r.left >= box.left - 1 && r.right <= box.right + 1 };
  };
  const where = () => ({ viewTab: studio.state.viewTab, fileTab: studio.state.tabs.includes(file) });
  const range = (r: monaco.IRange | null | undefined) => r && `${r.startLineNumber}:${r.startColumn}-${r.endLineNumber}:${r.endColumn}`;
  // As a click does: the press first (the bars keep the keys where they were), then the click.
  const press = (el: HTMLElement | null | undefined) => {
    el?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el?.click();
  };
  try {
    side.focus();
    out.writer = { isDiff: studio.writer()?.editor === side, path: studio.writer()?.path ?? null };

    // A TODO typed in the diff: tinted, its bar on the cursor's line; its request selects the line here and goes with it; Done takes it out.
    side.setPosition({ lineNumber: 1, column: 1 });
    side.trigger('keyboard', 'type', { text: '// TODO: selftest say hello twice\n' });
    side.setPosition({ lineNumber: 1, column: 6 });
    await waitFor(() => host()?.querySelector('.todo-hover'), 3000, 'todo bar').catch(() => null);
    await sleep(200);
    out.todoBar = { ...within('.todo-hover'), tinted: !!host()?.querySelector('.ctag-label.ctag-todo'), snapshot: await snap('livediff-todo-bar') };
    press(host()?.querySelector<HTMLElement>('.todo-hover-ask'));
    await waitFor(() => sent.length > 0, 5000, 'todo sent').catch(() => {});
    out.todoAsked = { sent: sent.at(-1) ?? null, selection: range(side.getSelection()), ...where() };
    side.focus();
    side.setPosition({ lineNumber: 1, column: 6 });
    await waitFor(() => host()?.querySelector('.todo-hover-done'), 3000, 'todo done').catch(() => null);
    press(host()?.querySelector<HTMLElement>('.todo-hover-done'));
    await sleep(400);
    out.todoDone = { firstLine: model.getLineContent(1), ...where() };

    // A selection made in the diff: the bar under it, and the chat's live selection is the diff's passage.
    const line = model.getLinesContent().findIndex((l) => l.includes('first chapter')) + 1;
    side.focus();
    side.setSelection(new monaco.Range(line, 1, line, 20), 'mouse');
    await waitFor(() => host()?.querySelector('.selection-bar'), 3000, 'selection bar').catch(() => null);
    await sleep(300);
    out.selectionBar = { ...within('.selection-bar'), live: studio.state.agent.selection?.attachment.label ?? null, snapshot: await snap('livediff-selection-bar') };
    // Revise: its card, typed in and sent with the diff's passage.
    press(host()?.querySelector<HTMLElement>('.selection-bar .sel-revise'));
    await waitFor(() => host()?.querySelector('.selection-card .sel-input'), 3000, 'card').catch(() => null);
    await sleep(300);
    const box = host()?.querySelector<HTMLTextAreaElement>('.selection-card .sel-input');
    out.card = { ...within('.selection-card'), focused: !!box && document.activeElement === box, snapshot: await snap('livediff-revise-card') };
    // The list scrolled: the card goes with its passage.
    const list = host()?.closest('.changes-body');
    const cardTop = () => host()?.querySelector('.selection-card')?.getBoundingClientRect().top ?? 0;
    const lineTop = () => side.getDomNode()!.getBoundingClientRect().top;
    const [card0, line0] = [cardTop(), lineTop()];
    if (list) list.scrollTop += 60;
    await sleep(150);
    out.cardScrolled = { list: Math.round(line0 - lineTop()), card: Math.round(card0 - cardTop()) };
    if (list) list.scrollTop = 0;
    await sleep(150);
    const before = sent.length;
    if (box) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Shorter');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(200);
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }
    await waitFor(() => sent.length > before, 5000, 'revise sent').catch(() => {});
    out.revised = { sent: sent.length > before ? sent.at(-1) : null, ...where() };

    // ⌘I: the passage goes with the chat.
    s.setAgent({ attachments: [] });
    side.focus();
    side.setSelection(new monaco.Range(line, 1, line, 20));
    await side.getAction('studio.askAgent')?.run();
    await sleep(300);
    out.addToChat = { attachments: studio.state.agent.attachments.map((a) => a.label), ...where() };

    // ⌥⌘M: the comment's box opens under the passage, in the diff.
    side.focus();
    side.setSelection(new monaco.Range(line, 1, line, 20));
    await side.getAction('studio.addComment')?.run();
    await waitFor(() => host()?.querySelector('.comment-zone'), 3000, 'composer').catch(() => null);
    await sleep(300);
    out.comment = { draft: studio.state.review.draft?.path ?? null, ...within('.comment-zone'), snapshot: await snap('livediff-comment') };
    studio.cancelComment();
    await sleep(300);
    out.commentCancelled = { zone: !!host()?.querySelector('.comment-zone'), backInDiff: side.hasTextFocus() };

    // Right-click in the diff: the editor's menu; its Options… opens the card here, and only here.
    side.setSelection(new monaco.Range(line, 1, line, 20));
    let entries: Exclude<MenuEntry, null | false | undefined>[] = [];
    menuRecorder.record = (e) => (entries = e);
    const p = side.getScrolledVisiblePosition({ lineNumber: line, column: 5 })!;
    const dom = side.getDomNode()!.getBoundingClientRect();
    const [x, y] = [dom.left + p.left + 2, dom.top + p.top + 5];
    (document.elementFromPoint(x, y) ?? side.getDomNode()!).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
    await sleep(250);
    menuRecorder.record = undefined;
    out.menu = entries.map((e) => (typeof e === 'string' ? `[${e}]` : e.label));
    const options = entries.find((e) => typeof e !== 'string' && e.label === 'Options to Pick From…');
    if (options && typeof options !== 'string' && 'action' in options) options.action?.();
    await sleep(400);
    out.menuCard = { inDiff: !!host()?.querySelector('.selection-card.sel-options'), cards: document.querySelectorAll('.selection-card').length };
    host()?.querySelector<HTMLButtonElement>('.selection-card .sel-close')?.click();
    await sleep(100);

    // Spelling: mistakes typed in the diff are found in its file; ⌘; selects the first here, with its hover.
    side.focus();
    side.setPosition({ lineNumber: line, column: 1 });
    side.trigger('keyboard', 'type', { text: 'Thsi sentense has misspeled wrds. ' });
    side.setPosition({ lineNumber: 1, column: 1 });
    await waitFor(() => studio.proofing.list(file).length > 0, 10000, 'spelling').catch(() => {});
    studio.nextSpelling();
    await sleep(800);
    const picked = side.getSelection();
    const hover = [...(host()?.querySelectorAll<HTMLElement>('.monaco-hover') ?? [])].find((h) => h.textContent?.includes('Spelling'));
    out.spelling = {
      found: studio.proofing.list(file).map((f) => f.issue.word),
      selected: picked && model.getValueInRange(picked),
      hover: hover?.textContent?.slice(0, 60) ?? null,
      // (Monaco's hover can be wider than a narrow diff: it's kept within the list.)
      hoverSeen: within(hover, host()?.closest<HTMLElement>('.changes-body')),
      // Over the page, not fixed to the window: they move with the text as the list scrolls.
      placed: [...(side.getDomNode()?.querySelector('.overflowingContentWidgets')?.children ?? [])].map((k) => (k as HTMLElement).style.position),
      ...where(),
      snapshot: await snap('livediff-spelling'),
    };
  } finally {
    menuRecorder.record = undefined;
    studio.send = saved.send;
    s.setAgent(saved.agent);
    // The file as it was.
    if (model.getValue() !== start) side.executeEdits('selftest', [{ range: model.getFullModelRange(), text: start }]);
    await studio.save(file);
  }
  return out;
}

async function liveDiffChecks() {
  const out: Record<string, unknown> = {};
  // Diffs come and go here (a view replaced, read again, closed): none may leave a failure behind.
  const rejections: string[] = [];
  // (Not Monaco's own cancellations: its WebKit clipboard stand-in cancels one at each click, as main.tsx knows.)
  const onRejection = (e: PromiseRejectionEvent) => void (e.reason?.name !== 'Canceled' && rejections.push(String(e.reason?.message ?? e.reason)));
  window.addEventListener('unhandledrejection', onRejection);
  const g = () => studio.state.git;
  const hs = () => studio.state.history;
  await waitFor(() => g().status === 'ready', 20000, 'git');
  await waitFor(() => hs().status === 'ready', 30000, 'history');
  const file = 'chapters/one.typ';
  const doc = () => studio.docs?.get(file);
  // The diff in front, and what each of its sides allows.
  const shown = () => monaco.editor.getDiffEditors().find((d) => d.getContainerDomNode().isConnected);
  const newSide = () => shown()?.getModifiedEditor();
  const sides = () => {
    const d = shown();
    const readOnly = (e: monaco.editor.ICodeEditor) => e.getOption(monaco.editor.EditorOption.readOnly);
    // The editor's tools (editor-tools.tsx) come with the file's side alone.
    const tools = !!d?.getModifiedEditor().getAction('studio.askAgent');
    return d ? { newEditable: !readOnly(d.getModifiedEditor()), oldEditable: !readOnly(d.getOriginalEditor()), isTheFile: d.getModifiedEditor().getModel() === doc()?.model, tools } : null;
  };
  const type = async (words: string, line = 3) => {
    const side = newSide();
    side?.focus();
    side?.setPosition({ lineNumber: line, column: 1 });
    side?.trigger('keyboard', 'type', { text: words });
    await sleep(100);
  };
  const tabDot = () => document.querySelector('.tab.active .tab-close')?.classList.contains('dirty');
  const { text, hash } = await ipc.fsRead(file);
  // Lines enough that the list of changes scrolls.
  const more = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}, added so the list scrolls.`).join('\n');
  await ipc.fsWrite(file, `${text.replace('Hello from the first chapter.', 'Hello again from the first chapter.')}\n${more}\n`, hash);
  await waitFor(() => g().repo?.files.some((f) => f.path === file), 10000, 'changed').catch(() => {});

  // Not committed yet, the file not open: opened for the diff (no tab), and its side is the file.
  out.openBefore = !!doc();
  await studio.git.showWorking();
  await waitFor(() => g().view?.files, 10000, 'view');
  await waitFor(() => sides()?.isTheFile, 5000, 'live side').catch(() => {});
  out.working = { ...sides(), tabs: [...studio.state.tabs], live: g().view?.files?.map((f) => `${f.path} ${f.live}`) };

  // Typing in it is typing in the file: unsaved, the tab's ● and the file's, the counts following.
  await type('Typed in the diff. ');
  await sleep(600);
  out.typed = {
    focused: newSide()?.hasTextFocus(),
    text: doc()?.model.getValue(),
    dirty: !!studio.state.dirty[file],
    tabDot: tabDot(),
    fileDot: !!document.querySelector('.change-unsaved'),
    added: g().view?.files?.find((f) => f.path === file)?.diff?.added,
    snapshot: await snap('livediff-typed'),
  };

  // ⌘S (the menu's Save) saves it, though the editor behind holds another file.
  await studio.menuCommand('save');
  await waitFor(() => !studio.state.dirty[file], 5000, 'saved').catch(() => {});
  // (The tab is drawn again a moment after.)
  await waitFor(() => !tabDot(), 2000, 'tab dot').catch(() => {});
  out.saved = { active: studio.state.active, disk: (await ipc.fsRead(file)).text, dirty: !!studio.state.dirty[file], tabDot: tabDot() };

  // Undo in the diff takes the typing back, as in the editor; redo puts it back.
  newSide()?.trigger('keyboard', 'undo', null);
  await sleep(150);
  const undone = doc()?.model.getValue();
  newSide()?.trigger('keyboard', 'redo', null);
  await sleep(150);
  out.undo = { undone, redone: doc()?.model.getValue() };

  // The editor's tools in the diff, acting on the diff's file without opening its tab.
  out.tools = await liveDiffTools(file, newSide() as monaco.editor.IStandaloneCodeEditor, () => shown()?.getContainerDomNode() ?? null);

  // Edited in the editor with the diff behind it: back in the diff, the edit is there.
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const writerIsEditor = studio.writer()?.editor === editor;
  editor.executeEdits('selftest', [{ range: model.getFullModelRange().collapseToEnd(), text: 'From the editor.\n' }]);
  studio.activate('view:git');
  await sleep(500);
  out.fromEditor = { inDiff: newSide()?.getModel()?.getValue().includes('From the editor.'), sameText: newSide()?.getModel() === model, writerIsEditor };
  // Typing in the diff above the editor's cursor moves that cursor: the preview stays where it is.
  let jumps = 0;
  const offJumps = await listen<{ tag?: string }>('preview:report', (e) => void (e.payload?.tag === 'jump' && jumps++));
  await type('X', 1);
  await sleep(1200);
  offJumps();
  out.previewStill = { jumps, preview: studio.state.preview.status };
  newSide()?.trigger('keyboard', 'undo', null);
  await studio.save(file);

  // Its tab closed while the diff has it: the diff keeps the file, still the file's own text.
  await studio.closeTab(file);
  await sleep(300);
  out.tabClosed = { tabs: [...studio.state.tabs], open: !!doc(), disposed: newSide()?.getModel()?.isDisposed(), ...sides() };

  // Staged meanwhile: the view reads it again in place. The file stays (nothing changed now), still editable.
  await studio.git.stage([file]);
  await waitFor(
    () => {
      const f = g().view?.files?.find((x) => x.path === file);
      return f && f.before === f.after;
    },
    10000,
    'read again',
  ).catch(() => {});
  await sleep(300);
  out.staged = {
    files: g().view?.files?.map((f) => `${f.path} ${f.live}`),
    editors: document.querySelectorAll('.changes-tab .monaco-diff-editor').length,
    oldSideIsStaged: shown()?.getOriginalEditor().getModel()?.getValue() === doc()?.model.getValue(),
    ...sides(),
  };

  // What's staged, and a commit: read-only.
  await studio.git.showWorking(file, true);
  await waitFor(() => g().view?.files, 10000, 'staged view');
  await sleep(400);
  out.stagedView = { title: g().view?.title, ...sides() };
  await studio.git.commit('Edit one');
  await waitFor(() => !g().busy && g().log[0]?.subject === 'Edit one', 10000, 'commit').catch(() => {});
  await studio.git.showCommit(g().log[0]);
  await waitFor(() => g().view?.files, 10000, 'commit view');
  await sleep(400);
  out.commitView = { title: g().view?.title, ...sides() };
  studio.git.closeView();

  // History: a version, and one file of it, read-only; Compare with Now edits the file.
  await studio.history.checkpoint('save', 'Live diff check');
  const versions = hs().versions;
  await studio.history.showChanges(versions[0]);
  await waitFor(() => hs().changes?.files, 15000, 'version');
  await sleep(400);
  out.version = { label: versions[0].label, ...sides() };
  await studio.history.showDiff(versions[0], file);
  await sleep(600);
  out.versionFile = sides();
  studio.history.closeDiff();
  await studio.history.compareWithNow(versions[versions.length - 1]);
  await waitFor(() => hs().changes?.files, 15000, 'since');
  await waitFor(() => sides()?.isTheFile, 5000, 'since live').catch(() => {});
  out.since = { live: hs().changes?.files?.map((f) => `${f.path} ${f.live}`), ...sides(), snapshot: await snap('livediff-since') };

  // Typed in there and not saved, then the tab closed: the file gets a tab of its own, the words kept.
  await type('Unsaved. ', 1);
  studio.history.closeChanges();
  await sleep(500);
  out.closedUnsaved = { tabs: [...studio.state.tabs], dirty: !!studio.state.dirty[file], start: doc()?.model.getValue().slice(0, 20), toast: studio.state.toast?.text };
  await studio.save(file);
  await sleep(1000);
  window.removeEventListener('unhandledrejection', onRejection);
  out.rejections = rejections;
  return out;
}

/**
 * Cover designer: a fresh novel, the dialog (prefilled from the book), a cover
 * that matches the book, the Book/Cover switch, updating the spine after the
 * book grows, refusing to overwrite, and both exports. Works next to the
 * scratch book, then reopens it.
 */
async function coverChecks() {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  const compiled = () => waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok', 60000, 'compile').catch(() => {});
  const spec = async () => {
    const t = (await ipc.fsRead('cover/spec.typ')).text;
    return Object.fromEntries([...t.matchAll(/^#let (trim-width|trim-height|pages|paper|spine-width) = (.*)$/gm)].map((m) => [m[1], m[2]]));
  };

  await studio.createBook('novel', { title: `Cover ${Date.now().toString(36)}`, author: 'Ada Example', size: { width: '5.5in', height: '8.5in' } }, parent);
  await compiled();
  await sleep(1000);
  out.bookPages = studio.state.bookPages;

  studio.openCoverDialog();
  await sleep(600);
  const field = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="Design cover"] input[aria-label="${label}"]`)?.value;
  out.dialog = {
    shown: !!document.querySelector('[aria-label="Design cover"]'),
    styles: [...document.querySelectorAll('[aria-label="Cover style"] .template-name')].map((e) => e.textContent),
    title: document.querySelector<HTMLInputElement>('[aria-label="Design cover"] input[autofocus], [aria-label="Design cover"] label input')?.value,
    width: field('Width'),
    height: field('Height'),
    pages: field('Pages'),
    note: [...document.querySelectorAll('[aria-label="Design cover"] .field-note')].map((e) => e.textContent).find((t) => t?.startsWith('Spine')),
  };
  out.snapshotDialog = await snap('cover-dialog');
  studio.closeCoverDialog();

  await studio.designCover('band', { title: 'The Quiet Harbour', author: 'Ada Example', paper: '0.0025in', spineWidth: null });
  await compiled();
  await sleep(1500);
  out.created = {
    files: studio.state.workspace?.files.filter((f) => f.startsWith('cover/')),
    shows: studio.state.previewFile,
    active: studio.state.active,
    spec: await spec(),
    switch: [...document.querySelectorAll('.preview-switch button')].map((b) => `${b.textContent}${b.classList.contains('active') ? '*' : ''}`),
    pill: document.querySelector('.preview-pane .pill')?.textContent,
    errors: studio.state.problems.errors,
  };
  out.snapshotPreview = await snap('cover-preview', 'preview');
  out.snapshotMain = await snap('cover-main');
  out.overwrite = await studio.designCover('classic', { title: 'X', author: 'Y', paper: '0.0025in', spineWidth: null }).then(
    () => 'overwrote!',
    (e) => errorMessage(e),
  );

  // The book grows; the cover follows on request.
  await studio.showBook();
  await compiled();
  const before = studio.state.bookPages ?? 0;
  for (const name of ['The Long Night', 'Morning', 'Evening']) await studio.addChapter(name);
  await studio.save();
  await waitFor(() => (studio.state.bookPages ?? 0) > before, 30000, 'pages').catch(() => {});
  out.grew = { before, after: studio.state.bookPages };
  await studio.showCover();
  await compiled();
  await studio.updateCoverFromBook();
  await sleep(500);
  out.updated = await spec();

  out.exportCover = await studio.exportCover();
  // Book export while the cover is showing still exports the book.
  await studio.exportPdf();
  out.exports = { cover: !!(await ipc.fsHash('export/cover.pdf')), book: !!(await ipc.fsHash('export/main.pdf')) };
  out.book = studio.state.workspace?.root;
  await studio.showBook();
  await studio.openWorkspace(original);
  return out;
}

/**
 * Print with Mixam: print files and checks for a fresh novel (no cover → a
 * cover through the check's action → the book grows → Update cover from
 * book → the printer's exact spine), and a picture book whose full-page
 * pictures reach into the bleed. Never opens a printer page (only checks that
 * other sites are refused). Works next to the scratch book, then reopens it.
 */
async function printChecksRun() {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  const stamp = Date.now().toString(36);
  const compiled = () => waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok', 60000, 'compile').catch(() => {});
  const run = async () => {
    await sleep(300);
    await waitFor(() => studio.state.print.status === 'done', 90000, 'print files');
    const p = studio.state.print;
    return { files: p.files, interior: p.facts?.interior, checks: p.checks.filter((c) => c.level !== 'info').map((c) => `${c.level}: ${c.text}${c.action ? ` [${c.action}]` : ''}`) };
  };

  await studio.createBook('novel', { title: `Print ${stamp}`, author: 'Ada Example', size: { width: '5.5in', height: '8.5in' } }, parent);
  await compiled();
  studio.openPrint();
  out.first = await run();
  out.dialog = {
    shown: !!document.querySelector('[aria-label="Print with Mixam"]'),
    actions: [...document.querySelectorAll('.print-checks button')].map((b) => b.textContent),
    spec: document.querySelector('.print-spec')?.textContent,
  };
  out.snapshotFirst = await snap('print-first');

  // The check's own action opens the cover dialog.
  await studio.printAction('design-cover');
  await sleep(400);
  out.coverDialogFromCheck = studio.state.coverDialogOpen && !studio.state.print.open;
  studio.closeCoverDialog();
  await studio.designCover('classic', { title: 'The Quiet Harbour', author: 'Ada Example', paper: '0.0025in', spineWidth: null });
  await compiled();
  await studio.showBook();
  await compiled();
  studio.openPrint();
  out.withCover = await run();

  // The book grows past the cover's spine.
  studio.closePrint();
  for (const name of ['One', 'Two', 'Three', 'Four']) await studio.addChapter(name);
  await studio.save();
  studio.openPrint();
  out.grown = await run();
  await studio.printAction('update-cover');
  out.fixed = await run();
  await studio.setCoverSpine('16.3mm');
  out.exactSpine = await run();
  out.snapshotDone = await snap('print-done');
  out.refusedUrl = await ipc.openUrl('https://evil.example/mixam.com').then(
    () => 'opened!',
    (e) => errorMessage(e),
  );
  studio.closePrint();

  await studio.createBook('picture-book', { title: `Pictures ${stamp}`, author: 'Ada Example' }, parent);
  await compiled();
  studio.openPrint();
  out.pictureBook = await run();
  studio.closePrint();
  await studio.openWorkspace(original);
  return out;
}

/** Runnable code examples: run, outdated, and the assistant fix loop (a fresh programming book). */
async function codeChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  await studio.createBook('programming', { title: `Code ${Date.now().toString(36)}`, author: 'Test' }, parent);
  await waitFor(() => studio.state.compile.status === 'ok', 60000, 'compile').catch(() => {});
  await waitFor(() => studio.state.code.cells.length > 0, 10000, 'cells').catch(() => {});
  const statuses = () => Object.fromEntries(studio.state.code.cells.map((c) => [c.name, studio.code.status(c)]));
  out.start = { cells: studio.state.code.cells.map((c) => `${c.name} (${c.lang}) ${c.path}:${c.line}`), setUp: studio.state.code.setUp, trusted: studio.state.code.trusted, statuses: statuses() };
  const savedConfirm = studio.confirmAction;
  studio.confirmAction = async () => true;

  await studio.code.runAll();
  await sleep(2500);
  const outputs = JSON.parse((await ipc.fsRead('code-output/outputs.json')).text);
  out.runAll = {
    statuses: statuses(),
    stored: Object.fromEntries(Object.entries(outputs).map(([k, v]: [string, any]) => [k, v.stdout.trim()])),
    trusted: studio.state.code.trusted,
    compile: studio.state.compile.status,
  };
  studio.showSidebar('code');
  await studio.openFile('chapters/01-first-steps.typ');
  {
    const m = studio.editor!.getModel()!;
    const l = m.getLinesContent().findIndex((x) => x.includes('for n in range')) + 1;
    studio.editor!.setPosition({ lineNumber: l, column: 5 });
    await studio.syncPreviewToCursor().catch(() => {});
  }
  await sleep(1500);
  out.snapshotPanel = await snap('code-panel');
  out.snapshotPreview = await snap('code-preview', 'preview');
  out.lenses = [...document.querySelectorAll('.codelens-decoration a, .codelens-decoration span')].map((e) => e.textContent).filter(Boolean).slice(0, 6);

  // Editing an example marks it out of date (in the app and in the book).
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => l.includes('print("Hello, reader!")')) + 1;
  editor.executeEdits('selftest', [{ range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)), text: 'print("Hello, world!")' }]);
  await sleep(900);
  out.afterEdit = { hello: statuses().hello };
  await studio.code.run(['hello']);
  await sleep(500);
  out.afterRerun = { hello: statuses().hello, problems: studio.code.problems() };
  editor.trigger('selftest', 'undo', null);
  await studio.save();
  await studio.code.run(['hello']);

  if (withAgent) {
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
    const policy = studio.state.settings.permissions;
    studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
    studio.newSession();
    // Plant a bug, then let the assistant work: the changed examples are re-run after its turn.
    await studio.openFile('chapters/02-functions.typ');
    const m2 = studio.editor!.getModel()!;
    const bugLine = m2.getLinesContent().findIndex((l) => l.includes('return n if n < 2')) + 1;
    studio.editor!.executeEdits('selftest', [{ range: new monaco.Range(bugLine, 1, bugLine, m2.getLineMaxColumn(bugLine)), text: '    return n if n < 2 else fib(n - 1) + fib(n - 3)' }]);
    await studio.save();
    await askAgent('In chapters/01-first-steps.typ, add one more example called "sum" at the end of the Loops section that prints the sum of the numbers 1 to 100, with expect: "5050".');
    await waitFor(() => studio.state.code.running.length === 0 && studio.state.agent.items.some((i) => i.kind === 'notice' && /code example/.test((i as any).text)), 60000, 'auto-run').catch(() => {});
    const notice = [...studio.state.agent.items].reverse().find((i) => i.kind === 'notice' && /code example/.test((i as any).text)) as any;
    out.agentTurn = { statuses: statuses(), notice: notice?.text, action: notice?.action?.label };
    out.snapshotNotice = await snap('code-notice');
    if (notice?.action) {
      await askAgent(notice.action.prompt);
      await waitFor(() => studio.state.code.running.length === 0, 60000, 'rerun').catch(() => {});
      await sleep(3000);
      const last = [...studio.state.agent.items].reverse().find((i) => i.kind === 'notice') as any;
      out.fixTurn = { statuses: statuses(), notice: last?.text, fibLine: (await ipc.fsRead('chapters/02-functions.typ')).text.split('\n').find((l) => l.includes('return n if')) };
    }
    studio.updateSettings({ permissions: policy });
  }
  studio.code.revokeTrust();
  studio.confirmAction = savedConfirm;
  out.book = studio.state.workspace?.root;
  studio.showSidebar('files');
  await studio.openWorkspace(original);
  return out;
}

/**
 * The Files pane's +, on the scratch sample book: its menu where the cursor
 * is, a subsection and a section in their own files (and from a section's own
 * file), the selection moved to a file, the tree's and the palette's items;
 * then a paper (newparts-paper beside the book: a main.typ with its sections inline),
 * whose parts are sections. Each change typesets without errors.
 */
async function newPartsChecks() {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const plus = () => document.querySelector<HTMLButtonElement>('.explorer .pane-header button[aria-label="New"]');
  const menuOf = async (open: () => void) => {
    let recorded: { label?: string; action?: () => void }[] = [];
    menuRecorder.record = (entries) => (recorded = entries as typeof recorded);
    open();
    await sleep(150);
    menuRecorder.record = undefined;
    return recorded;
  };
  const labels = (entries: { label?: string }[]) => entries.map((e) => e.label ?? '—');
  const run = (entries: { label?: string; action?: () => void }[], start: string) => entries.find((e) => e.label?.startsWith(start))?.action?.();
  const settled = async (what: string) => {
    await sleep(600);
    await waitFor(() => studio.state.compile.status === 'ok' || studio.state.problems.errors > 0, 30000, what).catch(() => {});
    return { status: studio.state.compile.status, errors: studio.state.problems.errors, pages: studio.state.compile.pages };
  };
  const text = async (path: string) => (await ipc.fsRead(path)).text;
  const around = (t: string, needle: string) => {
    const lines = t.split('\n');
    const i = lines.findIndex((l) => l.includes(needle));
    return i < 0 ? null : lines.slice(Math.max(0, i - 2), i + 3);
  };
  try {
    studio.showSidebar('files');
    await waitFor(() => studio.state.compile.status === 'ok', 60000, 'compile').catch(() => {});
    const pages0 = studio.state.compile.pages;
    out.kind = studio.bookKind();

    // In ch1, under "Inner products".
    await studio.openAt('chapters/ch1-vectors.typ', 28);
    await sleep(500);
    const menu1 = await menuOf(() => plus()?.click());
    out.plusTitle = plus()?.title;
    out.menuInSection = labels(menu1);
    run(menu1, 'New Subsection in “Inner products”');
    await waitFor(() => !!studio.state.prompt, 5000, 'prompt');
    out.prompt = { ...studio.state.prompt };
    // A dialog fades in, and a window behind others doesn't animate: still, for its picture.
    const still = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '*{animation:none!important;transition:none!important}' }));
    await sleep(200);
    out.snapshotPrompt = await snap('newparts-prompt');
    still.remove();
    studio.answerPrompt('Cauchy–Schwarz');
    await waitFor(() => studio.state.active !== 'chapters/ch1-vectors.typ', 10000, 'new subsection');
    const sub = studio.state.active!;
    const ch1 = await text('chapters/ch1-vectors.typ');
    out.subsection = { path: sub, text: await text(sub), included: around(ch1, sub.split('/').pop()!), ch1Dirty: !!studio.state.dirty['chapters/ch1-vectors.typ'], toast: studio.state.toast };
    studio.editor?.trigger('selftest', 'type', { text: 'For any vectors, $|u dot v| <= ||u|| ||v||$.' });
    await studio.save(sub);
    out.afterSubsection = await settled('subsection typeset');

    // From the subsection's own file: still in its chapter.
    await sleep(500);
    const menu2 = await menuOf(() => plus()?.click());
    out.menuInSectionFile = labels(menu2);
    run(menu2, 'New Section in “Vectors”');
    await answerPrompt('Further Reading');
    await waitFor(() => studio.state.active !== sub, 10000, 'new section');
    const sec = studio.state.active!;
    const ch1b = await text('chapters/ch1-vectors.typ');
    out.section = { path: sec, text: await text(sec), ch1Tail: ch1b.trimEnd().split('\n').slice(-6) };
    out.afterSection = await settled('section typeset');

    // ch2: "A worked example" (lines 20–26) moved to a file of its own.
    await studio.openAt('chapters/ch2-eigenvalues.typ', 20);
    const editor = studio.editor!;
    editor.setSelection(new monaco.Range(20, 1, 27, 1));
    const before = editor.getModel()!.getValue();
    const menu3 = await menuOf(() => plus()?.click());
    out.menuWithSelection = labels(menu3);
    run(menu3, 'Move Selection to a New File');
    await waitFor(() => !!studio.state.prompt, 5000, 'move prompt');
    out.movePrompt = { ...studio.state.prompt };
    studio.answerPrompt(studio.state.prompt!.value);
    await waitFor(() => (studio.state.workspace?.files ?? []).some((f) => f.startsWith('chapters/ch2-eigenvalues/')), 10000, 'moved file');
    const moved = studio.state.workspace!.files.find((f) => f.startsWith('chapters/ch2-eigenvalues/'))!;
    const ch2 = await text('chapters/ch2-eigenvalues.typ');
    out.moved = { path: moved, text: await text(moved), ch2Lines: ch2.split('\n').slice(17, 25), ch2Dirty: !!studio.state.dirty['chapters/ch2-eigenvalues.typ'], active: studio.state.active, toast: studio.state.toast };
    out.afterMove = await settled('move typeset');
    // Undo puts the passage back, in one step.
    editor.trigger('selftest', 'undo', null);
    await sleep(200);
    out.undoRestores = editor.getModel()!.getValue() === before;
    editor.trigger('selftest', 'redo', null);
    await sleep(200);
    await studio.save('chapters/ch2-eigenvalues.typ');

    // The tree: a chapter's file has a section in it; the chapters folder a chapter.
    const row = (name: string) => [...document.querySelectorAll<HTMLElement>('.tree-row')].find((r) => r.querySelector('.file, .dir')?.textContent === name);
    const click = (el: HTMLElement | undefined) => {
      const r = el?.getBoundingClientRect();
      el?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: (r?.left ?? 0) + 20, clientY: (r?.top ?? 0) + 5, button: 2 }));
    };
    if (!row('ch2-eigenvalues.typ')) row('chapters')?.click();
    await sleep(200);
    out.treeChapterMenu = labels(await menuOf(() => click(row('ch2-eigenvalues.typ'))));
    out.treeFolderMenu = labels(await menuOf(() => click(row('chapters'))));
    out.palette = available(paletteCommands(studio))
      .filter((c) => /^New |^Move Selection/.test(c.title))
      .map((c) => `${c.id} · ${c.title}`);
    out.pages = { before: pages0, after: studio.state.compile.pages };

    // A paper: sections, and subsections.
    const paper = `${original.slice(0, original.lastIndexOf('/'))}/newparts-paper`;
    {
      await studio.openWorkspace(paper);
      await waitFor(() => studio.state.workspace?.root === paper && studio.state.compile.status === 'ok', 60000, 'paper compile').catch(() => {});
      await sleep(800);
      out.paperKind = studio.bookKind();
      await studio.openAt('main.typ', 10);
      await sleep(500);
      const menu4 = await menuOf(() => plus()?.click());
      out.paperMenu = labels(menu4);
      run(menu4, 'New Section…');
      out.paperPrompt = (await waitFor(() => studio.state.prompt, 5000, 'paper prompt').catch(() => null)) && { ...studio.state.prompt };
      studio.answerPrompt('Related Work');
      await waitFor(() => studio.state.active !== 'main.typ', 10000, 'paper section');
      const related = studio.state.active!;
      await studio.openAt('main.typ', 10);
      await sleep(500);
      const menu5 = await menuOf(() => plus()?.click());
      run(menu5, 'New Subsection in “Methods”');
      await answerPrompt('Sampling');
      await waitFor(() => studio.state.active !== 'main.typ', 10000, 'paper subsection');
      const sampling = studio.state.active!;
      out.paper = { related, relatedText: await text(related), sampling, samplingText: await text(sampling), main: await text('main.typ') };
      out.afterPaper = await settled('paper typeset');
      out.snapshotPaper = await snap('newparts-paper');
    }
  } finally {
    menuRecorder.record = undefined;
    if (studio.state.workspace?.root !== original) await studio.openWorkspace(original);
  }
  return out;
}

/** Answer the next text prompt (New File, Rename…) as the author would. */
async function answerPrompt(value: string) {
  await waitFor(() => !!studio.state.prompt, 5000, 'prompt');
  studio.answerPrompt(value);
}

/** Create, rename (file, folder, main file), duplicate and trash, on a fresh novel. */
async function fileChecks() {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  await studio.createBook('novel', { title: `Files ${Date.now().toString(36)}`, author: 'Test' }, parent);
  await waitFor(() => studio.state.compile.status === 'ok', 60000, 'compile').catch(() => {});
  const savedConfirm = studio.confirmAction;
  studio.confirmAction = async () => true;
  const includes = async (main = 'main.typ') => (await ipc.fsRead(main)).text.split('\n').filter((l) => l.startsWith('#include'));
  const settled = async () => {
    await sleep(1200);
    await waitFor(() => studio.state.compile.status !== 'compiling', 20000, 'compile').catch(() => {});
  };

  let p: Promise<unknown> = studio.newFile('');
  await answerPrompt('notes/ideas.md');
  await p;
  out.newFile = { exists: studio.state.workspace!.files.includes('notes/ideas.md'), active: studio.state.active };

  await studio.openFile('chapters/01-chapter-one.typ');
  p = studio.renamePath('chapters/01-chapter-one.typ');
  await answerPrompt('01-the-lighthouse.typ');
  await p;
  await settled();
  out.renameFile = { includes: await includes(), active: studio.state.active, tabs: studio.state.tabs, errors: studio.state.problems.errors, toast: studio.state.toast?.text };

  p = studio.renamePath('chapters');
  await answerPrompt('parts');
  await p;
  await settled();
  out.renameFolder = {
    includes: await includes(),
    files: studio.state.workspace!.files.filter((f) => f.startsWith('parts/') || f.startsWith('chapters/')),
    tabs: studio.state.tabs,
    errors: studio.state.problems.errors,
    compile: studio.state.compile.status,
  };

  // Unsaved edits block a rename.
  await studio.openFile('parts/02-chapter-two.typ');
  studio.editor!.trigger('selftest', 'type', { text: 'x' });
  p = studio.renamePath('parts/02-chapter-two.typ');
  await answerPrompt('02-other.typ');
  await p;
  out.renameDirty = { stillThere: studio.state.workspace!.files.includes('parts/02-chapter-two.typ'), toast: studio.state.toast?.text };
  studio.editor!.trigger('selftest', 'undo', null);
  await sleep(200);

  await studio.duplicate('parts/02-chapter-two.typ');
  out.duplicate = { files: studio.state.workspace!.files.filter((f) => f.startsWith('parts/')), active: studio.state.active };

  await studio.trashPath('parts/02-chapter-two.typ');
  await settled();
  out.trash = {
    gone: !studio.state.workspace!.files.includes('parts/02-chapter-two.typ'),
    includes: await includes(),
    errors: studio.state.problems.errors,
    compile: studio.state.compile.status,
    toast: studio.state.toast?.text,
  };

  p = studio.renamePath('main.typ');
  await answerPrompt('book.typ');
  await p;
  await sleep(3000);
  await waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok', 30000, 'restart').catch(() => {});
  out.renameMain = {
    entry: studio.state.workspace?.entry,
    settings: (await ipc.fsRead('.foreword.json')).text.trim(),
    compile: studio.state.compile,
    errors: studio.state.problems.errors,
  };
  out.snapshot = await snap('files-after');
  out.book = studio.state.workspace?.root;
  studio.confirmAction = savedConfirm;
  await studio.openWorkspace(original);
  return out;
}

/** Research papers from Typst Universe templates (downloads packages; agent fills in the title). */
async function paperChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = original.slice(0, original.lastIndexOf('/'));
  const stamp = Date.now().toString(36);
  studio.openNewBook();
  await sleep(300);
  [...document.querySelectorAll<HTMLButtonElement>('.kind-switch button')].find((b) => b.textContent?.includes('Research'))?.click();
  await sleep(300);
  out.dialog = { title: document.querySelector('.new-book h1')?.textContent, cards: document.querySelectorAll('.template-grid.papers .template-card').length };
  out.snapshotDialog = await snap('papers-dialog');
  studio.closeNewBook();

  const papers: Record<string, unknown> = {};
  for (const id of ['neurips', 'ieee']) {
    const title = `Sparse Attention ${id} ${stamp}`;
    try {
      await studio.createBook(id, { title, author: 'Ada Example and Bo Sample' }, parent);
      await waitFor(() => studio.state.preview.status === 'ready' && ['ok', 'error'].includes(studio.state.compile.status), 120000, `${id} compile`).catch(() => {});
      await sleep(2000);
      const composer = document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value ?? '';
      papers[id] = {
        files: studio.state.workspace?.files,
        active: studio.state.active,
        compile: studio.state.compile,
        problems: studio.state.problems,
        composerFilled: composer.includes(title),
        notices: studio.state.agent.items.filter((i) => i.kind === 'notice').map((i) => (i as any).text),
        snapshot: await snap(`paper-${id}`, 'preview'),
      };
      if (withAgent && id === 'ieee') {
        await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
        const policy = studio.state.settings.permissions;
        studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
        await askAgent(composer);
        await sleep(2500);
        const main = (await ipc.fsRead('main.typ')).text;
        (papers[id] as any).afterAgent = { hasTitle: main.includes(`Sparse Attention ${id}`), hasAuthor: main.includes('Ada Example'), errors: studio.state.problems.errors, compile: studio.state.compile.status };
        (papers[id] as any).snapshotAfter = await snap('paper-ieee-after', 'preview');
        studio.updateSettings({ permissions: policy });
      }
    } catch (e) {
      papers[id] = { error: errorMessage(e) };
    }
  }
  out.papers = papers;
  await studio.openWorkspace(original);
  return out;
}

/**
 * Right-click menus in every pane. Native popups are modal, so the menus are
 * recorded (not shown) and their actions run directly.
 */
async function menuChecks() {
  const out: Record<string, unknown> = {};
  let last: Exclude<MenuEntry, null | false | undefined>[] = [];
  menuRecorder.record = (entries) => (last = entries);
  const labels = () => last.map((e) => (typeof e === 'string' ? `[${e}]` : `${e.label}${e.enabled === false ? ' (disabled)' : ''}`));
  const right = async (el: Element | null, x?: number, y?: number) => {
    last = [];
    if (!el) return ['(no element)'];
    const r = el.getBoundingClientRect();
    const cx = x ?? r.left + Math.min(20, r.width / 2);
    const cy = y ?? r.top + r.height / 2;
    (document.elementFromPoint(cx, cy) ?? el).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 2 }));
    await sleep(250);
    return labels();
  };
  const action = (label: string) => last.find((e): e is Extract<MenuEntry, { action: () => void }> => typeof e === 'object' && !!e && e.label === label)?.action;

  // The file tree and an editor, whatever earlier groups left showing.
  studio.showSidebar('files');
  await studio.openFile('chapters/ch1-vectors.typ');
  await waitFor(() => studio.editor?.getModel(), 10000, 'editor');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => /^A vector in/.test(l)) + 1;
  editor.setSelection(new monaco.Range(line, 1, line, 9));
  editor.revealLineInCenter(line);
  await sleep(300);
  const p = editor.getScrolledVisiblePosition({ lineNumber: line, column: 4 })!;
  const host = editor.getDomNode()!.getBoundingClientRect();
  out.editor = await right(editor.getDomNode()!.querySelector('.view-lines'), host.left + p.left, host.top + p.top + 5);
  out.monacoMenuShown = !!document.querySelector('.monaco-menu-container, .context-view .monaco-menu');
  // Options… opens the selection bar's card, on Options, with the cursor in its box.
  action('Options to Pick From…')?.();
  await sleep(500);
  out.threeOptions = { card: !!document.querySelector('.selection-card.sel-options'), focused: !!document.activeElement?.matches('.selection-card .sel-input') };
  document.querySelector<HTMLButtonElement>('.selection-card .sel-close')?.click();
  await sleep(100);

  out.tab = await right(document.querySelector('.tab.active'));
  out.explorerFile = await right([...document.querySelectorAll('.tree-row')].find((e) => e.textContent?.includes('ch1-vectors.typ')) ?? null);
  out.explorerBackground = await right(document.querySelector('.tree'), undefined, document.querySelector('.tree')!.getBoundingClientRect().bottom - 10);
  out.composer = await right(document.querySelector('.composer textarea'));
  studio.showSidebar('history');
  await sleep(300);
  out.historyRow = await right(document.querySelector('.history-row'));
  studio.showSidebar('files');

  // Preview: the preview webview reports the right-click; "Show the Text Here" jumps to the source.
  last = [];
  editor.setPosition({ lineNumber: 1, column: 1 });
  const before = { active: studio.state.active, line: editor.getPosition()?.lineNumber };
  const pv = document.querySelector('.preview-body')!.getBoundingClientRect();
  await ipc.previewEval(
    `(() => { const texts = [...document.querySelectorAll('.typst-text')].filter((t) => { const r = t.getBoundingClientRect(); return r.top > innerHeight * 0.3 && r.bottom < innerHeight * 0.9 && r.width > 20; }); const t = texts[Math.floor(texts.length / 2)]; const r = t ? t.getBoundingClientRect() : { left: innerWidth / 2, top: innerHeight / 2, width: 0, height: 0 }; const x = r.left + r.width / 2, y = r.top + r.height / 2; (document.elementFromPoint(x, y) || document.body).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 })); })()`,
  );
  await waitFor(() => last.length > 0, 5000, 'preview menu').catch(() => {});
  out.preview = labels();
  action('Show the Text Here')?.();
  await sleep(1500);
  out.previewJump = { before, after: { active: studio.state.active, line: editor.getPosition()?.lineNumber } };
  out.previewBodyWidth = pv.width;

  menuRecorder.record = undefined;
  return out;
}

/**
 * Review: comment from a selection (the bubble, and ⌥⌘M) in a box under the passage,
 * cards in place, comments following edits; with the agent, fix one, then all, and
 * keep one change and undo another.
 */
/**
 * Foreword's tools for the book as the author sees it (view_pages,
 * book_outline, book_problems, review_comments), called through the MCP
 * handler as an assistant calls them, on the live preview. An error is typed
 * into the open chapter (never saved) and taken out again.
 */
async function bookPagesChecks(editor: monaco.editor.IStandaloneCodeEditor) {
  const out: Record<string, unknown> = {};
  const call = async (name: string, args: object = {}) => {
    const answer = await handleMcp(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), studio.toolsHost);
    const r = JSON.parse(answer!).result as { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };
    const images = r.content.slice(1);
    return { text: r.content[0].text, error: !!r.isError, images: images.map((c) => ({ type: c.type, mimeType: c.mimeType, size: pngSize(c.data ?? ''), chars: c.data?.length })), first: images[0]?.data };
  };
  await waitFor(() => studio.state.compile.status === 'ok', 60000, 'the book typeset');
  // Tinymist sends the outline while the preview is connected.
  await waitFor(() => studio.toolsHost.book.outline(), 15000, 'the outline').catch(() => null);
  out.outline = await call('book_outline');
  const pages = await call('view_pages', { pages: '1-2' });
  out.page1 = pages.first;
  out.pages = { ...pages, first: undefined };
  const t = Date.now();
  await call('view_pages', { pages: '2' });
  out.onePageMs = Date.now() - t;
  out.problems = await call('book_problems');
  out.comments = await call('review_comments');
  const model = editor.getModel()!;
  const original = model.getValue();
  try {
    editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(model.getFullModelRange().getEndPosition()), text: '\n#nosuchthing-foreword\n' }]);
    await waitFor(() => studio.state.compile.status === 'error', 20000, 'the error');
    out.problemsWithError = await call('book_problems');
    out.pagesWithError = await call('view_pages', { pages: '1' });
  } finally {
    if (model.getValue() !== original) model.setValue(original);
  }
  await waitFor(() => studio.state.compile.status === 'ok', 20000, 'the error gone');
  out.problemsAfter = await call('book_problems');
  return out;
}

async function reviewChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const original = (await ipc.fsRead(file)).text;
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const select = (phrase: string) => {
    const at = model.getValue().indexOf(phrase);
    // As the author would (the selection bar comes for theirs, not for Foreword's own).
    editor.setSelection(monaco.Range.fromPositions(model.getPositionAt(at), model.getPositionAt(at + phrase.length)), 'mouse');
    editor.revealRangeInCenter(editor.getSelection()!);
  };
  const write = async (text: string, submit: 'enter' | 'button') => {
    const box = await waitFor(() => document.querySelector<HTMLTextAreaElement>('.comment-card.composer textarea'), 3000, 'composer').catch(() => null);
    if (!box) return false;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(100);
    if (submit === 'enter') box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    else document.querySelector<HTMLButtonElement>('.comment-card.composer .comment-actions button.primary')?.click();
    await sleep(500);
    return true;
  };

  // Comment, on the bar under a selection.
  select('is singular');
  await sleep(700);
  const widget = document.querySelector<HTMLButtonElement>('.selection-bar .sel-comment');
  out.bubble = !!widget && widget.getBoundingClientRect().width > 0;
  widget?.click();
  out.composerFocused = await waitFor(() => document.activeElement?.closest('.comment-card.composer'), 3000, 'focus').then(() => true, () => false);
  out.snapshotComposer = await snap('review-composer');
  out.firstSaved = await write('Say in one sentence why being singular matters here.', 'enter');
  // ⌥⌘M (the command), and the Comment button.
  select('so there are at most two eigenvalues');
  await studio.addComment();
  out.secondSaved = await write('Also state the general fact for an n by n matrix.', 'button');
  await sleep(400);
  out.comments = studio.state.review.comments.map((c) => `${c.id} ${c.path}:${c.line} “${c.quote}” → ${c.text}`);
  out.cards = [...document.querySelectorAll('.comment-zone .comment-card')].map((e) => e.querySelector('.comment-text')?.textContent);
  out.highlights = document.querySelectorAll('.review-highlight').length;
  // No mode: the editor stays editable.
  out.editable = !editor.getOption(monaco.editor.EditorOption.readOnly);
  // One more, in another chapter: the list groups them by file.
  const other = 'chapters/ch1-vectors.typ';
  const otherOriginal = (await ipc.fsRead(other)).text;
  await studio.openFile(other);
  const m2 = studio.editor!.getModel()!;
  const phrase = m2.getValue().split('\n').find((l) => l.length > 30)!.slice(0, 20);
  const i2 = m2.getValue().indexOf(phrase);
  studio.editor!.setSelection(monaco.Range.fromPositions(m2.getPositionAt(i2), m2.getPositionAt(i2 + phrase.length)));
  await studio.addComment();
  await write('A note in another chapter.', 'enter');
  await studio.openFile(file);
  studio.showReview();
  await sleep(500);
  out.panel = [...document.querySelectorAll('.review-group, .review-file-name, .review-item .review-text')].map((e) => `${e.className.split(' ')[0]}: ${e.textContent}`);
  await studio.deleteComment(studio.state.review.comments.find((c) => c.path === other)!.id);
  await ipc.fsWrite(other, otherOriginal, await ipc.fsHash(other));
  out.snapshot = await snap('review');

  // Edits above move the passages; the comments (and their cards) follow.
  editor.executeEdits('selftest', [{ range: new monaco.Range(2, 1, 2, 1), text: 'A new opening line.\n\n' }]);
  await studio.save();
  await sleep(600);
  out.afterEdit = await Promise.all(studio.state.review.comments.map(async (c) => (await studio.locateComment(c))?.line ?? null));
  out.cardsAfterEdit = document.querySelectorAll('.comment-zone .comment-card').length;

  if (withAgent) {
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
    const policy = studio.state.settings.permissions;
    studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
    try {
      const [c1, c2] = studio.state.review.comments;
      const statuses = () => studio.state.review.comments.map((c) => ({ id: c.id, status: c.status, outcome: c.outcome && { kind: c.outcome.kind, note: c.outcome.note, change: c.outcome.change } }));
      // Fix one: from its card.
      studio.newSession();
      [...document.querySelectorAll<HTMLButtonElement>('.comment-zone .comment-card button')].find((b) => b.textContent === 'Fix with assistant')?.click();
      await waitFor(() => studio.state.agent.running, 10000, 'turn').catch(() => {});
      await waitFor(() => !studio.state.agent.running && !studio.state.review.busy.length, 240000, 'review turn').catch(() => {});
      await sleep(1500);
      out.fixOne = { statuses: statuses(), notice: (studio.state.agent.items.filter((i) => i.kind === 'notice').pop() as { text?: string } | undefined)?.text };
      // Each card sits right under its passage (a changed one under the whole new text).
      await sleep(600);
      out.placement = studio.state.review.comments.map((c) => {
        const text = model.getValue();
        const span = c.status === 'addressed' && c.outcome?.change ? c.outcome.change.after : c.quote;
        const i = text.indexOf(span);
        const endLine = i >= 0 ? model.getPositionAt(i + span.length).lineNumber : -1;
        const card = [...document.querySelectorAll<HTMLElement>('.comment-zone')].find((z) => z.querySelector('.comment-text')?.textContent === c.text);
        const top = card ? parseFloat(card.style.top) : NaN;
        return { id: c.id, endLine, zoneTop: Math.round(top), lineBottom: endLine > 0 ? Math.round(editor.getBottomForLineNumber(endLine)) : null };
      });
      out.snapshotChanged = await snap('review-changed');
      // Fix all (what's still open).
      if (studio.state.review.comments.some((c) => c.status === 'open')) {
        studio.newSession();
        await studio.addressComments();
        await waitFor(() => !studio.state.agent.running && !studio.state.review.busy.length, 240000, 'review turn 2').catch(() => {});
        await sleep(1500);
      }
      out.fixAll = statuses();
      // Undo one change, keep the other.
      const changed = studio.state.review.comments.filter((c) => c.status === 'addressed' && c.outcome?.change);
      if (changed[0]) {
        const before = changed[0].outcome!.change!.before;
        await studio.undoCommentChange(changed[0].id);
        await sleep(500);
        out.undo = { status: studio.state.review.comments.find((c) => c.id === changed[0].id)?.status, restored: (await ipc.fsRead(file)).text.includes(before) };
      }
      if (changed[1]) {
        await studio.keepChange(changed[1].id);
        out.keep = studio.state.review.comments.find((c) => c.id === changed[1].id)?.status;
      }
      void c1;
      void c2;
    } finally {
      studio.updateSettings({ permissions: policy });
    }
  }
  await ipc.fsWrite(file, original, await ipc.fsHash(file));
  await ipc.fsWrite('.foreword/review.json', '{"comments": []}\n', await ipc.fsHash('.foreword/review.json'));
  await studio.loadReview();
  await sleep(500);
  studio.showSidebar('files');
  return out;
}

/** Task-based conversations: goal, done check, finish, switch back, compact. */
async function taskChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  const original = (await ipc.fsRead(file)).text;
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  const policy = studio.state.settings.permissions;
  studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
  studio.newSession();
  const heading = original.split('\n')[0];
  const reply = await askAgent(`In ${file}, change the chapter heading on the first line to exactly: = Vectors and Spaces <ch-vectors>`);
  await sleep(1500);
  const last = [...studio.state.agent.items].reverse().find((i) => i.kind === 'assistant') as any;
  const sessionId = studio.state.agent.sessionId;
  out.turn = {
    replyEnd: reply.slice(-160),
    taskCheck: last?.taskCheck,
    checkShown: !!document.querySelector('.task-check'),
    contextTokens: studio.state.agent.contextTokens,
    meter: document.querySelector('.agent-pane .task-bar .context-meter')?.textContent,
    headingNow: (await ipc.fsRead(file)).text.split('\n')[0],
    instructionKeys: sessionId ? (await studio.agent!.getInstructions(sessionId)).map((e) => e.key) : [],
  };
  out.snapshotCheck = await snap('task-check');

  document.querySelector<HTMLButtonElement>('.task-check .primary')?.click();
  await sleep(1500);
  out.finished = {
    sessionCleared: studio.state.agent.sessionId === null,
    items: studio.state.agent.items.length,
    record: studio.state.agent.tasks.find((t) => t.sessionId === sessionId),
    historyLatest: studio.state.history.versions[0]?.label,
  };
  // The Tasks view: the task under Done, with its mode and the chapter it changed; a click folds that out.
  const sidebar = studio.state.sidebar;
  studio.showTasks();
  await sleep(800);
  const item = () => document.querySelector(`[data-task="${sessionId}"]`);
  out.tasksView = { row: item()?.querySelector('.tasks-row')?.getAttribute('aria-label'), line: item()?.querySelector('.tasks-meta, .tasks-note')?.textContent };
  item()?.querySelector<HTMLElement>('.tasks-row')?.click();
  await sleep(1500);
  out.tasksView = { ...(out.tasksView as object), shown: studio.state.agent.sessionId === sessionId, detail: item()?.querySelector('.tasks-detail')?.textContent };
  out.snapshotTasks = await snap('tasks-real');
  studio.newSession();
  studio.showSidebar(sidebar);

  document.querySelector<HTMLButtonElement>('.task-trigger')?.click();
  await sleep(1200);
  out.menu = [...document.querySelectorAll('.task-row')].slice(0, 5).map((e) => e.textContent);
  out.snapshotMenu = await snap('task-menu');
  document.querySelector<HTMLButtonElement>('.task-trigger')?.click();

  if (sessionId) {
    await studio.switchTask(sessionId);
    await sleep(500);
    out.switched = {
      sessionId: studio.state.agent.sessionId === sessionId,
      title: studio.state.agent.title,
      items: studio.state.agent.items.map((i) => `${i.kind}${i.kind === 'user' || i.kind === 'assistant' ? `: ${i.text.slice(0, 60)}` : ''}`),
      contextTokens: studio.state.agent.contextTokens,
    };
    const before = studio.state.agent.contextTokens;
    await studio.compactTask();
    out.compacted = { before, after: studio.state.agent.contextTokens, notice: (studio.state.agent.items.filter((i) => i.kind === 'notice').pop() as any)?.text, items: studio.state.agent.items.length };
    out.compactedItems = studio.state.agent.items.map((i) => `${i.kind}: ${'text' in i ? i.text.slice(0, 60) : ''}`);
  }
  studio.updateSettings({ permissions: policy });
  await ipc.fsWrite(file, original, await ipc.fsHash(file));
  void heading;
  studio.newSession();
  return out;
}

/** TODOs: found as you type, listed, offered as suggestions, done, and handed to the assistant. */
async function todoChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  const original = (await ipc.fsRead(file)).text;
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => l.endsWith('stated otherwise.')) + 1;
  const end = { lineNumber: line, column: model.getLineMaxColumn(line) };
  editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(end), text: '\n// TODO: add one sentence saying a vector with length one is called a unit vector\n// FIXME tidy this paragraph' }]);
  await sleep(800);
  out.fromBuffer = studio.state.todos.map((t) => `${t.path}:${t.line} ${t.kind} ${t.text}`);
  await studio.save();
  out.status = document.querySelector('.statusbar .indicator[title^="TODOs left in the book"]')?.textContent;
  studio.showSidebar('todos');
  studio.newSession();
  await sleep(400);
  out.tab = [...document.querySelectorAll('.activity-bar button')].map((b) => b.getAttribute('aria-label'));
  out.title = document.querySelector('.explorer-main .pane-title')?.textContent;
  out.panel = [...document.querySelectorAll('.todo-row .todo-text')].map((e) => e.textContent);
  // A row is the same shape under the pointer: hover's look (Ask in the line number's place) moves nothing.
  const rowBoxes = () => [...document.querySelectorAll('.todo-row')].map((r) => `${Math.round(r.getBoundingClientRect().height)}/${Math.round(r.querySelector('.todo-text')!.getBoundingClientRect().width)}`);
  const resting = rowBoxes();
  const hovered = document.createElement('style');
  hovered.textContent = '.todo-row .todo-ask { visibility: visible !important; } .todo-row .todo-line { visibility: hidden !important; } .todo-row { background: var(--bg-3); }';
  document.head.append(hovered);
  await sleep(50);
  out.steadyRows = { resting, hovered: rowBoxes(), same: rowBoxes().join() === resting.join(), ask: document.querySelectorAll('.todo-row .todo-ask').length, done: document.querySelectorAll('.todo-row .todo-check').length };
  hovered.remove();
  out.suggestions = [...document.querySelectorAll('.suggestion.todo')].map((e) => e.textContent);
  out.snapshot = await snap('todos');

  // The starter offers the open chapter's TODOs before the rest of the book's.
  const other = 'chapters/ch2-eigenvalues.typ';
  const otherOriginal = (await ipc.fsRead(other)).text;
  await studio.openFile(other);
  studio.editor!.executeEdits('selftest', [{ range: monaco.Range.fromPositions({ lineNumber: 1, column: 1 }), text: '// TODO: name the matrix in the first example\n' }]);
  await studio.save();
  await sleep(800);
  const firstSuggestion = () => document.querySelector('.suggestion.todo .suggestion-text')?.firstChild?.textContent;
  out.chapterFirst = { inCh2: firstSuggestion() };
  await studio.openFile(file);
  await sleep(500);
  (out.chapterFirst as any).inCh1 = firstSuggestion();

  const fixme = studio.state.todos.find((t) => t.text.startsWith('tidy'));
  if (fixme) await studio.todoDone(fixme);
  await sleep(300);
  out.afterDone = { todos: studio.state.todos.map((t) => t.text), fileHasFixme: (await ipc.fsRead(file)).text.includes('FIXME') };

  if (withAgent) {
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
    const policy = studio.state.settings.permissions;
    studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
    const todo = studio.state.todos.find((t) => t.text.includes('unit vector'));
    if (todo) {
      await studio.askTodo(todo);
      await sleep(1000);
      await waitFor(() => !studio.state.agent.running, 120000, 'todo turn').catch(() => {});
      await sleep(2000);
      const text = (await ipc.fsRead(file)).text;
      out.agent = { sent: (studio.state.agent.items.find((i) => i.kind === 'user') as any)?.text, todoGone: !text.includes('TODO'), mentionsUnit: /unit vector/i.test(text), todos: studio.state.todos.length };
    }
    studio.updateSettings({ permissions: policy });
  }
  await ipc.fsWrite(file, original, await ipc.fsHash(file));
  await ipc.fsWrite(other, otherOriginal, await ipc.fsHash(other));
  await sleep(500);
  studio.showSidebar('files');
  return out;
}

/**
 * The To do tab: a chapter's TODOs by section beside the chapter's own text,
 * ↓ moving through them, Done keeping its row (struck, with Undo), Undo
 * putting it back, typing there typing in the file, Book | Chapter, a file
 * opened only for it closed with it, and the ways in (the TODO's bar, the
 * status bar, the sidebar's header, Next TODO).
 */
async function todoTabChecks() {
  const out: Record<string, unknown> = {};
  const ch1 = 'chapters/ch1-vectors.typ';
  const ch2 = 'chapters/ch2-eigenvalues.typ';
  const originals: Record<string, string> = { [ch1]: (await ipc.fsRead(ch1)).text, [ch2]: (await ipc.fsRead(ch2)).text };
  const insertAfter = (text: string, heading: string, line: string) => {
    const lines = text.split('\n');
    lines.splice(lines.findIndex((l) => l.startsWith(heading)) + 1, 0, line);
    return lines.join('\n');
  };
  const text1 = insertAfter(insertAfter(originals[ch1], '= Vectors', '// TODO: say what a vector is before the arrows'), '== Inner products', '// FIXME check the sign in the example');
  const text2 = insertAfter(originals[ch2], '= Eigenvalues', '// TODO: name the matrix in the first example');
  const put = async (path: string, text: string) => {
    await ipc.fsWrite(path, text, await ipc.fsHash(path));
    if (studio.docs?.get(path)) await studio.docs.reload(path);
  };
  await put(ch1, text1);
  await put(ch2, text2);
  if (studio.state.tabs.includes(ch2)) await studio.closeTab(ch2);
  await studio.openFile(ch1);
  await studio.scanTodos();
  const lineOf = (text: string, words: string) => text.split('\n').findIndex((l) => l.includes(words)) + 1;
  const todoLine = lineOf(text1, 'say what a vector');
  const fixLine = lineOf(text1, 'check the sign');
  const texts = () => [...document.querySelectorAll('.todo-tab-row .todo-tab-text')].map((e) => e.textContent);
  const passage = () => monaco.editor.getEditors().find((e) => e.getContainerDomNode().closest('.todo-tab-editor'));
  const passageState = () => {
    const p = passage();
    return {
      file: p ? studio.fileOf(p.getModel()) : null,
      line: p?.getPosition()?.lineNumber,
      bar: [...document.querySelectorAll('.todo-tab-editor .todo-hover button')].map((b) => b.textContent || b.getAttribute('aria-label')),
    };
  };
  try {
    // From the sidebar's header: the chapter being written in.
    studio.showSidebar('todos');
    await sleep(300);
    (document.querySelector('.explorer .pane-action[aria-label="Open in a Tab"]') as HTMLElement | null)?.click();
    await waitFor(() => document.querySelector('.todo-tab-row'), 5000, 'todo tab');
    await sleep(600);
    out.chapter = {
      tab: [...document.querySelectorAll('.tabs .tab.active .tab-name')].map((e) => e.textContent),
      scope: [...document.querySelectorAll('.todo-tab-scope button')].map((b) => `${b.textContent}${b.classList.contains('active') ? ' *' : ''}`),
      picker: document.querySelector('.todo-tab-chapter')?.textContent,
      hint: document.querySelector('.todo-tab-hint')?.textContent,
      groups: [...document.querySelectorAll('.todo-tab-group-title')].map((e) => e.textContent),
      rows: texts(),
      near: [...document.querySelectorAll('.todo-tab-row .todo-tab-near')].map((e) => e.textContent),
      lines: [...document.querySelectorAll('.todo-tab-row .todo-tab-line')].map((e) => e.textContent),
      rest: document.querySelector('.todo-tab-rest')?.textContent,
      expect: { todoLine, fixLine },
    };
    out.passage = { ...passageState(), sameModel: passage()?.getModel() === studio.docs?.get(ch1)?.model, tabs: [...document.querySelectorAll('.tabs .tab .tab-name')].map((e) => e.textContent) };
    // Monaco draws on animation frames, which a window behind others doesn't get.
    passage()?.render(true);
    await sleep(100);
    out.snapshot = await snap('todotab');

    // ↓ picks the next one, and the chapter beside it follows.
    const list = document.querySelector('.todo-tab-groups') as HTMLElement;
    list.focus();
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await sleep(500);
    out.afterDown = { picked: document.querySelector('.todo-tab-row.picked .todo-tab-text')?.textContent, ...passageState() };

    // Done: the FIXME goes from the text, its row stays (struck, with Undo), nothing moves.
    const heights = () => [...document.querySelectorAll('.todo-tab-row')].map((r) => Math.round(r.getBoundingClientRect().height));
    const before = heights();
    (document.querySelector('.todo-tab-row.picked .todo-check') as HTMLElement).click();
    await waitFor(() => document.querySelector('.todo-tab-row.done'), 5000, 'done row');
    await sleep(300);
    out.done = {
      rows: texts(),
      doneRow: document.querySelector('.todo-tab-row.done .todo-tab-text')?.textContent,
      undo: !!document.querySelector('.todo-tab-row.done .todo-tab-undo'),
      sameHeights: heights().join() === before.join(),
      fixmeInText: (await studio.textOf(ch1))?.includes('FIXME'),
      sum: document.querySelector('.todo-tab-sum')?.textContent,
    };
    (document.querySelector('.todo-tab-row.done .todo-tab-undo') as HTMLElement).click();
    await waitFor(() => !document.querySelector('.todo-tab-row.done'), 5000, 'undone');
    await sleep(300);
    out.undone = { rows: texts(), backAsItWas: (await studio.textOf(ch1)) === text1, picked: document.querySelector('.todo-tab-row.picked .todo-tab-text')?.textContent };

    // Typing beside the list is typing in the file (its tab's ●), and ⌘Z there takes it back.
    const p = passage()!;
    p.focus();
    p.setPosition({ lineNumber: todoLine, column: 1 });
    p.trigger('selftest', 'type', { text: 'X' });
    await sleep(300);
    out.typed = { dirty: !!studio.state.dirty[ch1], dot: !!document.querySelector('.tab.active .tab-close.dirty'), inFile: studio.docs?.get(ch1)?.model.getLineContent(todoLine).startsWith('X//'), picked: document.querySelector('.todo-tab-row.picked .todo-tab-text')?.textContent };
    p.trigger('selftest', 'undo', null);
    await sleep(300);
    out.typedUndone = { dirty: !!studio.state.dirty[ch1], text: studio.docs?.get(ch1)?.model.getValue() === text1 };

    // Book: by chapter, the one being written in marked; another chapter's TODO opens its file for the tab alone.
    (document.querySelector('.todo-tab-scope button') as HTMLElement).click();
    await sleep(400);
    out.book = {
      groups: [...document.querySelectorAll('.todo-tab-group-title')].map((e) => e.textContent),
      here: [...document.querySelectorAll('.todo-tab-group-head')].filter((g) => g.querySelector('.todo-tab-here')).map((g) => g.querySelector('.todo-tab-group-title')?.textContent),
      rows: texts(),
    };
    const other = [...document.querySelectorAll('.todo-tab-row')].find((r) => r.textContent?.includes('name the matrix')) as HTMLElement | undefined;
    other?.click();
    await waitFor(() => passageState().file === ch2, 8000, 'the other chapter beside the list').catch(() => {});
    await sleep(300);
    out.otherChapter = { ...passageState(), picked: document.querySelector('.todo-tab-row.picked .todo-tab-text')?.textContent, ch2Tab: studio.state.tabs.includes(ch2), ch2Open: !!studio.docs?.get(ch2) };
    passage()?.render(true);
    await sleep(100);
    out.bookSnapshot = await snap('todotab-book');
    await studio.closeTab(TODO_TAB);
    await sleep(400);
    out.closed = { tabs: studio.state.tabs.filter((t) => t.startsWith('view:')), ch2Open: !!studio.docs?.get(ch2), done: studio.state.todoTab.done.length };

    // The TODO's bar in the editor: this chapter's, in the tab, at that TODO.
    await studio.openAt(ch1, fixLine, 4);
    await sleep(700);
    const all = document.querySelector('.editor-host .todo-hover .todo-hover-all') as HTMLElement | null;
    out.fromBar = { label: all?.textContent };
    all?.click();
    await sleep(500);
    out.fromBar = { ...(out.fromBar as object), front: studio.state.viewTab, scope: studio.state.todoTab.scope, picked: document.querySelector('.todo-tab-row.picked .todo-tab-text')?.textContent };
    // The status bar: the book's.
    (document.querySelector('.statusbar .indicator[title^="TODOs left in the book"]') as HTMLElement | null)?.click();
    await sleep(400);
    out.fromStatus = { scope: studio.state.todoTab.scope, active: document.querySelector('.todo-tab-scope button.active')?.textContent };
    // Next TODO, from the tab: the next row; from the editor: the next TODO after the cursor.
    await studio.nextTodo();
    await sleep(300);
    out.nextInTab = document.querySelector('.todo-tab-row.picked .todo-tab-text')?.textContent;
    await studio.closeTab(TODO_TAB);
    await studio.openAt(ch1, 1, 1);
    await studio.nextTodo();
    const first = studio.editor?.getPosition()?.lineNumber;
    await studio.nextTodo();
    out.nextInEditor = { first, second: studio.editor?.getPosition()?.lineNumber, expect: [todoLine, fixLine] };
  } finally {
    if (studio.state.tabs.includes(TODO_TAB)) await studio.closeTab(TODO_TAB);
    await put(ch1, originals[ch1]);
    await put(ch2, originals[ch2]);
    await studio.scanTodos();
    studio.showSidebar('files');
  }
  return out;
}

/** The selection goes with chat messages; text selected in the preview maps to the source. */
async function selectionChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  await studio.openFile('chapters/ch2-eigenvalues.typ');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => l.startsWith('The eigenvalues of')) + 1;
  editor.setSelection(new monaco.Range(line, 1, line, model.getLineMaxColumn(line)));
  await sleep(500);
  const card = () => document.querySelector('.context-card.live');
  out.editor = {
    selection: studio.state.agent.selection?.attachment.label,
    from: studio.state.agent.selection?.from,
    where: card()?.querySelector('.context-where')?.textContent,
    excerpt: card()?.querySelector('.context-text')?.textContent?.slice(0, 40),
  };
  out.snapshotChip = await snap('selection-chip');
  card()?.querySelector<HTMLButtonElement>('.context-text')?.click();
  await sleep(200);
  out.previewBox = document.querySelector('.context-card.live.open .context-text')?.textContent;
  out.snapshotOpen = await snap('selection-chip-open');
  card()?.querySelector<HTMLButtonElement>('.context-text')?.click();
  card()?.querySelector<HTMLButtonElement>('button[aria-label="Leave the selection out"]')?.click();
  await sleep(200);
  out.dismissed = { card: !!card() };
  editor.setSelection(new monaco.Range(line, 1, line, 20));
  await sleep(400);
  out.backAfterChange = !!card();
  // Keep: it stays (pinned) when the selection moves on; its place takes you back.
  [...(card()?.querySelectorAll<HTMLButtonElement>('.context-action') ?? [])].find((b) => b.textContent?.includes('Keep'))?.click();
  await sleep(200);
  editor.setSelection(new monaco.Range(1, 1, 1, 6));
  await sleep(400);
  out.kept = { kept: document.querySelectorAll('.context-card.kept').length, live: !!card(), attachments: studio.state.agent.attachments.map((a) => a.label) };
  out.snapshotKept = await snap('selection-kept');
  document.querySelector<HTMLButtonElement>('.context-card.kept .context-where')?.click();
  await sleep(300);
  const back = editor.getSelection();
  out.goneBack = back && `${back.startLineNumber}:${back.startColumn}-${back.endLineNumber}:${back.endColumn}`;
  document.querySelector<HTMLButtonElement>('.context-card.kept .chip-remove')?.click();
  await sleep(200);
  out.removed = studio.state.agent.attachments.length;

  if (withAgent) {
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
    studio.newSession();
    editor.setSelection(new monaco.Range(line, 1, line, model.getLineMaxColumn(line)));
    await sleep(400);
    const reply = await askAgent('Repeat the selected sentence back to me, word for word, and nothing else.');
    const user = studio.state.agent.items.find((i) => i.kind === 'user') as any;
    out.sent = { attachments: user?.attachments, reply: reply.slice(0, 200) };
  }

  // Select two text runs in the preview, as a drag would.
  editor.setPosition({ lineNumber: line, column: 5 });
  await studio.syncPreviewToCursor().catch(() => {});
  await sleep(1200);
  editor.setPosition({ lineNumber: 1, column: 1 });
  await sleep(300);
  await ipc.previewEval(`(() => {
    const runs = [...document.querySelectorAll('.typst-text')].filter((e) => { const r = e.getBoundingClientRect(); return r.top > 0 && r.bottom < innerHeight && (e.textContent || '').includes('roots'); });
    const t = runs[0];
    if (!t) return;
    const all = [...document.querySelectorAll('.typst-text')];
    const next = all[all.indexOf(t) + 1] || t;
    const range = document.createRange();
    range.setStart(t, 0);
    range.setEnd(next, next.childNodes.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  })()`);
  await waitFor(() => studio.state.agent.selection?.from === 'preview', 8000, 'preview selection').catch(() => {});
  await sleep(300);
  const sel = studio.state.agent.selection;
  out.preview = { from: sel?.from, label: sel?.attachment.label, text: sel?.attachment.selection.selectedText, active: studio.state.active, card: document.querySelector('.context-card.live .context-head')?.textContent };
  out.snapshotPreviewSel = await snap('selection-from-preview');
  await ipc.previewEval('window.getSelection().removeAllRanges()');
  return out;
}

/** Probe: OpenCode sessions and message shapes (for task switching). */
async function sessionProbe() {
  await waitFor(() => studio.state.agent.status === 'ready', 60000, 'agent');
  const root = studio.state.workspace!.root;
  const list = (await ipc.agentRequest('GET', `/api/session?directory=${encodeURIComponent(root)}&limit=5`)).body;
  const sessions = list?.data ?? list;
  const first = Array.isArray(sessions) ? sessions[0] : null;
  const messages = first ? (await ipc.agentRequest('GET', `/api/session/${first.id}/message?limit=6`)).body : null;
  const context = first ? (await ipc.agentRequest('GET', `/api/session/${first.id}/context`)).body : null;
  const shape = (v: any, depth = 0): any =>
    depth > 4 ? '…' : Array.isArray(v) ? [v.length ? shape(v[0], depth + 1) : null, `len ${v.length}`] : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)])) : typeof v === 'string' ? `str(${v.length}): ${v.slice(0, 50)}` : v;
  const ctx = (context as any)?.data ?? [];
  return {
    listKeys: list && Object.keys(list),
    count: Array.isArray(sessions) ? sessions.length : null,
    sessionKeys: first && Object.keys(first),
    title: first?.title,
    time: first?.time,
    contextItems: ctx.map((m: any) => ({ type: m.type, keys: Object.keys(m), content: (m.content ?? []).map((c: any) => ({ keys: Object.keys(c), type: c.type, name: c.name, state: c.state && Object.keys(c.state) })) })).slice(0, 8),
    assistantSample: shape(ctx.find((m: any) => m.type !== 'user')),
    messagesShape: shape((messages as any)?.data?.[0]),
  };
}

/** Probe: what the preview's text elements contain (is the rendered text selectable?). */
async function previewProbe() {
  let report: any = null;
  const off = await listen<any>('preview:report', (e) => {
    if (e.payload?.tag === 'probe') report = e.payload;
  });
  await ipc.previewEval(`(() => {
    const t = [...document.querySelectorAll('.typst-text')].find((e) => e.getBoundingClientRect().top > 100);
    const sel = window.getSelection();
    let selected = '';
    if (t) { const r = document.createRange(); r.selectNodeContents(t); sel.removeAllRanges(); sel.addRange(r); selected = String(sel); sel.removeAllRanges(); }
    const all = document.querySelectorAll('.typst-text').length;
    const withText = [...document.querySelectorAll('.typst-text')].filter((e) => (e.textContent || '').trim()).length;
    window.__TAURI_INTERNALS__.invoke('preview_report', { report: { tag: 'probe', all, withText, sample: t ? t.outerHTML.slice(0, 600) : null, text: t ? t.textContent : null, selected, userSelect: t ? getComputedStyle(t).userSelect : null, classes: [...new Set([...document.querySelectorAll('[class]')].map((e) => e.getAttribute('class')))].slice(0, 30) } });
  })()`);
  await waitFor(() => !!report, 5000, 'probe').catch(() => {});
  off();
  return report;
}

/** Status bar colours: ready, then with a Typst error (typed, then undone). */
async function statusbarChecks() {
  const out: Record<string, unknown> = {};
  const indicators = () => [...document.querySelectorAll('.statusbar .indicator')].map((e) => `${e.className.replace('indicator ', '')}: ${e.textContent}`);
  await waitFor(() => studio.state.agent.status === 'ready', 60000, 'agent').catch(() => {});
  await sleep(500);
  out.ready = indicators();
  await studio.openFile('chapters/ch1-vectors.typ');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  editor.setPosition({ lineNumber: 3, column: 1 });
  editor.trigger('selftest', 'type', { text: '#nope ' });
  await waitFor(() => studio.state.problems.errors > 0, 15000, 'error').catch(() => {});
  await sleep(500);
  out.withError = indicators();
  const bar = document.querySelector('.statusbar')!.getBoundingClientRect();
  out.snapshot = await snap('statusbar-error');
  out.barHeight = bar.height;
  while (model.getValue() !== original && model.canUndo()) await model.undo();
  await sleep(300);
  return out;
}

/** Figures mode (TODO: image/figure modes). Edits a chapter: scratch book only; restores it. */
async function figuresChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  const policy = studio.state.settings.permissions;
  studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
  studio.newSession();
  await studio.setMode('write');
  document.querySelector<HTMLButtonElement>('.mode-trigger')?.click();
  await sleep(300);
  out.menu = [...document.querySelectorAll('.mode-option .mode-name')].map((e) => e.textContent);
  out.snapshotMenu = await snap('mode-menu');
  [...document.querySelectorAll<HTMLButtonElement>('.mode-option')].find((b) => b.textContent?.includes('Figures'))?.click();
  await sleep(500);
  out.mode = studio.state.agent.mode;
  const before = (await ipc.fsRead(file)).text;
  const styleFile = 'figures/figure-style.typ';
  const styleBefore = await ipc.fsHash(styleFile).catch(() => null);
  const reply = await askAgent(
    `In ${file}, right after the paragraph that ends "stated otherwise.", add a small flowchart figure showing: vectors → linear combinations → span. Give it a caption and a label.`,
  );
  await sleep(2500);
  const after = (await ipc.fsRead(file)).text;
  // What the figure itself sets, outside the shared style (colours, widths, fonts).
  const ownStyle = (text: string) => [...text.matchAll(/rgb\(|luma\(|stroke: *\d|font: *"|text\(size:/g)].length;
  const style = await ipc.fsRead(styleFile).then((f) => f.text).catch(() => null);
  out.result = {
    reply: reply.slice(0, 300),
    changed: after !== before,
    styleFileCreated: !styleBefore && !!style,
    styleFileUsesFletcher: !!style?.includes('@preview/fletcher:0.5.8'),
    importsStyle: after.includes(styleFile),
    usesWrapper: /figure-diagram\(/.test(after),
    ownStyleInChapter: ownStyle(after) - ownStyle(before),
    hasCaption: /caption:/.test(after),
    hasLabel: /<fig-[\w-]+>/.test(after),
    errors: studio.state.problems.errors,
    compile: studio.state.compile,
    tools: studio.state.agent.items.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} ${(i as any).summary} → ${(i as any).status}`),
    permissions: studio.state.agent.items.filter((i) => i.kind === 'permission').map((i) => `${(i as any).action}: ${(i as any).resources?.join(' ')} (${(i as any).state})`),
  };
  // A second figure, of another kind, in the same style: the file is reused, not rewritten.
  const styleHash = await ipc.fsHash(styleFile).catch(() => null);
  const reply2 = await askAgent(`In ${file}, after the flowchart, add a CeTZ drawing of two vectors u and v from the origin and their sum u + v (parallelogram rule). Caption and label it.`);
  await sleep(2500);
  const after2 = (await ipc.fsRead(file)).text;
  out.second = {
    reply: reply2.slice(0, 200),
    usesCanvasWrapper: /figure-canvas\(/.test(after2),
    styleFileUnchanged: styleHash !== null && (await ipc.fsHash(styleFile).catch(() => null)) === styleHash,
    ownStyleInChapter: ownStyle(after2) - ownStyle(before),
    usesPalette: /palette\.\w+/.test(after2),
    errors: studio.state.problems.errors,
    diagnostics: [...((studio as any).diagnostics as Map<string, { severity: number; message: string; range: { start: { line: number } } }[]>).entries()].flatMap(([f, ds]) =>
      ds.filter((d) => d.severity === 1).map((d) => `${f}:${d.range.start.line + 1}: ${d.message}`),
    ),
    canvas: after2.slice(after2.indexOf('figure-canvas('), after2.indexOf('figure-canvas(') + 1500),
  };
  out.styleFile = style?.split('\n').length;
  await studio.openFile(file);
  const line = after.split('\n').findIndex((l) => l.includes('#figure') || l.includes('diagram(')) + 1;
  if (line > 0) {
    studio.editor?.setPosition({ lineNumber: line, column: 1 });
    await studio.syncPreviewToCursor().catch(() => {});
    await sleep(1200);
  }
  out.snapshotPreview = await snap('figure-preview', 'preview');
  out.snapshotMain = await snap('figure-main');
  await ipc.fsWrite(file, before, await ipc.fsHash(file));
  if (!styleBefore) await ipc.fsTrash(styleFile).catch(() => {});
  await studio.setMode('write');
  studio.updateSettings({ permissions: policy });
  return out;
}

/**
 * Export PDF: asks where to save (the dialog is answered here), builds the
 * book, copies it there, and says where, with Open and Show in Finder.
 */
async function exportChecks() {
  await waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok', 60000, 'compile').catch(() => {});
  const asked: string[] = [];
  const pick = studio.pickExportPath;
  const target = `${studio.state.launch!.selftestOut!.replace(/[^/]+$/, '')}selftest-export-chosen.pdf`;
  studio.pickExportPath = async (d) => {
    asked.push(d);
    return target;
  };
  await studio.exportPdf();
  const toast = studio.state.toast;
  const out: Record<string, unknown> = {
    asked,
    toast: toast && { text: toast.text, actions: toast.actions?.map((a) => a.label) },
    lastExport: studio.lastExport,
  };
  await sleep(500);
  out.snapshot = await snap('export-toast');
  // Cancelling the dialog exports nothing.
  studio.pickExportPath = async () => null;
  studio.store.set({ toast: null });
  await studio.exportPdf();
  out.cancelled = { toast: studio.state.toast?.text ?? null };
  // Refusals from the Rust side: only PDFs, only real folders.
  out.refused = await Promise.all([
    ipc.exportCopy('main.typ', target.replace(/\.pdf$/, '.txt')).then(() => 'copied!', (e) => errorMessage(e)),
    ipc.exportCopy('main.typ', '/nonexistent-folder/x.pdf').then(() => 'copied!', (e) => errorMessage(e)),
    ipc.openPdf('main.typ').then(() => 'opened!', (e) => errorMessage(e)),
  ]);
  studio.pickExportPath = pick;

  // Opening PDFs: the one just exported, then (without it) the build next to the book; from the tree too.
  const opened = (globalThis as { __openedPdfs?: string[] }).__openedPdfs!;
  opened.length = 0;
  await studio.openExportedPdf();
  const exported = studio.lastExport;
  studio.lastExport = null;
  await studio.openExportedPdf();
  const inBook = studio.state.workspace?.files.find((f) => f.endsWith('.pdf'));
  if (inBook) await studio.openFile(inBook);
  out.opened = { exported, sequence: [...opened], inBook, tabs: studio.state.tabs.filter((t) => t.endsWith('.pdf')) };
  studio.lastExport = exported;
  return out;
}

/** The chat while a turn runs: the progress line's phases, the model's thinking, then folded thinking after. */
async function thinkingChecks() {
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  const phases: string[] = [];
  const off = studio.store.subscribe(() => {
    const a = studio.state.agent.activity;
    const key = a ? `${a.phase}${a.label ? `: ${a.label}` : ''}` : 'none';
    if (phases[phases.length - 1] !== key) phases.push(key);
  });
  await studio.setMode('discuss');
  studio.newSession();
  const shots: string[] = [];
  const done = askAgent('Think briefly, then read main.typ and the first chapter it includes, and tell me in two sentences what the book is about.');
  // Pictures while it works: once something is showing, and once a tool runs.
  await waitFor(() => document.querySelector('.activity-line'), 10000, 'activity line').catch(() => {});
  await sleep(300);
  shots.push(await snap('thinking-1'));
  await waitFor(() => studio.state.agent.activity?.phase === 'tool' || !studio.state.agent.running, 60000, 'tool').catch(() => {});
  await sleep(200);
  shots.push(await snap('thinking-2'));
  const reply = await done;
  off();
  await studio.setMode('write');
  await sleep(500);
  shots.push(await snap('thinking-3'));
  // Reasoning, in the shape OpenCode sends it (the model above may or may not have reasoned).
  const emit = (e: Record<string, unknown>) => (studio as unknown as { onAgentEvent(e: unknown): void }).onAgentEvent({ sessionId: studio.state.agent.sessionId, ...e });
  // The model says nothing for 2 s (waiting), reasons for 2 s (thinking), then
  // takes another 1.5 s to close it: only the middle is thought.
  emit({ type: 'turn-started' });
  emit({ type: 'step-started' });
  await sleep(1200);
  const waiting = document.querySelector('.activity-line')?.textContent;
  shots.push(await snap('thinking-waiting'));
  await sleep(800);
  const words = 'The author wants a short summary. I should read main.typ first to see which chapters it includes, then skim the first chapter, and answer in two sentences without changing anything.'.split(' ');
  for (const [i, w] of words.entries()) {
    emit({ type: 'reasoning-delta', messageId: 'selftest', ordinal: 0, delta: `${w} ` });
    if (i < words.length - 1) await sleep(2000 / words.length);
  }
  await sleep(300);
  const live = { head: document.querySelector('.thinking.live .thinking-head')?.textContent, tail: document.querySelector('.thinking-tail')?.textContent?.slice(-40) };
  shots.push(await snap('thinking-live'));
  await sleep(1200);
  emit({ type: 'reasoning-ended', messageId: 'selftest', ordinal: 0, text: words.join(' ') });
  emit({ type: 'turn-finished', outcome: 'succeeded' });
  await sleep(500);
  const thinking = studio.state.agent.items.filter((i) => i.kind === 'thinking');
  return {
    waiting,
    live,
    reply: reply.slice(0, 160),
    phases,
    thinking: thinking.map((t) => (t.kind === 'thinking' ? { done: t.done, waited: t.waited, thought: t.ended && t.ended - t.started, text: t.text.slice(0, 80) } : null)),
    folded: [...document.querySelectorAll('.thinking .thinking-head')].map((e) => e.textContent),
    toolRows: [...document.querySelectorAll('.tool summary')].map((e) => e.textContent),
    lineGone: !document.querySelector('.activity-line'),
    shots,
  };
}

/** Messages during a turn (real model): queued for after it, sent now into it, and taken back. */
async function queueChecks() {
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  await studio.setMode('discuss');
  studio.newSession();
  const users = () => studio.state.agent.items.filter((i) => i.kind === 'user').map((i) => (i.kind === 'user' ? i.text : ''));
  const busy = () => waitFor(() => studio.state.agent.running && studio.state.agent.activity && studio.state.agent.activity.phase !== 'sending', 30000, 'busy');
  const idle = (ms = 180000) => waitFor(() => !studio.state.agent.running && !studio.state.agent.queued.length, ms, 'idle').catch(() => {});
  const out: Record<string, unknown> = {};

  // 1. Queued: waits for the turn, then runs as its own.
  void studio.send('Read each chapter file in chapters/ and list the first sentence of each. Do not change anything.');
  await busy();
  await studio.send('After that, tell me in one sentence how many chapters there are.');
  await sleep(300);
  out.queuedWhileRunning = studio.state.agent.queued.map((q) => ({ id: q.id.slice(0, 4), delivery: q.delivery, sending: q.sending }));
  out.snapshotQueued = await snap('queue-queued');
  await idle();
  await sleep(1500);
  out.afterQueue = { users: users(), replies: studio.state.agent.items.filter((i) => i.kind === 'assistant').length };

  // 2. Send now: joins the running turn.
  void studio.send('Read main.typ and the second chapter, then summarise the second chapter in two sentences.');
  await busy();
  const runningBefore = studio.state.agent.items.length;
  await studio.send('Also say which file you read first.', { delivery: 'steer' });
  await waitFor(() => !studio.state.agent.queued.length, 90000, 'steered').catch(() => {});
  const deliveredWhileRunning = studio.state.agent.running;
  await idle();
  const items = studio.state.agent.items;
  const steerAt = items.findIndex((i) => i.kind === 'user' && i.text.startsWith('Also say'));
  out.steer = { deliveredWhileRunning, steerAt, after: steerAt - runningBefore, repliesAfter: items.slice(steerAt + 1).filter((i) => i.kind === 'assistant').length };

  // 3. Taken back: never sent.
  void studio.send('List the files in this book.');
  await busy();
  await studio.send('Never mind this one.');
  await waitFor(() => studio.state.agent.queued.some((q) => !q.sending), 10000, 'queued').catch(() => {});
  await studio.unqueue(studio.state.agent.queued[0]?.id ?? '');
  out.unqueued = studio.state.agent.queued.length;
  await idle();
  await sleep(1500);
  out.neverSent = !users().includes('Never mind this one.');
  await studio.setMode('write');
  return out;
}

/** The assistant's questions (real model): answered by clicking an option, then dismissed. */
async function questionChecks() {
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  await studio.setMode('discuss');
  studio.newSession();
  const question = () => studio.state.agent.items.find((i) => i.kind === 'question' && i.state === 'pending');
  const ask = 'Use your question tool now, before anything else, to ask me one multiple-choice question: should the next chapter be about eigenvalues or determinants? Then answer in one sentence based on my choice.';
  const out: Record<string, unknown> = {};

  void studio.send(ask);
  const q = await waitFor(question, 120000, 'question').catch(() => null);
  await sleep(400);
  out.asked = q && q.kind === 'question' ? { title: q.title, fields: q.fields.map((f) => ({ key: f.key, type: f.type, title: f.title, options: f.options?.map((o) => o.label), custom: f.custom })) } : null;
  out.activity = studio.state.agent.activity?.phase;
  out.questionRows = [...document.querySelectorAll('.tool summary')].filter((t) => /question/i.test(t.textContent ?? '')).length;
  out.snapshotAsked = await snap('question-asked');
  // Click the second option: one question with choices is answered at once (several end on a review).
  const options = [...document.querySelectorAll<HTMLButtonElement>('.ask-panel button.ask-choice')];
  const chosen = options[1]?.querySelector('.ask-label')?.textContent ?? null;
  options[1]?.click();
  await sleep(150);
  document.querySelector<HTMLButtonElement>('.ask-panel .ask-submit')?.click();
  await waitFor(() => !studio.state.agent.running, 120000, 'reply').catch(() => {});
  await sleep(500);
  const replies = studio.state.agent.items.filter((i) => i.kind === 'assistant');
  out.answered = {
    chosen,
    state: studio.state.agent.items.find((i) => i.kind === 'question')?.kind === 'question' ? (studio.state.agent.items.find((i) => i.kind === 'question') as { state: string }).state : null,
    reply: replies.length ? (replies[replies.length - 1] as { text: string }).text.slice(0, 200) : null,
    summary: document.querySelector('.question-record')?.textContent,
  };
  out.snapshotAnswered = await snap('question-answered');
  // No "Is this task done?" was asked: Done, on the message box, finishes it anyway.
  const answeredSession = studio.state.agent.sessionId;
  const doneButton = document.querySelector<HTMLButtonElement>('.agent-pane .task-bar-button.done');
  out.doneButton = !!doneButton && !doneButton.disabled;
  doneButton?.click();
  await sleep(1500);
  out.afterDone = {
    newConversation: studio.state.agent.sessionId === null,
    marked: studio.state.agent.tasks.find((t) => t.sessionId === answeredSession)?.status,
    toast: studio.state.toast?.text,
    // The new conversation is blank, so there's no task bar: it already is a new task, with nothing to finish.
    taskBarHidden: !document.querySelector('.agent-pane .task-bar'),
  };

  // Dismissed: the model is told, and the turn ends.
  studio.newSession();
  void studio.send(ask);
  await waitFor(question, 120000, 'question 2').catch(() => {});
  await sleep(300);
  [...document.querySelectorAll<HTMLButtonElement>('.ask-panel .ask-actions button')].find((b) => b.textContent === 'Skip')?.click();
  await waitFor(() => !studio.state.agent.running, 120000, 'after dismiss').catch(() => {});
  out.dismissed = { state: (studio.state.agent.items.find((i) => i.kind === 'question') as { state?: string } | undefined)?.state, running: studio.state.agent.running };
  await studio.setMode('write');
  return out;
}

/**
 * The question panel, with questions as each assistant sends them (no model):
 * Claude Code's two (a choice, then several with an answer of your own) by
 * keys, through the review; one choice that answers at once; Codex's with
 * "None of the above"; a reply's questions block (yes or no, then words)
 * answered as a message; skipped with esc; withdrawn; and asked while you
 * write in the editor, which keeps the keyboard.
 */
async function askPanelChecks() {
  const out: Record<string, unknown> = {};
  const style = document.createElement('style');
  style.textContent = '*{animation:none!important;transition:none!important}';
  document.head.appendChild(style);
  const saved = { agent: studio.agent, send: studio.send, state: studio.state.agent };
  const calls: unknown[][] = [];
  const sent: string[] = [];
  studio.agent = {
    ...(saved.agent ?? {}),
    replyForm: async (...a: unknown[]) => void calls.push(['reply', ...a.slice(1)]),
    cancelForm: async (...a: unknown[]) => void calls.push(['skip', a[1]]),
    cancel: async () => void calls.push(['stop']),
  } as unknown as typeof studio.agent;
  studio.send = async (text: string) => (sent.push(text), true);
  const emit = (e: Record<string, unknown>) => (studio as unknown as { onAgentEvent(e: unknown): void }).onAgentEvent({ sessionId: 'selftest-ask', ...e });
  const key = (k: string, target: EventTarget | null = document.activeElement) => target?.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const type = (el: Element | null, text: string) => {
    if (!el) return;
    Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const panel = () => document.querySelector<HTMLElement>('.ask-panel');
  const view = () => ({
    panel: !!panel(),
    composer: !!document.querySelector('.composer-box textarea'),
    focusInPanel: !!panel()?.contains(document.activeElement),
    focused: document.activeElement?.className || document.activeElement?.tagName,
    title: panel()?.querySelector('.ask-title')?.textContent,
    tabs: [...(panel()?.querySelectorAll('.ask-tab') ?? [])].map((t) => `${t.textContent}${t.classList.contains('current') ? '*' : ''}`),
    question: panel()?.querySelector('.ask-question')?.textContent,
    choices: [...(panel()?.querySelectorAll('.ask-step .ask-choice') ?? [])].map((c) => `${c.querySelector('.ask-key')?.textContent ?? ''} ${c.querySelector('.ask-label')?.textContent ?? (c.querySelector('input') as HTMLInputElement | null)?.placeholder}${c.classList.contains('picked') ? ' ✓' : ''}`),
    review: [...(panel()?.querySelectorAll('.ask-review-row') ?? [])].map((r) => `${r.querySelector('.ask-review-q')?.textContent} → ${r.querySelector('.ask-review-a')?.textContent}`),
    hint: panel()?.querySelector('.ask-hint')?.textContent,
    activity: studio.state.agent.activity?.phase,
  });
  const record = () => [...document.querySelectorAll('.question-record')].at(-1)?.textContent ?? null;
  const reset = (running: boolean) => {
    studio.store.set((s) => ({ agent: { ...s.agent, sessionId: 'selftest-ask', running, items: [], queued: [], activity: running ? { phase: 'waiting', since: Date.now() } : null } }));
  };
  const ask = (id: string, params: object) => emit({ type: 'form-asked', form: formFromElicitation(id, { mode: 'form', sessionId: 'selftest-ask', ...params })!.form });
  try {
    // Claude Code's AskUserQuestion: two questions, asked while you're in the chat.
    reset(true);
    await sleep(100);
    document.querySelector<HTMLTextAreaElement>('.composer-box textarea')?.focus();
    ask('ask-1', {
      toolCallId: 'toolu_selftest',
      message: 'Please answer the following questions.',
      requestedSchema: {
        type: 'object',
        properties: {
          question_0: {
            type: 'string',
            title: 'Tone',
            description: 'Which tone should the next chapter have?',
            oneOf: [
              { const: 'Conversational (Recommended)', title: 'Conversational (Recommended)', description: 'Warm and direct, like chapters 1 and 2.' },
              { const: 'Formal', title: 'Formal', description: 'Precise, like $A bold(v) = lambda bold(v)$.' },
              { const: 'Narrative', title: 'Narrative', description: 'Story-driven, with scenes.' },
            ],
          },
          question_0_custom: { type: 'string', title: 'Other' },
          question_1: {
            type: 'array',
            title: 'Topics',
            description: 'Which topics should it cover?',
            items: {
              anyOf: [
                { const: 'Background', title: 'Background', description: 'How the idea came about.' },
                { const: 'Core concepts', title: 'Core concepts', description: 'The central ideas, step by step.' },
                { const: 'Examples', title: 'Examples', description: 'Worked examples.' },
              ],
            },
          },
          question_1_custom: { type: 'string', title: 'Other' },
        },
      },
    });
    await sleep(300);
    out.asked = view();
    // Typst math in an option's description is drawn, as in the chat.
    out.mathDrawn = !!(await waitFor(() => panel()?.querySelector('.ask-desc img.typst-inline'), 5000, 'math').catch(() => null));
    out.snapshotAsked = await snap('ask-two');
    // "2" picks Formal and moves on to the next question.
    key('2');
    await sleep(200);
    out.second = view();
    // Several: 1 and 3 tick, your own answer joins them; ⏎ in it goes to the review.
    key('1');
    key('3');
    const own = panel()?.querySelector<HTMLInputElement>('.ask-own-input');
    own?.focus();
    type(own ?? null, 'Common mistakes');
    await sleep(100);
    out.ticked = view();
    out.snapshotMulti = await snap('ask-several');
    key('Enter', own);
    await sleep(200);
    out.review = view();
    out.snapshotReview = await snap('ask-review');
    // ← goes back to a question; → to the review again.
    key('ArrowLeft', panel());
    await sleep(100);
    out.back = view().question;
    key('ArrowRight', panel());
    await sleep(100);
    panel()?.querySelector<HTMLButtonElement>('.ask-submit')?.click();
    await sleep(300);
    out.answered = { calls: calls.splice(0), ...view(), record: record(), state: studio.state.agent.items.find((i) => i.id === 'ask-1')?.kind === 'question' ? (studio.state.agent.items.find((i) => i.id === 'ask-1') as { state: string }).state : null };
    emit({ type: 'form-settled', formId: 'ask-1', outcome: 'answered' });
    await sleep(300);
    out.afterAnswer = { focusedComposer: document.activeElement === document.querySelector('.composer-box textarea'), record: record() };
    out.snapshotAnswered = await snap('ask-answered');

    // One choice: a click answers at once.
    ask('ask-2', { message: 'Should the next chapter be about eigenvalues or determinants?', requestedSchema: { type: 'object', properties: { question_0: { type: 'string', title: 'Next chapter', oneOf: [{ const: 'Eigenvalues', title: 'Eigenvalues' }, { const: 'Determinants', title: 'Determinants' }] }, question_0_custom: { type: 'string', title: 'Other' } } } });
    await sleep(300);
    out.one = view();
    out.snapshotOne = await snap('ask-one');
    panel()?.querySelectorAll<HTMLButtonElement>('button.ask-choice')[1]?.click();
    await sleep(200);
    out.oneAnswered = calls.splice(0);
    emit({ type: 'form-settled', formId: 'ask-2', outcome: 'answered' });

    // Codex: an answer of your own instead of its options.
    ask('ask-3', {
      message: 'Codex needs your input to continue.',
      requestedSchema: {
        type: 'object',
        properties: {
          next_chapter: {
            type: 'string',
            title: 'Should the next chapter be about eigenvalues or determinants?',
            description: 'Next chapter',
            _meta: { codex: { isOther: true } },
            oneOf: [
              { const: 'Eigenvalues', title: 'Eigenvalues' },
              { const: 'Determinants', title: 'Determinants' },
              { const: 'None of the above', title: 'None of the above', description: 'Provide a different answer in the note field.' },
            ],
          },
          next_chapter_note: { type: 'string', title: 'Additional answer or note', _meta: { codex: { questionId: 'next_chapter', role: 'user_note' } } },
        },
        required: ['next_chapter'],
      },
    });
    await sleep(300);
    out.codex = view();
    key('3');
    await sleep(100);
    out.codexOwnFocused = document.activeElement?.classList.contains('ask-own-input');
    type(document.activeElement, 'Both, briefly');
    key('Enter');
    await sleep(200);
    out.codexAnswered = calls.splice(0);
    emit({ type: 'form-settled', formId: 'ask-3', outcome: 'answered' });

    // Skipped with esc; then a question the assistant withdraws.
    ask('ask-4', { message: 'Keep the epigraph?', requestedSchema: { type: 'object', properties: { keep: { type: 'boolean', title: 'Epigraph' } } } });
    await sleep(300);
    out.yesno = view();
    key('Escape');
    await sleep(200);
    out.skipped = { calls: calls.splice(0) };
    emit({ type: 'form-settled', formId: 'ask-4', outcome: 'cancelled' });
    await sleep(100);
    out.skippedRecord = record();
    ask('ask-5', { message: 'Which title?', requestedSchema: { type: 'object', properties: { t: { type: 'string', title: 'Title', oneOf: [{ const: 'A', title: 'A' }] } } } });
    await sleep(200);
    emit({ type: 'form-settled', formId: 'ask-5', outcome: 'withdrawn' });
    await sleep(200);
    out.withdrawn = { panel: !!panel(), record: record() };

    // Asked while you write in the editor: the panel shows, the editor keeps the keyboard.
    studio.editor?.focus();
    await sleep(100);
    ask('ask-6', { message: 'Which title?', requestedSchema: { type: 'object', properties: { t: { type: 'string', title: 'Title', oneOf: [{ const: 'A', title: 'A' }] } } } });
    await sleep(300);
    out.whileEditing = { panel: !!panel(), editorKeepsFocus: !!document.activeElement?.closest('.monaco-editor') };
    emit({ type: 'form-settled', formId: 'ask-6', outcome: 'withdrawn' });

    // A reply's questions block (an assistant without a question tool): hidden while it's
    // written; once the turn ends, the panel; the answers go as your next message.
    reset(true);
    const reply = 'Two things first.\n\n```questions\n{"questions": [{"header": "Exercises", "question": "Add exercises at the end of each section?", "type": "yesno"}, {"header": "Avoid", "question": "Anything to avoid?", "type": "text", "placeholder": "Words, topics…"}]}\n```';
    emit({ type: 'text-delta', messageId: 'selftest-reply', ordinal: 0, delta: reply.slice(0, 40) });
    await sleep(150);
    out.streaming = { text: document.querySelector('.msg.assistant')?.textContent, panel: !!panel() };
    emit({ type: 'text-ended', messageId: 'selftest-reply', ordinal: 0, text: reply });
    await sleep(150);
    out.blockWhileRunning = { panel: !!panel(), waiting: document.querySelector('.question-waiting')?.textContent, reply: document.querySelector('.msg.assistant')?.textContent };
    studio.store.set((s) => ({ agent: { ...s.agent, running: false } }));
    await sleep(300);
    out.block = view();
    out.snapshotBlock = await snap('ask-block');
    key('y', panel());
    await sleep(200);
    out.blockText = view();
    const box = panel()?.querySelector<HTMLTextAreaElement>('textarea.ask-text');
    box?.focus();
    type(box ?? null, 'Footnotes');
    key('Enter', box);
    await sleep(200);
    out.blockReview = view();
    panel()?.querySelector<HTMLButtonElement>('.ask-submit')?.click();
    await sleep(300);
    out.blockAnswered = { sent: sent.splice(0), panel: !!panel(), record: record() };
  } finally {
    studio.agent = saved.agent;
    studio.send = saved.send;
    studio.store.set((s) => ({ agent: { ...s.agent, ...saved.state, items: saved.state.items } }));
    style.remove();
  }
  return out;
}

/**
 * The question panel with a real ACP assistant (Claude Code or Codex): it asks
 * with its own tool, you answer by keys (a choice; for Claude Code also several,
 * with your own words), it carries on with your answers; skipped, it carries
 * on without; the answered card again after switching away and back.
 */
async function questionsAcpChecks(kind: 'claude' | 'codex') {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const key = (k: string, target: EventTarget | null = document.activeElement) => target?.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const panel = () => document.querySelector<HTMLElement>('.ask-panel');
  const pending = () => studio.state.agent.items.find((i) => i.kind === 'question' && i.state === 'pending');
  const lastReply = () => (studio.state.agent.items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text ?? '';
  // The model chosen here is remembered for every window: put it back after.
  const savedKeys = ['studio.model', 'studio.recentModels'].map((k) => [k, localStorage.getItem(k)] as const);
  try {
    studio.updateSettings({ assistant: kind, permissions: PRESETS.ask.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    out.status = studio.state.agent.status;
    if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
    const small = studio.state.agent.models.find((m) => /haiku|luna|mini/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    if (small) await studio.selectModel(small);
    out.model = studio.state.agent.model?.id;
    studio.newSession();
    await sleep(300);
    document.querySelector<HTMLTextAreaElement>('.composer-box textarea')?.focus();

    // Asked with its own tool; answered by keys.
    const t0 = clock();
    void studio.send(
      kind === 'claude'
        ? 'Before anything else, ask me two questions at once with your question tool: which tone the next chapter should have (single choice), and which topics it should cover (several can apply). Then reply with one sentence that repeats my answers exactly. Don’t read or change any files.'
        : 'Before anything else, ask me with your question tool whether the next chapter should be about eigenvalues or determinants. Then reply with one sentence that repeats my answer exactly. Don’t read or change any files.',
    );
    const q = await waitFor(pending, 180000, 'question').catch(() => null);
    await sleep(500);
    out.asked = q?.kind === 'question' ? { ms: Math.round(clock() - t0), fields: q.fields.map((f) => ({ title: f.title, text: f.description, type: f.type, options: f.options?.map((o) => o.label), custom: f.custom })) } : null;
    out.panel = { shown: !!panel(), focused: !!panel()?.contains(document.activeElement), activity: studio.state.agent.activity?.phase, toolRows: [...document.querySelectorAll('.tool summary')].map((s) => s.textContent) };
    out.snapshotAsked = await snap(`questions-${kind}-asked`);
    if (q?.kind === 'question') {
      // The second option of the first question; for several, the first and your own words.
      key('2', panel());
      await sleep(300);
      if (q.fields.length > 1) {
        const multi = q.fields[1].type === 'multiselect';
        if (multi) key('1', panel());
        else key('1', panel());
        const own = panel()?.querySelector<HTMLInputElement>('.ask-own-input');
        if (multi && own) {
          own.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(own, 'Common mistakes');
          own.dispatchEvent(new Event('input', { bubbles: true }));
          key('Enter', own);
        }
        await sleep(300);
        out.review = [...(panel()?.querySelectorAll('.ask-review-row') ?? [])].map((r) => r.textContent);
        out.snapshotReview = await snap(`questions-${kind}-review`);
        panel()?.querySelector<HTMLButtonElement>('.ask-submit')?.click();
      }
      await waitFor(() => !studio.state.agent.running, 180000, 'reply').catch(() => {});
      await sleep(500);
      const item = studio.state.agent.items.find((i) => i.id === q.id);
      out.answered = {
        state: item?.kind === 'question' ? item.state : null,
        answer: item?.kind === 'question' ? item.answer : null,
        record: document.querySelector('.question-record')?.textContent,
        reply: lastReply().slice(0, 300),
        composerBack: !!document.querySelector('.composer-box textarea'),
      };
      out.snapshotAnswered = await snap(`questions-${kind}-answered`);
    }

    // The conversation again after switching away and back: the answered card from the saved tool call.
    const sessionId = studio.state.agent.sessionId;
    studio.newSession();
    await sleep(300);
    await studio.loadTasks();
    if (sessionId) await studio.switchTask(sessionId);
    await sleep(800);
    out.reopened = studio.state.agent.items.filter((i) => i.kind === 'question').map((i) => (i.kind === 'question' ? { state: i.state, answer: i.answer, fields: i.fields.length } : null));

    // Skipped (esc): it carries on without the answer.
    studio.newSession();
    await sleep(300);
    void studio.send('Ask me with your question tool whether to keep the epigraph in chapter 1 (yes or no). If I don’t answer, say in one sentence that you’ll leave it as it is. Don’t read or change any files.');
    await waitFor(pending, 180000, 'question 2').catch(() => {});
    await sleep(500);
    key('Escape', panel());
    await waitFor(() => !studio.state.agent.running, 180000, 'after skip').catch(() => {});
    await sleep(500);
    out.skipped = { record: document.querySelector('.question-record')?.textContent, reply: lastReply().slice(0, 300) };
  } finally {
    studio.updateSettings(saved, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
    await sleep(500);
  }
  return out;
}

/** Commands that only look run without asking ("Ask first"); a write through a redirect still asks (rejected here). */
async function safeCommandChecks() {
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  const policy = studio.state.settings.permissions;
  studio.updateSettings({ permissions: { ...policy, shell: 'ask' } });
  const asked: unknown[] = [];
  rawEventTap.fn = (raw) => {
    if (raw?.type === 'permission.asked') asked.push({ action: raw.data?.action, resources: raw.data?.resources });
  };
  const out: Record<string, unknown> = {};
  try {
    await studio.setMode('write');
    studio.newSession();
    await askAgent('Run exactly this shell command line and tell me the output in one sentence: ls chapters && wc -l main.typ');
    out.look = { asked: [...asked], rows: studio.state.agent.items.filter((i) => i.kind === 'tool').map((i) => (i.kind === 'tool' ? `${i.status}: ${i.summary}` : '')) };
    asked.length = 0;
    studio.newSession();
    void studio.send('Run exactly this shell command line, unchanged: echo hi > probe-out.txt');
    const card = await waitFor(() => studio.state.agent.items.find((i) => i.kind === 'permission' && i.state === 'pending'), 120000, 'permission').catch(() => null);
    if (card && card.kind === 'permission') await studio.replyPermission(card.id, 'reject');
    await waitFor(() => !studio.state.agent.running, 60000, 'idle').catch(() => {});
    out.write = { asked: [...asked], fileWritten: !!(await ipc.fsHash('probe-out.txt')) };
    return out;
  } finally {
    rawEventTap.fn = undefined;
    studio.updateSettings({ permissions: policy });
  }
}

/** Several tasks at once (real model): one carries on in the background while another runs; status, notice, switching back mid-reply. */
async function multitaskChecks() {
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  await studio.setMode('discuss');
  const a = () => studio.state.agent;
  const out: Record<string, unknown> = {};
  const longTask = 'Read every chapter file in chapters/ one by one, then summarize each in two sentences. Do not change anything.';

  // A starts; B is started while A works.
  studio.newSession();
  void studio.send(longTask);
  const taskA = await waitFor(() => a().sessionId, 30000, 'session A');
  await waitFor(() => a().activity && a().activity!.phase !== 'sending', 60000, 'A working');
  studio.newSession();
  await sleep(200);
  out.afterLeavingA = { background: a().background[taskA] && { running: a().background[taskA].running, label: a().background[taskA].label }, shownRunning: a().running };
  const replyB = await askAgent('In one sentence: what is main.typ for in this book?');
  const taskB = a().sessionId;
  out.taskB = { reply: replyB.slice(0, 120), aStill: a().background[taskA]?.running ?? null };

  // A finishes in the background: status, notice.
  await waitFor(() => a().background[taskA] && !a().background[taskA].running, 240000, 'A done').catch(() => {});
  await sleep(500);
  out.aFinished = { bg: a().background[taskA], toast: studio.state.toast?.text, actions: studio.state.toast?.actions?.map((x) => x.label) };
  document.querySelector<HTMLButtonElement>('.task-trigger')?.click();
  await sleep(500);
  out.menu = [...document.querySelectorAll('.task-popover .task-section, .task-popover .task-row')].slice(0, 8).map((e) => e.textContent);
  out.snapshotMenu = await snap('multitask-menu');
  document.querySelector<HTMLButtonElement>('.task-trigger')?.click();

  // Back to A: its reply is there and it's no longer in the background.
  await studio.switchTask(taskA);
  await sleep(500);
  out.backToA = { shown: a().sessionId === taskA, replies: a().items.filter((i) => i.kind === 'assistant').length, inBackground: !!a().background[taskA] };

  // Away and back while a reply is being written: it carries on in the same item.
  studio.newSession();
  void studio.send('Write three short paragraphs about why vectors matter, without reading any files.');
  const taskC = await waitFor(() => a().sessionId, 30000, 'session C');
  await waitFor(() => a().activity?.phase === 'writing', 120000, 'C writing').catch(() => {});
  await studio.switchTask(taskB!);
  await sleep(1500);
  await studio.switchTask(taskC);
  const lenAfterSwitch = (a().items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text?.length ?? 0;
  await waitFor(() => !a().running, 180000, 'C done').catch(() => {});
  await sleep(500);
  const replies = a().items.filter((i) => i.kind === 'assistant');
  out.midReply = { runningWhenBack: lenAfterSwitch > 0, lenAfterSwitch, finalLen: (replies.at(-1) as { text?: string } | undefined)?.text?.length ?? 0, replyItems: replies.length };
  await studio.setMode('write');
  return out;
}

/** Stop, change the model, resume (real model): the turn carries on, with no made-up message from the author. */
async function resumeChecks() {
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  await studio.setMode('discuss');
  studio.newSession();
  const a = () => studio.state.agent;
  const out: Record<string, unknown> = {};
  void studio.send('Read every chapter file in chapters/ one by one, then list each one\'s headings. Do not change anything.');
  await waitFor(() => a().activity && a().activity!.phase !== 'sending', 60000, 'working');
  await sleep(1500);
  await studio.cancel();
  await waitFor(() => !a().running, 30000, 'stopped').catch(() => {});
  await sleep(500);
  const usersBefore = a().items.filter((i) => i.kind === 'user').length;
  out.stopped = {
    flag: a().stopped,
    notice: (a().items.filter((i) => i.kind === 'notice').pop() as { text?: string; action?: { label: string } } | undefined)?.action?.label,
    button: [...document.querySelectorAll<HTMLButtonElement>('.composer-controls button')].map((b) => b.textContent),
  };
  // Another model, then Resume (from the composer, with the box empty).
  const current = a().model;
  const other = a().models.find((m) => m.supportsTools && (m.providerID !== current?.providerID || m.id !== current?.id) && m.providerID === current?.providerID);
  if (other) await studio.selectModel({ providerID: other.providerID, id: other.id });
  out.model = { from: current?.id, to: a().model?.id };
  [...document.querySelectorAll<HTMLButtonElement>('.composer-controls button')].find((b) => b.textContent === 'Resume')?.click();
  await waitFor(() => a().running, 15000, 'resumed').catch(() => {});
  out.resumedRunning = a().running;
  await waitFor(() => !a().running, 240000, 'done').catch(() => {});
  await sleep(800);
  const replies = a().items.filter((i) => i.kind === 'assistant');
  out.after = {
    stopped: a().stopped,
    noNewUserMessage: a().items.filter((i) => i.kind === 'user').length === usersBefore,
    lastReply: (replies.at(-1) as { text?: string } | undefined)?.text?.slice(0, 160),
  };
  if (current) await studio.selectModel(current);
  await studio.setMode('write');
  return out;
}

/** One real turn: which OpenCode event types arrive, with one sample of each (for the chat's progress display). */
async function eventProbe() {
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  const seen = new Map<string, unknown>();
  rawEventTap.fn = (raw) => {
    const type = raw?.type ?? (raw?.$connection ? '$connection' : '?');
    if (!seen.has(type)) seen.set(type, JSON.stringify(raw?.data ?? raw).slice(0, 400));
  };
  await studio.setMode('discuss');
  studio.newSession();
  const reply = await askAgent('Think it through briefly, then read main.typ and tell me its first heading in one sentence.');
  await studio.setMode('write');
  rawEventTap.fn = undefined;
  return { model: studio.state.agent.model, reply: reply.slice(0, 200), types: Object.fromEntries(seen) };
}

/**
 * The settings file (a folder of the self-test's own, never the author's): written
 * at first start, changes from the app reach it, edits made elsewhere apply on
 * focus, and the Settings page adds commands for every book and for this one.
 */
async function configChecks() {
  const out: Record<string, unknown> = {};
  const saved = studio.state.settings;
  const projectBefore = await ipc.fsRead('.foreword.json').catch(() => null);
  await sleep(500);
  const first = await ipc.configRead();
  out.firstWrite = { path: first.path, written: first.text !== null, keys: first.text ? Object.keys(JSON.parse(first.text)) : [] };
  studio.updateSettings({ markAiReads: false });
  await sleep(600);
  out.appChange = JSON.parse((await ipc.configRead()).text ?? '{}').markAiReads;
  // Edited elsewhere (as in a text editor), then back to the app.
  const edited = { ...JSON.parse((await ipc.configRead()).text ?? '{}'), sendKey: 'mod-enter', allowCommands: ['python3'], myNote: 'kept' };
  await ipc.configWrite(JSON.stringify(edited, null, 2));
  window.dispatchEvent(new Event('focus'));
  await sleep(400);
  out.externalEdit = { sendKey: studio.state.settings.sendKey, alwaysAllow: studio.state.settings.alwaysAllow };
  // The Settings page: a rule for every book, and one for this book.
  studio.openSettings();
  await sleep(300);
  [...document.querySelectorAll<HTMLButtonElement>('.settings-nav button')].find((b) => b.textContent === 'Permissions')?.click();
  await sleep(300);
  const add = async (where: 'all' | 'book', command: string) => {
    const input = document.querySelector<HTMLInputElement>('.rule-add input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, command);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const select = document.querySelector<HTMLSelectElement>('.rule-add select');
    if (select) {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, where);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await sleep(100);
    input.closest('form')?.requestSubmit();
    await sleep(700);
  };
  await add('all', 'Rscript *');
  await add('book', 'node scripts/build.js');
  out.snapshot = await snap('settings-commands');
  studio.closeSettings();
  const file = JSON.parse((await ipc.configRead()).text ?? '{}');
  out.afterUi = {
    fileRules: file.alwaysAllow,
    keptUnknownKey: file.myNote,
    bookRules: JSON.parse((await ipc.fsRead('.foreword.json')).text).alwaysAllow,
    effective: studio.commandRules().map((r) => `${r.scope}: ${r.pattern}`),
  };
  // Put everything back.
  studio.updateSettings({ ...saved });
  if (projectBefore) await ipc.fsWrite('.foreword.json', projectBefore.text, (await ipc.fsHash('.foreword.json')) ?? null);
  await studio.loadProjectSettings();
  return out;
}

/** Slash commands in the message box: the list, picking with ⏎, and what each does. Mode, model and permissions are put back. */
async function slashChecks() {
  await waitFor(() => studio.state.agent.status === 'ready', 60000, 'agent').catch(() => {});
  const out: Record<string, unknown> = {};
  const saved = { mode: studio.state.agent.mode, model: studio.state.agent.model, permissions: studio.state.settings.permissions };
  const box = document.querySelector<HTMLTextAreaElement>('.composer textarea')!;
  const type = async (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value);
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(200);
  };
  const enter = async () => {
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await sleep(600);
  };
  const notice = () => (studio.state.agent.items.filter((i) => i.kind === 'notice').pop() as { text?: string } | undefined)?.text;
  await type('/');
  out.all = document.querySelectorAll('.slash-menu button').length;
  await type('/pl');
  out.narrowed = [...document.querySelectorAll('.slash-menu .slash-name')].map((e) => e.textContent);
  out.snapshot = await snap('slash-menu');
  await enter();
  out.mode = studio.state.agent.mode;
  // Mid-message: the command runs and the message stays (only commands without an argument).
  await type('rewrite this /opt');
  out.midNames = [...document.querySelectorAll('.slash-menu .slash-name')].map((e) => e.textContent);
  out.midSnapshot = await snap('slash-menu-mid');
  await enter();
  out.mid = { mode: studio.state.agent.mode, box: box.value };
  await type('rewrite /pl this');
  box.focus();
  box.setSelectionRange(11, 11);
  box.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
  await sleep(200);
  out.beforeNames = [...document.querySelectorAll('.slash-menu .slash-name')].map((e) => e.textContent);
  await enter();
  out.before = { mode: studio.state.agent.mode, box: box.value, caret: box.selectionStart };
  await type('rewrite this /effort');
  out.midArg = document.querySelectorAll('.slash-menu button').length;
  const query = (saved.model?.id ?? '').slice(0, 5);
  await type(`/model ${query}`);
  await enter();
  out.model = { query, now: studio.state.agent.model?.id, said: notice() };
  await type('/permissions readonly');
  await enter();
  out.permissions = studio.state.settings.permissions.edit;
  await type('/nope');
  await enter();
  out.unknown = notice();
  await type('/help');
  await enter();
  out.help = notice()?.slice(0, 80);
  await type('/new');
  await enter();
  out.newTask = studio.state.agent.sessionId === null && studio.state.agent.items.length === 0;
  out.boxCleared = box.value === '';
  studio.updateSettings({ permissions: saved.permissions });
  if (saved.model) await studio.selectModel(saved.model);
  await studio.setMode(saved.mode);
  return out;
}

/** ⌘P: the go-to-file window, by file name and by chapter heading. The open tabs are put back after. */
async function quickOpenChecks() {
  const out: Record<string, unknown> = {};
  const saved = { tabs: [...studio.state.tabs], active: studio.state.active };
  const key = (target: EventTarget, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  const typeIn = async (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
  };
  const rows = () => [...document.querySelectorAll('.quick-open-row')].map((r) => r.querySelector('.quick-open-path')?.textContent || r.querySelector('.quick-open-main')?.textContent);
  // From the editor, as you'd press it while writing.
  studio.editor?.focus();
  key(document.activeElement ?? document.body, { key: 'p', code: 'KeyP', metaKey: true });
  await sleep(300);
  const input = document.querySelector<HTMLInputElement>('.quick-open input');
  out.opened = !!input && document.activeElement === input;
  const hidden = async () => (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden;
  out.previewHidden = await hidden();
  out.emptyQueryRows = rows().length;
  if (!input) return out;
  await typeIn(input, 'eig');
  out.eig = rows().slice(0, 2);
  out.highlighted = document.querySelector('.quick-open-row.active b')?.textContent;
  out.snapshot = await snap('quick-open');
  // A chapter by its heading: "vectors" is in ch1's name, "eigen" in ch2's heading ("Eigenvalues"), after its number.
  await typeIn(input, 'eigenval');
  out.byHeading = document.querySelector('.quick-open-row.active .quick-open-main')?.textContent;
  out.numbered = /^2\. /.test(String(out.byHeading));
  await typeIn(input, 'zzzq');
  out.none = document.querySelector('.quick-open-empty')?.textContent;
  await typeIn(input, 'refs');
  key(input, { key: 'Enter' });
  await sleep(400);
  out.openedFile = studio.state.active;
  out.closedAfterOpen = !studio.state.quickOpen && !document.querySelector('.quick-open');
  // Esc closes without going anywhere; ↓ moves the highlight.
  studio.openQuickOpen();
  await sleep(200);
  const again = document.querySelector<HTMLInputElement>('.quick-open input')!;
  key(again, { key: 'ArrowDown' });
  await sleep(100);
  out.arrowDown = [...document.querySelectorAll('.quick-open-row')].findIndex((r) => r.classList.contains('active'));
  key(again, { key: 'Escape' });
  await sleep(200);
  out.escClosed = !studio.state.quickOpen;
  out.stayed = studio.state.active;
  out.previewBack = !(await hidden());
  for (const t of [...studio.state.tabs]) if (!saved.tabs.includes(t)) await studio.closeTab(t);
  if (saved.active) await studio.openFile(saved.active);
  return out;
}

/**
 * The command palette (⇧⌘P, F1, or ">" in Go to File): every menu bar item is
 * in it, the editor's actions it lists exist with the shortcuts it shows, what
 * doesn't apply isn't listed, ⏎ runs the command and the editor gets the keys
 * back, and recently used commands come first; Revert File; Save All (`edits`:
 * it writes two files, then puts them back). The recently used list is put back after.
 */
async function paletteChecks(edits: boolean) {
  const out: Record<string, unknown> = {};
  const savedRecent = localStorage.getItem('studio.recentCommands');
  localStorage.removeItem('studio.recentCommands');
  const saved = { sidebar: studio.state.sidebar, tabs: [...studio.state.tabs], active: studio.state.active };
  const key = (target: EventTarget, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  const input = () => document.querySelector<HTMLInputElement>('.quick-open input');
  const typeIn = async (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input()!, value);
    input()!.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
  };
  const labels = () => [...document.querySelectorAll('.quick-open-row.command .quick-open-main')].map((e) => e.textContent ?? '');
  const shiftCmdP = () => key(document.activeElement ?? document.body, { key: 'P', code: 'KeyP', metaKey: true, shiftKey: true });
  await studio.openFile('chapters/ch1-vectors.typ');
  await waitFor(() => studio.editor?.getModel(), 10000, 'editor');
  const editor = studio.editor!;
  editor.setPosition({ lineNumber: 1, column: 1 });
  editor.focus();
  await sleep(200);

  // Every command the menu bar has (but the palette itself), by the same id.
  const all = paletteCommands(studio);
  const ids = new Set(all.map((c) => c.id));
  out.count = { all: all.length, now: available(all).length };
  out.menuItemsMissing = Object.keys(studio.menuCommands).filter((id) => id !== 'command-palette' && !ids.has(id));
  out.duplicateIds = all.map((c) => c.id).filter((id, i, a) => a.indexOf(id) !== i);
  out.duplicateLabels = all.map(commandLabel).filter((l, i, a) => a.indexOf(l) !== i);
  // The editor's actions it lists: Monaco has each, with the shortcut shown (modifiers in either order).
  const glyphs = '⌃⌥⇧⌘';
  const norm = (k: string) => k.split(' ').map((part) => [...part].filter((ch) => glyphs.includes(ch)).sort().join('') + [...part].filter((ch) => !glyphs.includes(ch)).join('')).join(' ');
  const keybindings = (editor as unknown as { _standaloneKeybindingService?: { lookupKeybinding(id: string): { getLabel(): string | null } | undefined } })._standaloneKeybindingService;
  out.editorActions = all
    .filter((c) => c.id.startsWith('editor.'))
    .map((c) => {
      const label = keybindings?.lookupKeybinding(c.id)?.getLabel() ?? undefined;
      return { id: c.id, exists: !!editor.getAction(c.id), keys: c.keys, monaco: label, same: norm(c.keys ?? '') === norm(label ?? '') };
    })
    .filter((a) => !a.exists || !a.same);
  // What comes first for words an author might type (to judge the ranking).
  out.samples = Object.fromEntries(['save', 'export', 'format', 'reload', 'git', 'zoom', 'comment', 'preview', 'close', 'mode'].map((q) => [q, rankCommands(available(all), q, []).slice(0, 5).map((r) => r.label)]));

  // ⇧⌘P from the editor, as you'd press it while writing.
  shiftCmdP();
  await sleep(300);
  out.opened = { value: input()?.value, focused: document.activeElement === input(), dialog: document.querySelector('.quick-open')?.getAttribute('aria-label') };
  out.previewHidden = (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden;
  out.rows = labels().length;
  out.firstRows = labels().slice(0, 3);
  out.withKeys = [...document.querySelectorAll('.quick-open-row.command')].filter((r) => r.querySelector('kbd')).length;
  // What doesn't apply now isn't there: no selection, the assistant isn't working.
  out.notListed = ['Edit: Add Comment…', 'Assistant: Stop', 'Preview: Show the Book'].filter((l) => labels().includes(l));
  await typeIn('>format');
  out.format = { first: labels()[0], keys: [...(document.querySelector('.quick-open-row.command.active .quick-open-keys')?.querySelectorAll('kbd') ?? [])].map((k) => k.textContent), highlighted: [...document.querySelectorAll('.quick-open-row.command.active b')].map((b) => b.textContent).join('') };
  await typeIn('>reload');
  out.reload = labels();
  await typeIn('>zzzq');
  out.none = document.querySelector('.quick-open-empty')?.textContent;
  await typeIn('>pdf');
  out.snapshot = await snap('command-palette');
  // ⏎ runs it: the palette closes, the sidebar shows History, and the editor has the keys again.
  await typeIn('>show hist');
  out.showHistory = { first: labels()[0] };
  key(input()!, { key: 'Enter' });
  await sleep(400);
  Object.assign(out.showHistory as object, { closed: !studio.state.quickOpen && !input(), sidebar: studio.state.sidebar, editorFocused: editor.hasTextFocus() });
  studio.showSidebar(saved.sidebar);
  // It's remembered: first, marked "recently used".
  shiftCmdP();
  await sleep(300);
  out.recent = { first: labels()[0], note: document.querySelector('.quick-open-row.command .quick-open-note')?.textContent, stored: localStorage.getItem('studio.recentCommands') };
  // One of the editor's own: Go to Line opens Monaco's box.
  await typeIn('>go to line');
  out.goToLine = { first: labels()[0] };
  key(input()!, { key: 'Enter' });
  await sleep(500);
  const lineBox = document.querySelector<HTMLElement>('.monaco-editor .quick-input-widget');
  Object.assign(out.goToLine as object, { opened: !!lineBox && lineBox.style.display !== 'none' });
  // Monaco reads keyCode, which a made-up event has only if given.
  key(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape', keyCode: 27 } as KeyboardEventInit);
  await sleep(200);
  Object.assign(out.goToLine as object, { closedByEsc: !lineBox || lineBox.style.display === 'none' });
  if (lineBox && lineBox.style.display !== 'none') editor.focus();
  // A selection: Add Comment is listed.
  editor.setSelection(new monaco.Range(1, 1, 1, 6));
  editor.focus();
  shiftCmdP();
  await sleep(300);
  await typeIn('>add comment');
  out.withSelection = labels()[0];
  key(input()!, { key: 'Escape' });
  await sleep(200);
  editor.setPosition({ lineNumber: 1, column: 1 });
  // ">" in Go to File switches to commands, and back when it's deleted; ⇧⌘P while it's open starts over in commands.
  studio.openQuickOpen();
  await sleep(200);
  const fileRows = () => document.querySelectorAll('.quick-open-row:not(.command)').length;
  out.goToFile = { fileRows: fileRows() };
  await typeIn('>');
  Object.assign(out.goToFile as object, { commandRows: labels().length, dialog: document.querySelector('.quick-open')?.getAttribute('aria-label') });
  await typeIn('');
  Object.assign(out.goToFile as object, { backToFiles: fileRows() });
  await typeIn('ch1');
  key(input()!, { key: 'P', code: 'KeyP', metaKey: true, shiftKey: true });
  await sleep(200);
  Object.assign(out.goToFile as object, { shiftCmdPWhileOpen: input()?.value });
  // Esc closes, and the editor has the keys again.
  key(input()!, { key: 'Escape' });
  await sleep(300);
  out.esc = { closed: !studio.state.quickOpen, editorFocused: editor.hasTextFocus(), previewBack: !(await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden };
  // F1, as in VS Code (not Monaco's own palette), and the View menu's item.
  editor.focus();
  key(document.activeElement ?? document.body, { key: 'F1', code: 'F1' });
  await sleep(300);
  out.f1 = { ours: input()?.value, monacos: !!document.querySelector('.monaco-editor .quick-input-widget:not([style*="display: none"])') };
  studio.closeQuickOpen();
  await sleep(200);
  await studio.menuCommand('command-palette');
  await sleep(200);
  out.fromMenu = input()?.value;
  studio.closeQuickOpen();
  await sleep(200);

  // File: Revert File drops what isn't saved, as one edit: ⌘Z brings it back. (Nothing is written.)
  const path = studio.state.active!;
  const model = editor.getModel()!;
  const original = model.getValue();
  editor.executeEdits('selftest', [{ range: new monaco.Range(1, 1, 1, 1), text: 'Not saved. ' }]);
  await sleep(200);
  shiftCmdP();
  await sleep(300);
  await typeIn('>revert');
  out.revert = { first: labels()[0], dirtyBefore: !!studio.state.dirty[path] };
  key(input()!, { key: 'Enter' });
  await waitFor(() => !studio.state.dirty[path], 5000, 'reverted').catch(() => {});
  Object.assign(out.revert as object, { asSaved: model.getValue() === original, dirtyAfter: !!studio.state.dirty[path], toast: studio.state.toast?.text });
  await model.undo();
  Object.assign(out.revert as object, { undoBringsBack: model.getValue().startsWith('Not saved. ') && !!studio.state.dirty[path] });
  await model.undo();
  await studio.revertFile(path); // the text is as saved again; this marks it so
  Object.assign(out.revert as object, { cleanAgain: model.getValue() === original && !studio.state.dirty[path] });

  // File: Save All (⌥⌘S), with two files changed (scratch books only; Format on save off, so only the change is written).
  if (edits) {
    const two = ['chapters/ch1-vectors.typ', 'chapters/ch2-eigenvalues.typ'];
    const before: Record<string, string> = {};
    const format = studio.state.settings.formatOnSave;
    studio.store.set((s) => ({ settings: { ...s.settings, formatOnSave: false } }));
    for (const p of two) {
      await studio.openFile(p);
      before[p] = (await ipc.fsRead(p)).text;
      studio.editor!.executeEdits('selftest', [{ range: new monaco.Range(1, 1, 1, 1), text: '// saved by Save All\n' }]);
    }
    shiftCmdP();
    await sleep(300);
    await typeIn('>save all');
    out.saveAll = { first: labels()[0], keys: document.querySelector('.quick-open-row.command.active kbd')?.textContent, dirtyBefore: two.filter((p) => studio.state.dirty[p]).length };
    key(input()!, { key: 'Enter' });
    await waitFor(() => two.every((p) => !studio.state.dirty[p]), 5000, 'saved').catch(() => {});
    const written = await Promise.all(two.map(async (p) => (await ipc.fsRead(p)).text === `// saved by Save All\n${before[p]}`));
    Object.assign(out.saveAll as object, { dirtyAfter: two.filter((p) => studio.state.dirty[p]).length, written });
    // As it was: the files' text back, on disk and in the editor.
    for (const p of two) {
      await ipc.fsWrite(p, before[p], await ipc.fsHash(p));
      await studio.reloadFromDisk(p);
    }
    studio.store.set((s) => ({ settings: { ...s.settings, formatOnSave: format } }));
  }

  if (savedRecent === null) localStorage.removeItem('studio.recentCommands');
  else localStorage.setItem('studio.recentCommands', savedRecent);
  for (const t of [...studio.state.tabs]) if (!saved.tabs.includes(t)) await studio.closeTab(t);
  if (saved.active) await studio.openFile(saved.active);
  return out;
}

/** Tagged comments (// TODO:, // NOTE: …) shown as coloured labels, with the cursor still in step. (Undone after.) */
async function commentTagChecks() {
  const out: Record<string, unknown> = {};
  await studio.openFile('chapters/ch1-vectors.typ');
  await waitFor(() => studio.editor?.getModel(), 10000, 'editor');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const before = model.getAlternativeVersionId();
  const lines = ['// TODO: check this proof again', 'A sentence. // NOTE: Heron asked about this', '// FIXME the figure is too wide', '// IDEA: a margin note here', '// QUESTION: is this the right order?', '// an ordinary comment'];
  editor.executeEdits('selftest', [{ range: new monaco.Range(2, 1, 2, 1), text: `${lines.join('\n')}\n` }]);
  editor.revealLine(2);
  await sleep(500);
  const labels = [...document.querySelectorAll<HTMLElement>('.monaco-editor .ctag-label')];
  out.labels = labels.map((e) => `${e.textContent} ${getComputedStyle(e).color}`);
  out.tintedLines = document.querySelectorAll('.monaco-editor .ctag-line').length;
  // The end of the TODO comment where Monaco thinks it is, and where it's drawn.
  const todoText = document.querySelector<HTMLElement>('.monaco-editor .ctag-text.ctag-todo');
  const end = editor.getScrolledVisiblePosition({ lineNumber: 2, column: model.getLineMaxColumn(2) });
  const host = editor.getDomNode()!.getBoundingClientRect(); // getScrolledVisiblePosition is relative to the whole editor
  out.cursorDrift = todoText && end ? Math.round((todoText.getBoundingClientRect().right - host.left - end.left) * 10) / 10 : null;
  out.snapshot = await snap('comment-tags');
  while (model.getAlternativeVersionId() !== before && model.canUndo()) await model.undo();
  await studio.save().catch(() => {});
  return out;
}

/**
 * Spelling and grammar (proofing.ts; proof/ in Rust): a misspelling, a grammar
 * mistake and a name in code get their squiggles in their colours; the word
 * being typed waits until the caret leaves it; the hover and the right-click
 * menu offer the fixes first; a fix replaces the word and ⌘Z puts it back; Add
 * to Book Dictionary writes .foreword/dictionary.txt and the squiggle goes; the
 * squiggles stay through a tab switch. Edits a chapter: scratch book only; puts
 * it back. Settings are changed in memory only.
 */
async function proofingChecks() {
  const out: Record<string, unknown> = {};
  const path = 'chapters/ch1-vectors.typ';
  let last: Exclude<MenuEntry, null | false | undefined>[] = [];
  menuRecorder.record = (entries) => (last = entries);
  const labels = () => last.map((e) => (typeof e === 'string' ? `[${e}]` : `${e.label}${e.enabled === false ? ' (disabled)' : ''}`));
  const action = (label: string) => last.find((e): e is Extract<MenuEntry, { action: () => void }> => typeof e === 'object' && !!e && 'action' in e && e.label === label)?.action;
  const settings = studio.state.settings;
  studio.store.set((s) => ({ settings: { ...s.settings, checkSpelling: true, checkGrammar: true, checkStyle: false, checkCode: true } }));
  await studio.openFile(path);
  const editor = await waitFor(() => studio.editor?.getModel() && studio.editor, 10000, 'editor');
  const model = editor.getModel()!;
  const before = model.getAlternativeVersionId();
  const hadWords = (await ipc.fsHash('.foreword/dictionary.txt').catch(() => null)) !== null;
  const hadIgnored = (await ipc.fsHash('.foreword/ignored.txt').catch(() => null)) !== null;
  const shown = () => studio.proofing.list(path).map((f) => `${f.issue.kind}:${f.issue.word}`);
  const offsetOf = (text: string) => model.getValue().indexOf(text);
  const right = async (offset: number) => {
    last = [];
    const pos = model.getPositionAt(offset + 1);
    editor.revealPositionInCenter(pos);
    editor.render(true);
    await sleep(200);
    const p = editor.getScrolledVisiblePosition(pos)!;
    const host = editor.getDomNode()!.getBoundingClientRect();
    const [x, y] = [host.left + p.left + 2, host.top + p.top + 5];
    (document.elementFromPoint(x, y) ?? editor.getDomNode()!).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
    await sleep(250);
    return labels();
  };
  try {
    const planted = 'This is an test of teh system, which Grevlund wrote with `tmie_zone` in it.\n\nQuimblewick\'s dog sent it back.\n\n';
    editor.executeEdits('selftest', [{ range: new monaco.Range(2, 1, 2, 1), text: planted }]);
    editor.setPosition(model.getFullModelRange().getEndPosition());
    const t0 = performance.now();
    await waitFor(() => shown().includes('spelling:teh') && shown().includes('spelling:tmie'), 20000, 'squiggles');
    out.firstCheckMs = Math.round(performance.now() - t0);
    out.issues = shown().filter((s) => /teh|tmie|Grevlund|:an$/.test(s));
    editor.revealLineInCenter(2);
    editor.render(true);
    await sleep(300);
    out.drawn = [...new Set([...document.querySelectorAll<HTMLElement>('.monaco-editor .proof-spelling, .monaco-editor .proof-grammar')].map((e) => [...e.classList].find((c) => c.startsWith('proof-'))))];
    out.ruler = model.getAllDecorations().filter((d) => d.options.className?.startsWith('proof-')).map((d) => d.options.overviewRuler?.color)[0];
    out.snapshot = await snap('proofing');

    // A re-check after one edit: how long until its squiggles are back.
    const edited = performance.now();
    editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(model.getPositionAt(offsetOf('system')), model.getPositionAt(offsetOf('system'))), text: 'whole ' }]);
    await waitFor(() => shown().includes('spelling:teh') && studio.proofing.list(path).some((f) => model.getValueInRange(f.range) === 'teh'), 10000, 'the check after an edit');
    out.recheckMs = Math.round(performance.now() - edited);

    // Typing a misspelling: not flagged while the caret is at it, flagged once it leaves.
    const lineEnd = monaco.Position.lift({ lineNumber: 2, column: model.getLineMaxColumn(2) });
    editor.setPosition(lineEnd);
    editor.focus();
    editor.trigger('selftest', 'type', { text: ' Anothr' });
    await sleep(1200);
    out.whileTyping = shown().includes('spelling:Anothr');
    editor.setPosition(new monaco.Position(1, 1));
    await sleep(300);
    out.afterLeaving = shown().includes('spelling:Anothr');

    // The hover: what's wrong and the fixes.
    editor.setPosition(model.getPositionAt(offsetOf('teh') + 1));
    editor.trigger('selftest', 'editor.action.showHover', {});
    await sleep(600);
    out.hover = document.querySelector('.monaco-hover:not(.hidden)')?.textContent?.slice(0, 200) ?? null;
    editor.trigger('selftest', 'editor.action.hideHover', {});

    // Add to Dictionary from the hover, with a check landing while it's open (it used to leave the
    // link naming nothing): the squiggle goes before the word is saved, and the hover closes. The
    // word is a possessive, which goes in as its name (it used to go in as "Quimblewick's" and stay).
    const hoverShown = () => [...document.querySelectorAll<HTMLElement>('.monaco-hover:not(.hidden)')].some((h) => h.getBoundingClientRect().top > 0 && getComputedStyle(h.parentElement!).visibility !== 'hidden');
    editor.setPosition(model.getPositionAt(offsetOf('Quimblewick') + 2));
    editor.trigger('selftest', 'editor.action.showHover', {});
    await sleep(600);
    studio.proofing.recheckAll();
    await sleep(500);
    const learnLink = [...document.querySelectorAll<HTMLAnchorElement>('.monaco-hover:not(.hidden) a')].find((a) => a.textContent === 'Add to Book Dictionary');
    learnLink?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    await sleep(0);
    out.hoverLearn = { link: !!learnLink, goneAtOnce: !shown().includes("spelling:Quimblewick's"), hoverClosed: !hoverShown() };
    await sleep(800);
    out.hoverLearn = { ...(out.hoverLearn as object), stillGone: !shown().includes("spelling:Quimblewick's") };

    // A hover at the editor's right edge stays in the editor: the preview beside it is a native view drawn over the page.
    const cols = Math.floor(editor.getLayoutInfo().contentWidth / editor.getOption(monaco.editor.EditorOption.fontInfo).typicalHalfwidthCharacterWidth);
    const edgeLine = `${'a '.repeat(Math.floor((cols - 12) / 2))}Vexnorbel\n\n`;
    editor.executeEdits('selftest', [{ range: new monaco.Range(2, 1, 2, 1), text: edgeLine }]);
    editor.setPosition(model.getFullModelRange().getEndPosition());
    await waitFor(() => shown().includes('spelling:Vexnorbel'), 10000, 'the word at the edge');
    editor.revealLineInCenter(2);
    editor.setPosition(model.getPositionAt(offsetOf('Vexnorbel') + 2));
    editor.trigger('selftest', 'editor.action.showHover', {});
    await sleep(600);
    const edgeHover = document.querySelector('.monaco-hover:not(.hidden)')?.getBoundingClientRect();
    const editorBox = editor.getDomNode()!.getBoundingClientRect();
    out.edgeHover = edgeHover ? { inside: edgeHover.left >= editorBox.left && edgeHover.right <= editorBox.right, hover: [Math.round(edgeHover.left), Math.round(edgeHover.right)], editor: [Math.round(editorBox.left), Math.round(editorBox.right)] } : null;
    editor.trigger('selftest', 'editor.action.hideHover', {});

    // The right-click menu: the fixes first; one replaces the word, ⌘Z puts it back.
    out.menu = (await right(offsetOf('teh'))).slice(0, 7);
    action('the')?.();
    await sleep(200);
    out.fixed = model.getValue().includes('test of the whole system');
    editor.trigger('selftest', 'undo', null);
    await sleep(150);
    out.undone = model.getValue().includes('of teh whole system');

    // Learning a word for the book: written to its dictionary, and not flagged again.
    out.grevlundMenu = (await right(offsetOf('Grevlund'))).slice(0, 6);
    action('Add to Book Dictionary')?.();
    await waitFor(() => !shown().includes('spelling:Grevlund'), 5000, 'the learned word unflagged');
    // Unflagged at once, saved a moment after.
    await sleep(300);
    out.dictionary = (await ipc.fsRead('.foreword/dictionary.txt')).text;
    await sleep(800);
    out.stillLearned = !shown().includes('spelling:Grevlund');

    // Ignore: saved with the book, and not flagged again.
    out.anMenu = (await right(offsetOf('an test'))).slice(0, 5);
    action('Ignore')?.();
    await waitFor(() => !shown().includes('grammar:an'), 5000, 'the ignored mistake gone');
    await sleep(500);
    out.ignoredFile = (await ipc.fsRead('.foreword/ignored.txt').catch(() => ({ text: '' }))).text;

    // A tab switch keeps them: they're on the model.
    await studio.openFile('chapters/ch2-eigenvalues.typ');
    await sleep(300);
    await studio.openFile(path);
    await sleep(300);
    out.afterTabSwitch = shown().includes('spelling:teh');
    out.statusBar = [...document.querySelectorAll('.statusbar .indicator')].map((e) => e.textContent).find((t) => /spelling|grammar/.test(t ?? '')) ?? null;

    // Another language: the Mac's own dictionary for French, marked as Typst marks it.
    const french = 'Une phrse en français.';
    const at = model.getPositionAt(offsetOf('This is an test'));
    editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(at, at), text: `${french}\n\n` }]);
    const start = model.getPositionAt(offsetOf(french));
    editor.setSelection(monaco.Range.fromPositions(start, model.getPositionAt(offsetOf(french) + french.length)));
    studio.proofing.setLanguage('fr');
    out.marked = model.getLineContent(start.lineNumber);
    editor.setPosition(model.getFullModelRange().getEndPosition());
    await waitFor(() => studio.proofing.list(path).some((f) => f.issue.word === 'phrse'), 10000, 'the French misspelling');
    const phrse = studio.proofing.list(path).find((f) => f.issue.word === 'phrse')!;
    out.french = { lang: phrse.issue.lang, fixes: phrse.issue.fixes.slice(0, 4), rule: phrse.issue.rule };

    // The Spelling view: the whole book, words the dictionary doesn't know first.
    studio.revealSidebar('spelling');
    await waitFor(() => studio.state.proofing.book?.status === 'done', 30000, 'the book checked');
    await sleep(300);
    out.view = {
      files: studio.state.proofing.book?.total,
      words: [...document.querySelectorAll('.spelling-word .spelling-word-text')].slice(0, 6).map((e) => e.textContent),
      grammar: document.querySelectorAll('.spelling-issue').length,
    };
    out.viewSnapshot = await snap('proofing-view');
    studio.revealSidebar('files');

    // Settings: the switches for every book, this book's dictionary with the word learned.
    studio.openSettings('spelling');
    await sleep(400);
    out.settings = [...document.querySelectorAll('.settings .settings-switch-label')].map((e) => e.textContent).slice(0, 4);
    out.settingsSnapshot = await snap('proofing-settings');
    studio.closeSettings();
    await sleep(250);
    studio.openSettings('book-spelling');
    await waitFor(() => document.querySelector('.settings .word-chip'), 5000, 'the book dictionary');
    out.bookWords = [...document.querySelectorAll('.settings .word-chip')].map((e) => e.textContent);
    studio.closeSettings();
    await sleep(250);
  } finally {
    studio.store.set((s) => ({ settings: { ...s.settings, checkSpelling: settings.checkSpelling, checkGrammar: settings.checkGrammar, checkStyle: settings.checkStyle, checkCode: settings.checkCode } }));
    menuRecorder.record = undefined;
    await ipc.proofWordsEdit('book', [], ['Grevlund', 'Quimblewick']).catch(() => {});
    if (!hadWords) await ipc.fsTrash('.foreword/dictionary.txt').catch(() => {});
    if (!hadIgnored) await ipc.fsTrash('.foreword/ignored.txt').catch(() => {});
    while (model.getAlternativeVersionId() !== before && model.canUndo()) await model.undo();
    await studio.save().catch(() => {});
  }
  return out;
}

/**
 * Format on save and Format Document (typstyle, through Tinymist): an equation
 * and a #let are saved formatted, with blank lines around headings (not around
 * an equation line starting with `=`), one blank line at most in a row (raw
 * text kept as written) and none at the end, the rest of the chapter untouched
 * and the cursor kept; ⌘Z undoes the formatting; with the setting off a save leaves the
 * text alone; a syntax error is saved as written. Edits a chapter: scratch book
 * only; puts it back. The setting is changed in memory only (the author's app
 * shares the stored settings).
 */
async function formatChecks() {
  const out: Record<string, unknown> = {};
  const path = 'chapters/ch1-vectors.typ';
  await studio.openFile(path);
  await waitFor(() => studio.editor?.getModel(), 10000, 'editor');
  await waitFor(() => studio.typst.running, 30000, 'tinymist');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = await ipc.fsRead(path);
  const setting = studio.state.settings.formatOnSave;
  const formatOnSave = (on: boolean) => studio.store.set((s) => ({ settings: { ...s.settings, formatOnSave: on } }));
  const disk = async () => (await ipc.fsRead(path)).text;
  const cursorText = () => {
    const p = editor.getPosition()!;
    return model.getLineContent(p.lineNumber).slice(0, p.column - 1);
  };
  try {
    const end = model.getFullModelRange().getEndPosition();
    // An equation, a #let, headings with no blank lines around them (one with a comment above, one labelled on
    // the next line), and an equation line starting with `=`.
    const messy = [
      '',
      '$',
      '  a&=b+c \\',
      '  cc+dd&=e && "if" x > 0 \\',
      '  f&=g && "otherwise"',
      '$',
      '#let f(x,y)=x+y',
      '== Straight into text',
      'No blank line above this.',
      '// A note on the next heading',
      '=== Labelled',
      '<fmt-label>',
      'And this.',
      '$',
      '  x',
      '  = y',
      '$',
      '',
      '',
      '',
      'Two blank lines too many above this; raw text keeps its own.',
      '```',
      'raw',
      '',
      '',
      'kept',
      '```',
      '',
      '',
      '',
    ];
    editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(end), text: messy.join('\n') }]);
    const typed = model.getValue();
    // The cursor just after "cc+dd": that line gains spaces before and after it.
    const eqLine = model.getLinesContent().findIndex((l) => l.includes('cc+dd&=')) + 1;
    editor.setPosition({ lineNumber: eqLine, column: model.getLineContent(eqLine).indexOf('&=') + 1 });

    // ⌘S (File ▸ Save) with Format on save on.
    formatOnSave(true);
    let t = clock();
    await studio.menuCommand('save');
    const saveMs = Math.round(clock() - t);
    const saved = await disk();
    const formatted = [
      '$',
      '      a & =b+c \\',
      '  cc+dd & =e   && "if" x > 0 \\',
      '      f & =g   && "otherwise"',
      '$',
      '#let f(x, y) = x + y',
      '',
      '== Straight into text',
      '',
      'No blank line above this.',
      '',
      '// A note on the next heading',
      '=== Labelled',
      '<fmt-label>',
      '',
      'And this.',
      '$',
      '  x',
      '  = y',
      '$',
      '',
      'Two blank lines too many above this; raw text keeps its own.',
      '```',
      'raw',
      '',
      '',
      'kept',
      '```',
      '',
    ].join('\n');
    out.formatOnSave = {
      saveMs,
      formattedAsExpected: saved.endsWith(formatted),
      restOfChapterUntouched: saved.startsWith(original.text),
      bufferIsDisk: model.getValue() === saved,
      dirty: !!studio.state.dirty[path],
      cursorStillAfter: cursorText(),
      tail: saved.slice(saved.length - formatted.length - 20),
    };

    // ⌘Z: the formatting alone comes off; the file is now unsaved.
    await model.undo();
    out.undo = { backToTyped: model.getValue() === typed, dirty: !!studio.state.dirty[path] };

    // Off: saved as typed.
    formatOnSave(false);
    await studio.menuCommand('save');
    out.settingOff = { savedAsTyped: (await disk()) === typed, dirty: !!studio.state.dirty[path] };
    formatOnSave(true);

    // Format Document (⇧⌥F) with the cursor in an unchanged paragraph: it doesn't move.
    const prose = model.getLinesContent().findIndex((l) => l.startsWith('A vector in')) + 1;
    editor.setPosition({ lineNumber: prose, column: 10 });
    editor.focus();
    t = clock();
    await studio.menuCommand('format-document');
    out.formatDocument = {
      ms: Math.round(clock() - t),
      formatted: model.getValue().endsWith(formatted) && model.getValue().startsWith(original.text),
      cursor: editor.getPosition()?.toString(),
      cursorExpected: `(${prose},10)`,
      dirty: !!studio.state.dirty[path],
      viaKey: editor.getAction('studio.formatDocument')?.label,
    };

    // A syntax error: Format Document says so; a save keeps the text as written.
    const broken = model.getFullModelRange().getEndPosition();
    editor.executeEdits('selftest', [{ range: monaco.Range.fromPositions(broken), text: '#let broken = (x,y\n' }]);
    studio.store.set({ toast: null });
    await studio.formatDocument();
    out.syntaxError = { toast: studio.state.toast?.text ?? null };
    await studio.menuCommand('save');
    out.syntaxError = { ...(out.syntaxError as object), savedAsWritten: (await disk()) === model.getValue(), stillThere: (await disk()).includes('#let broken = (x,y') };

    // Where it's offered: the editor's menu, the Edit menu, Settings.
    let last: Exclude<MenuEntry, null | false | undefined>[] = [];
    menuRecorder.record = (entries) => (last = entries);
    const p = editor.getScrolledVisiblePosition({ lineNumber: prose, column: 4 })!;
    const host = editor.getDomNode()!.getBoundingClientRect();
    editor.revealLineInCenter(prose);
    await sleep(200);
    const q = editor.getScrolledVisiblePosition({ lineNumber: prose, column: 4 }) ?? p;
    document.elementFromPoint(host.left + q.left, host.top + q.top + 5)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: host.left + q.left, clientY: host.top + q.top + 5, button: 2 }));
    await sleep(250);
    menuRecorder.record = undefined;
    out.contextMenu = last.map((e) => (typeof e === 'string' ? `[${e}]` : `${e.label}${'accelerator' in e && e.accelerator ? ` (${e.accelerator})` : ''}`));
    out.editMenu = (await ipc.menuOutline()).find(([title]) => title === 'Edit')?.[1];
    studio.openSettings('editor');
    await sleep(400);
    const row = [...document.querySelectorAll<HTMLLabelElement>('.settings-switch')].find((l) => l.textContent?.includes('Format on save'));
    out.settings = { label: row?.textContent ?? null, checked: row?.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'true', snapshot: await snap('settings-format-on-save') };
    studio.closeSettings();
  } finally {
    formatOnSave(setting);
    await ipc.fsWrite(path, original.text, await ipc.fsHash(path));
    await studio.reloadFromDisk(path);
    out.restored = model.getValue() === original.text && !studio.state.dirty[path];
  }
  return out;
}

/**
 * Typing doesn't flash the preview: while typing, at most one jump per pause and
 * no visible ripple; an arrow key still gets one visible ripple. (The chapter is
 * put back by undo.)
 */
async function typingSyncChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.preview.status === 'ready' && studio.state.compile.status === 'ok', 60000, 'preview').catch(() => {});
  await studio.openFile('chapters/ch2-eigenvalues.typ');
  await waitFor(() => studio.editor?.getModel(), 10000, 'editor');
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const line = model.getLinesContent().findIndex((l) => l.startsWith('The eigenvalues of')) + 1;
  editor.focus();
  editor.setPosition({ lineNumber: line, column: 5 });
  await sleep(1500);
  const events: { tag: string; hidden?: boolean; t: number }[] = [];
  const unlisten = await listen<{ tag?: string; hidden?: boolean }>('preview:report', (e) => {
    if (e.payload?.tag === 'jump' || e.payload?.tag === 'ripple') events.push({ tag: e.payload.tag, hidden: e.payload.hidden, t: Date.now() });
  });
  // Report each ripple, and whether it shows.
  await ipc.previewEval(`new MutationObserver((rs) => { for (const r of rs) for (const n of r.addedNodes) if (n.classList && n.classList.contains('typst-jump-ripple')) { const hidden = getComputedStyle(n).visibility === 'hidden'; window.__TAURI_INTERNALS__.invoke('preview_report', { report: { tag: 'ripple', hidden } }); } }).observe(document, { childList: true, subtree: true });`);
  const versionBefore = model.getAlternativeVersionId();
  const type = async (text: string) => {
    for (const ch of text) {
      editor.trigger('keyboard', 'type', { text: ch });
      await sleep(70);
    }
  };
  await type(' quickly typed');
  await sleep(1500);
  await type(' and more');
  await sleep(1500);
  const typing = events.splice(0);
  out.typing = { jumps: typing.filter((e) => e.tag === 'jump').length, ripples: typing.filter((e) => e.tag === 'ripple').length, visibleRipples: typing.filter((e) => e.tag === 'ripple' && !e.hidden).length };
  // An arrow key: one jump, one visible ripple.
  editor.trigger('keyboard', 'cursorDown', null);
  editor.trigger('keyboard', 'cursorDown', null);
  await sleep(1500);
  const nav = events.splice(0);
  out.arrow = { jumps: nav.filter((e) => e.tag === 'jump').length, visibleRipples: nav.filter((e) => e.tag === 'ripple' && !e.hidden).length };
  unlisten();
  while (model.getAlternativeVersionId() !== versionBefore && model.canUndo()) await model.undo();
  await studio.save().catch(() => {});
  return out;
}

/** A book kept in src/ of a larger folder: found, compiled with src/ as the Typst root, chapters named. (Run with that folder as the workspace.) */
async function subRootChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.compile.status === 'ok' || studio.state.compile.status === 'error', 60000, 'compile').catch(() => {});
  await sleep(1500);
  out.entry = studio.state.workspace?.entry;
  out.typstRoot = studio.typstRoot();
  out.compile = studio.state.compile.status;
  out.errors = studio.state.problems.errors;
  out.chapters = studio.state.names.chapters;
  out.titles = studio.state.names.titles;
  out.snapshot = await snap('subroot', 'preview');
  return out;
}

/**
 * Source Control on a book with its own Git repository (run with a scratch
 * repo and a local bare remote as the workspace): status, what changed,
 * commit, push, pull and a commit's changes.
 */
/**
 * A book not in Git (only when named: it makes a repository in the book):
 * the Source Control icon is there anyway, Initialize Repository starts one
 * without Foreword's own files, and the first Publish asks for a remote
 * (a bare repository beside the book, `../remote.git`, made before the run).
 */
async function gitInitChecks() {
  const out: Record<string, unknown> = {};
  const g = () => studio.state.git;
  await waitFor(() => g().status === 'ready' || g().status === 'error', 20000, 'git').catch(() => {});
  await ipc.previewChapterFile('.foreword-chapter.typ').catch(() => {});
  out.start = { status: g().status, repo: g().repo, missing: g().missing };
  // The view fades in, and a background window's animations stall: the pictures would be blank.
  const still = document.head.appendChild(document.createElement('style'));
  still.textContent = '*{animation:none!important;transition:none!important}';
  const icon = () => document.querySelector<HTMLButtonElement>('.activity-bar button[aria-label^="Source control"]');
  out.icon = icon()?.getAttribute('aria-label') ?? null;
  out.palette = paletteCommands(studio).find((c) => c.id === 'git-init')?.when?.() ?? null;
  // From another view: the open view's icon would close the sidebar.
  studio.showSidebar('files');
  await sleep(200);
  icon()?.click();
  await sleep(400);
  const start = () => document.querySelector('.scm-start');
  out.empty = { text: start()?.textContent, button: start()?.querySelector('button.primary')?.textContent };
  out.snapshotEmpty = await snap('gitinit-empty');
  start()?.querySelector<HTMLButtonElement>('button.primary')?.click();
  await waitFor(() => !!g().repo, 10000, 'repository').catch(() => {});
  await sleep(300);
  out.started = { branch: g().repo?.branch, upstream: g().repo?.upstream, remotes: g().repo?.remotes, files: g().repo?.files.map((f) => `${f.status} ${f.path}`), toast: studio.state.toast?.text };
  out.iconAfter = icon()?.getAttribute('aria-label') ?? null;
  out.snapshotStarted = await snap('gitinit-started');
  await studio.git.commit('The first version');
  await waitFor(() => g().log.length === 1 && !g().busy, 10000, 'commit').catch(() => {});
  await sleep(300);
  const main = () => document.querySelector<HTMLButtonElement>('.git-commit .scm-commit-button button.primary');
  out.committed = { log: g().log.map((c) => c.subject), button: main()?.textContent, title: main()?.title };
  out.snapshotPublish = await snap('gitinit-publish');
  // Publish Branch: no remote yet, so it asks for one first.
  main()?.click();
  await waitFor(() => !!studio.state.prompt, 5000, 'prompt').catch(() => {});
  await sleep(300);
  out.prompt = studio.state.prompt && { title: studio.state.prompt.title, label: studio.state.prompt.label, placeholder: studio.state.prompt.placeholder };
  out.snapshotPrompt = await snap('gitinit-remote');
  const root = studio.state.workspace!.root;
  studio.answerPrompt(`${root.slice(0, root.lastIndexOf('/'))}/remote.git`);
  await waitFor(() => !!g().repo?.upstream && !g().busy, 20000, 'published').catch(() => {});
  await sleep(300);
  out.published = { upstream: g().repo?.upstream, remotes: g().repo?.remotes, ahead: g().repo?.ahead, toast: studio.state.toast?.text };
  still.remove();
  return out;
}

async function gitChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.git.status === 'ready', 20000, 'git').catch(() => {});
  const g = () => studio.state.git;
  out.start = { branch: g().repo?.branch, upstream: g().repo?.upstream, files: g().repo?.files.length, commits: g().log.length };
  // Change a chapter and add one, as the author would (on disk).
  const file = 'src/chapters/one.typ';
  const { text, hash } = await ipc.fsRead(file);
  await ipc.fsWrite(file, text.replace('Hello from the first chapter.', 'Hello again from the first chapter.'), hash);
  await ipc.fsWrite('src/chapters/two.typ', '= Two\n\nA second chapter.\n', null);
  await waitFor(() => (g().repo?.files.length ?? 0) >= 2, 10000, 'changes').catch(() => {});
  out.changed = g().repo?.files.map((f) => `${f.status} ${f.path}`);
  // The Files view marks them as VS Code's Explorer: each file's icon, a changed one's name and
  // letter in Git's colour, and a dot on each folder above it.
  studio.showSidebar('files');
  await sleep(300);
  const treeRow = (path: string) => [...document.querySelectorAll<HTMLElement>('.tree-row')].find((r) => r.title.split(' · ')[0] === path);
  for (const folder of ['src', 'src/chapters']) if (!treeRow(folder)?.querySelector('.twisty.open')) treeRow(folder)?.click();
  await sleep(300);
  const treeRows = () =>
    [...document.querySelectorAll<HTMLElement>('.tree-row')].map((r) => {
      const name = r.querySelector<HTMLElement>('.file, .dir')!;
      const mark = r.querySelector('.tree-git');
      return { name: name.textContent, icon: r.querySelector('.file-icon')?.className.replace('file-icon ', ''), mark: mark && (mark.textContent || '•'), color: getComputedStyle(name).color, title: r.title };
    });
  out.tree = treeRows();
  for (const theme of ['light', 'dark'] as const) {
    await setAppTheme(theme);
    await sleep(300);
    out[`treeColors-${theme}`] = treeRows().map((r) => `${r.name} ${r.color}`);
    out[`snapshotTree-${theme}`] = await snap(`git-tree-${theme}`);
  }
  await setAppTheme(null);
  studio.showSidebar('git');
  await sleep(400);
  out.badge = document.querySelector('.activity-bar button[aria-label^="Source control"] .activity-badge')?.textContent;
  out.rows = [...document.querySelectorAll('.git-file')].map((e) => e.textContent);
  // The names have the row: the hover buttons take no room until the row is pointed at.
  out.namesWhole = [...document.querySelectorAll<HTMLElement>('.git-file .git-name')].map((n) => n.scrollWidth <= n.clientWidth);
  out.hiddenButtons = [...document.querySelectorAll('.git-file .scm-hover')].every((b) => b.getBoundingClientRect().width === 0);
  out.snapshotPanel = await snap('git-panel');
  await studio.git.showWorking();
  await waitFor(() => !!g().view?.files, 10000, 'diff');
  await sleep(300);
  out.working = { files: g().view?.files?.map((f) => `${f.status} ${f.path} +${f.diff?.added}`), previewHidden: (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden };
  out.snapshotChanges = await snap('git-changes');
  studio.git.closeView();
  // Looked up each time: folding a section can replace it.
  const box = () => document.querySelector<HTMLTextAreaElement>('.git-commit textarea')!;
  const type = async (text: string) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text);
    box().dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
  };
  const commitButton = () => document.querySelector<HTMLButtonElement>('.git-commit button.primary')!;
  const list = (files?: { status: string; path: string }[]) => files?.map((f) => `${f.status} ${f.path}`);
  // A file's row in Staged Changes or Changes, and its hover buttons.
  const rowOf = (path: string, staged: boolean) => [...document.querySelectorAll<HTMLElement>('.git-file')].find((r) => r.title.includes(path) && r.title.endsWith('(staged)') === staged);
  const action = (path: string, staged: boolean, label: string) => rowOf(path, staged)?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  // The placeholder stays on one line: the box is only taller for what's written.
  const height = () => Math.round(box().getBoundingClientRect().height);
  out.box = { empty: height() };
  await type('One line');
  (out.box as Record<string, unknown>).oneLine = height();
  await type('Three\nlines\nhere');
  (out.box as Record<string, unknown>).threeLines = height();
  await type('');
  (out.box as Record<string, unknown>).emptyAgain = height();
  // Hover buttons: each icon centred in its button (shown as if hovered: they take no room till then).
  const hovered = document.head.appendChild(document.createElement('style'));
  hovered.textContent = 'button.icon.scm-hover { display: inline-grid !important; }';
  const stageButton = action(file, false, 'Stage Changes');
  const b = stageButton?.getBoundingClientRect();
  const icon = stageButton?.querySelector('svg')?.getBoundingClientRect();
  out.hoverIcon = b && icon && { button: [b.width, b.height], offsetX: icon.left + icon.width / 2 - (b.left + b.width / 2), offsetY: icon.top + icon.height / 2 - (b.top + b.height / 2) };
  hovered.remove();
  // + stages a file (Staged Changes, above Changes); − takes it back out.
  stageButton?.click();
  await waitFor(() => g().repo?.staged.length === 1, 10000, 'staged').catch(() => {});
  await sleep(300);
  out.staged = {
    staged: list(g().repo?.staged),
    files: list(g().repo?.files),
    groups: [...document.querySelectorAll('.scm-group')].map((e) => e.textContent),
    badge: document.querySelector('.activity-bar button[aria-label^="Source control"] .activity-badge')?.textContent,
  };
  out.snapshotStaged = await snap('git-staged');
  // The hover buttons, shown as if every row were hovered (a snapshot can't hover).
  const showAll = document.head.appendChild(document.createElement('style'));
  showAll.textContent = 'button.icon.scm-hover { display: inline-grid !important; }';
  out.snapshotActions = await snap('git-actions');
  showAll.remove();
  await studio.git.showWorking(file, true);
  await waitFor(() => !!g().view?.files, 10000, 'staged diff').catch(() => {});
  out.stagedView = { title: g().view?.title, files: g().view?.files?.map((f) => `${f.status} ${f.path} +${f.diff?.added}`) };
  studio.git.closeView();
  action(file, true, 'Unstage Changes')?.click();
  await waitFor(() => g().repo?.staged.length === 0, 10000, 'unstaged').catch(() => {});
  out.unstaged = { staged: list(g().repo?.staged), files: list(g().repo?.files) };
  // Commit what's staged (just the chapter), then the rest with nothing staged.
  const before = g().log.length;
  await studio.git.stage([file]);
  await type('Edit chapter one');
  commitButton().click();
  await waitFor(() => g().log.length === before + 1 && !g().busy, 15000, 'commit staged').catch(() => {});
  out.committedStaged = { subject: g().log[0]?.subject, staged: list(g().repo?.staged), left: list(g().repo?.files) };
  await type('Add chapter two');
  commitButton().click();
  await waitFor(() => g().log.length === before + 2 && !g().busy, 15000, 'commit').catch(() => {});
  out.committed = { commits: g().log.slice(0, 2).map((c) => c.subject), files: g().repo?.files.length, ahead: g().repo?.ahead, boxCleared: box().value === '' };
  await studio.git.push();
  out.pushed = { ahead: g().repo?.ahead, toast: studio.state.toast?.text };
  await sleep(300);
  // The Graph: a row per commit, the checked-out one a ring with its branch (and its remote, now the same).
  out.graph = {
    rows: document.querySelectorAll('.scm-commit').length,
    // The lanes' lines meet across rows only if each row is exactly as tall as its graph cell.
    rowHeight: document.querySelector('.scm-commit')?.getBoundingClientRect().height,
    cellHeight: document.querySelector('.scm-lanes')?.getBoundingClientRect().height,
    lanes: Math.max(...[...document.querySelectorAll<SVGSVGElement>('.scm-lanes')].map((s) => s.width.baseVal.value)),
    head: [...document.querySelectorAll('.scm-commit.head .scm-ref')].map((e) => `${e.className.replace('scm-ref ', '')} ${e.textContent}`),
    refs: [...document.querySelectorAll('.scm-commit:not(.head) .scm-ref')].map((e) => `${e.className.replace('scm-ref ', '')} ${e.textContent}`),
  };
  out.snapshotGraph = await snap('git-graph');
  // Folding the Graph keeps a message being written; unfolding brings the commits back.
  const graphHeader = () => document.querySelector<HTMLElement>('.scm-graph-section .scm-section-header')!;
  await type('Half a message');
  graphHeader().click();
  await sleep(200);
  const folded = { rows: document.querySelectorAll('.scm-commit').length, message: box().value };
  graphHeader().click();
  await sleep(200);
  out.fold = { folded, unfolded: document.querySelectorAll('.scm-commit').length };
  await type('');
  await studio.git.pull();
  out.pulled = { behind: g().repo?.behind, toast: studio.state.toast?.text };
  await studio.git.showCommit(g().log[0]);
  await waitFor(() => !!g().view?.files, 10000, 'commit diff');
  out.commitView = { title: g().view?.title, files: g().view?.files?.map((f) => `${f.status} ${f.path}`) };
  studio.git.closeView();

  // ---- What VS Code does besides: Discard, Undo Last Commit, Amend, Sync, branches, the status bar ----
  const { confirmAction, prompt } = studio;
  const asked: string[] = [];
  studio.confirmAction = async (message, title, ok) => (asked.push(`${title} [${ok}]: ${message}`), true);
  let menu: Exclude<MenuEntry, null | false | undefined>[] = [];
  menuRecorder.record = (entries) => (menu = entries);
  const labels = () => menu.map((e) => (typeof e === 'string' ? `[${e}]` : `${e.label}${'checked' in e && e.checked ? ' ✓' : ''}${e.enabled === false ? ' (disabled)' : ''}`));
  const statusItems = () => [...document.querySelectorAll<HTMLElement>('.statusbar .statusbar-side:first-child .indicator')].slice(0, 2).map((e) => `${e.querySelector('.icon-svg') ? '◆ ' : ''}${e.textContent}`);
  try {
    // Discard on an open file with words saved and words not: History keeps both, the file is as committed, ⌘Z brings them back.
    const committed = (await ipc.fsRead(file)).text;
    await studio.openFile(file);
    const m = studio.editor!.getModel()!;
    const end = () => m.getFullModelRange().getEndPosition();
    m.pushEditOperations([], [{ range: monaco.Range.fromPositions(end()), text: 'Saved words.\n' }], () => null);
    await studio.docs!.save(file);
    m.pushEditOperations([], [{ range: monaco.Range.fromPositions(end()), text: 'Unsaved words.\n' }], () => null);
    await waitFor(() => !!g().repo?.files.some((f) => f.path === file), 10000, 'changed on disk').catch(() => {});
    await sleep(300);
    const showRows = document.head.appendChild(document.createElement('style'));
    showRows.textContent = 'button.icon.scm-hover { display: inline-grid !important; }';
    out.discardButtons = { row: action(file, false, 'Discard Changes')?.title, group: document.querySelector<HTMLButtonElement>('.scm-group button[aria-label="Discard All Changes"]')?.title };
    out.snapshotDiscard = await snap('git-discard-buttons');
    showRows.remove();
    action(file, false, 'Discard Changes')?.click();
    await waitFor(() => !g().busy && !g().repo?.files.some((f) => f.path === file), 10000, 'discarded').catch(() => {});
    await sleep(300);
    out.discarded = {
      asked: asked.splice(0),
      disk: (await ipc.fsRead(file)).text === committed,
      editor: m.getValue() === committed,
      dirty: !!studio.state.dirty[file],
      toast: studio.state.toast?.text,
      history: studio.state.history.versions.slice(0, 2).map((v) => v.label),
    };
    studio.editor!.trigger('selftest', 'undo', null);
    await sleep(200);
    out.discardUndone = m.getValue().includes('Saved words.') && m.getValue().includes('Unsaved words.');
    await studio.reloadFromDisk(file);
    // Discard All Changes (the group's ↶): both chapters back.
    for (const p of [file, 'src/chapters/two.typ']) {
      const r = await ipc.fsRead(p);
      await ipc.fsWrite(p, `${r.text}More.\n`, r.hash);
    }
    await waitFor(() => (g().repo?.files.length ?? 0) === 2, 10000, 'two changed').catch(() => {});
    await sleep(300);
    document.querySelector<HTMLButtonElement>('.scm-group button[aria-label="Discard All Changes"]')?.click();
    await waitFor(() => !g().busy && g().repo?.files.length === 0, 10000, 'all discarded').catch(() => {});
    out.discardedAll = { asked: asked.splice(0), files: list(g().repo?.files) };

    // Commit, Undo Last Commit (the message back in the box, the change staged again), commit again, then amend it.
    const two = 'src/chapters/two.typ';
    const r2 = await ipc.fsRead(two);
    await ipc.fsWrite(two, `${r2.text}A third paragraph.\n`, r2.hash);
    await waitFor(() => (g().repo?.files.length ?? 0) === 1, 10000, 'third').catch(() => {});
    await type('Third paragraph');
    commitButton().click();
    await waitFor(() => g().log[0]?.subject === 'Third paragraph' && !g().busy, 15000, 'third commit').catch(() => {});
    out.beforeUndo = { ahead: g().repo?.ahead, box: box().value };
    await studio.git.undoLastCommit();
    await sleep(300);
    out.undone = { asked: asked.splice(0), box: box().value, staged: list(g().repo?.staged), top: g().log[0]?.subject, ahead: g().repo?.ahead, toast: studio.state.toast?.text };
    commitButton().click();
    await waitFor(() => g().log[0]?.subject === 'Third paragraph' && !g().busy, 15000, 'third again').catch(() => {});
    const r3 = await ipc.fsRead(two);
    await ipc.fsWrite(two, r3.text.replace('A third paragraph.', 'A third paragraph, amended.'), r3.hash);
    await waitFor(() => (g().repo?.files.length ?? 0) === 1, 10000, 'to amend').catch(() => {});
    await type('Third paragraph, amended');
    document.querySelector<HTMLButtonElement>('.scm-commit-more')?.click();
    await sleep(150);
    out.commitMenu = labels();
    menu.find((e): e is Extract<MenuEntry, { action: () => void }> => typeof e === 'object' && e.label === 'Commit (Amend)')?.action();
    await waitFor(() => g().log[0]?.subject === 'Third paragraph, amended' && !g().busy, 15000, 'amended').catch(() => {});
    out.amended = { top: g().log.slice(0, 2).map((c) => c.subject), ahead: g().repo?.ahead, files: g().repo?.files.length, box: box().value };

    // Nothing to commit, one to push: Sync Changes takes Commit's place, and the status bar has the branch and 0↓ 1↑.
    await sleep(300);
    const sync = document.querySelector<HTMLButtonElement>('.git-commit .scm-sync');
    out.syncButton = { text: sync?.textContent, title: sync?.title, status: statusItems() };
    out.snapshotSync = await snap('git-sync');
    sync?.click();
    await waitFor(() => g().repo?.ahead === 0 && !g().busy, 15000, 'synced').catch(() => {});
    out.synced = { ahead: g().repo?.ahead, toast: studio.state.toast?.text, commitBack: document.querySelector('.git-commit button.primary')?.textContent, status: statusItems() };

    // Branches: Checkout to… lists them; Create Branch… switches to it, and Publish Branch puts it on the remote.
    await studio.git.pickBranch();
    out.branchMenu = labels();
    studio.prompt = async () => 'draft-two';
    await studio.git.createBranch();
    await sleep(300);
    const publish = document.querySelector<HTMLButtonElement>('.git-commit .scm-sync');
    out.created = { branch: g().repo?.branch, upstream: g().repo?.upstream, button: publish?.textContent, header: document.querySelector('.scm-branch')?.textContent, status: statusItems(), toast: studio.state.toast?.text };
    out.snapshotPublish = await snap('git-publish');
    publish?.click();
    await waitFor(() => !!g().repo?.upstream && !g().busy, 15000, 'published').catch(() => {});
    out.published = { upstream: g().repo?.upstream, toast: studio.state.toast?.text };
    await studio.git.pickBranch();
    menu.find((e): e is Extract<MenuEntry, { action: () => void }> => typeof e === 'object' && e.label === 'main')?.action();
    await waitFor(() => g().repo?.branch === 'main' && !g().busy, 15000, 'back on main').catch(() => {});
    out.backOnMain = { branch: g().repo?.branch, toast: studio.state.toast?.text };
    // The ⋯ menu, as VS Code's.
    document.querySelector<HTMLButtonElement>('.explorer .pane-header button[aria-label="More actions"]')?.click();
    await sleep(150);
    out.moreMenu = menu.map((e) => (typeof e === 'string' ? `[${e}]` : 'items' in e ? `${e.label} ▸ ${e.items.map((i) => (typeof i === 'object' && i ? i.label : '—')).join(', ')}` : e.label));
  } finally {
    studio.confirmAction = confirmAction;
    studio.prompt = prompt;
    menuRecorder.record = undefined;
  }
  return out;
}

/**
 * Several windows, one book each: a new window starts without a book, opens
 * its own, can't open one that's open elsewhere, and goes away cleanly.
 * (Needs scratchpad/book-in-src next to the self-test output.)
 */
async function windowsChecks() {
  const out: Record<string, unknown> = {};
  const own = studio.state.workspace!.root;
  const other = `${studio.state.launch!.selftestOut!.replace(/[^/]+$/, '')}book-in-src`;
  const windows = () => ipc.selftestWindows();
  // waitFor takes a synchronous check: poll the app instead.
  const until = async (check: (ws: Awaited<ReturnType<typeof windows>>) => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (check(await windows())) return true;
    return false;
  };
  const label = await ipc.windowNew();
  await until((ws) => ws.some((w) => w.label === label), 10000);
  await sleep(3000); // its page loads and starts
  const fresh = (await windows()).find((w) => w.label === label);
  out.fresh = fresh && { root: fresh.root, title: fresh.title };
  await ipc.selftestEval(label, `window.__studio.openWorkspace(${JSON.stringify(other)})`);
  out.opened = await until((ws) => !!ws.find((w) => w.label === label)?.root, 20000);
  const second = (await windows()).find((w) => w.label === label);
  out.second = second && { root: second.root?.split('/').pop(), title: second.title };
  // The first window's book, from the second: refused, and the second keeps its own.
  await ipc.selftestEval(label, `window.__studio.openWorkspace(${JSON.stringify(own)})`);
  await sleep(2000);
  const after = await windows();
  out.guard = { secondStill: after.find((w) => w.label === label)?.root?.split('/').pop(), mainStill: after.find((w) => w.label === 'main')?.root === own };
  out.elsewhereFromMain = await ipc.workspaceElsewhere(other);
  out.notElsewhereForOwn = !(await ipc.workspaceElsewhere(own));
  await ipc.selftestCloseWindow(label);
  await sleep(1500);
  const closed = await windows();
  out.closed = { gone: !closed.some((w) => w.label === label), labels: closed.map((w) => w.label), mainBook: closed.find((w) => w.label === 'main')?.root === own };
  out.reopenAfterClose = !(await ipc.workspaceElsewhere(other)); // the closed window let go of its book
  return out;
}

/**
 * Each window's preview shows the whole book or one chapter of its own: a
 * switch in one window isn't another's, even once that one reads the settings
 * file again (as it does on coming forward), and each book keeps its choice in
 * its session. A book never opened since this was a setting starts as the
 * settings file had it. (Needs scratchpad/book-in-src, a book with chapters,
 * next to the self-test output, and the run's settings file to say
 * "previewScope": "chapter". Both books at paths never opened before: their
 * state is kept by path, and a kept choice wins over the file's.)
 */
async function previewScopeWindowsChecks() {
  const out: Record<string, unknown> = {};
  const own = studio.state.workspace!.root;
  const other = `${studio.state.launch!.selftestOut!.replace(/[^/]+$/, '')}book-in-src`;
  // A window that isn't the self-test's opens a book: it becomes the author's last and recent one. Put them back after.
  const kept = ['studio.lastWorkspace', 'studio.recentWorkspaces', 'studio.recentCommands'].map((k) => [k, localStorage.getItem(k)] as const);
  const windows = () => ipc.selftestWindows();
  const until = async (check: (ws: Awaited<ReturnType<typeof windows>>) => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (check(await windows())) return true;
    return false;
  };
  // A preview restart can wait on a window that doesn't paint: the state is what's checked.
  const settle = (p: Promise<unknown>) => Promise.race([p, sleep(15000)]);
  let label: string | null = null;
  let asked = 0;
  // What the second window says, through the log: `js` is an expression there (a promise is waited for).
  const fromSecond = async (js: string) => {
    const tag = `scope-${++asked}`;
    await ipc.selftestEval(label!, `Promise.resolve(${js}).then((v) => window.__TAURI_INTERNALS__.invoke('ui_log', { line: ${JSON.stringify(`${tag} `)} + JSON.stringify(v ?? null) }))`);
    for (let i = 0; i < 50; i++) {
      const line = (await ipc.logs('ui')).map((l) => l.line).find((l) => l.startsWith(`${tag} `));
      if (line) return JSON.parse(line.slice(tag.length + 1)) as unknown;
      await sleep(200);
    }
    return undefined;
  };
  const second = () => fromSecond('window.__studio?.state.previewScope');
  // The other window comes forward: it reads the settings file again.
  const secondForward = async () => {
    await ipc.selftestEval(label!, `window.__studio.loadConfig().then(() => window.dispatchEvent(new Event('focus')))`);
    await sleep(1500);
  };
  const mainForward = async () => {
    await studio.loadConfig();
    window.dispatchEvent(new Event('focus'));
    await sleep(500);
  };
  try {
    out.mainStart = studio.state.previewScope;
    label = await ipc.windowNew();
    await until((ws) => ws.some((w) => w.label === label), 10000);
    await sleep(3000); // its page loads and starts
    await ipc.selftestEval(label, `window.__studio.openWorkspace(${JSON.stringify(other)})`);
    out.opened = await until((ws) => !!ws.find((w) => w.label === label)?.root, 20000);
    await sleep(1500);
    out.secondStart = await second();
    // The main window shows the whole book; the second, brought forward, keeps its chapter.
    await settle(studio.showInPreview('book'));
    await sleep(800); // a settings write (300 ms after a change) is done by now
    await secondForward();
    out.afterMainBook = { main: studio.state.previewScope, second: await second() };
    // The second shows the whole book, then the main one chapter: the second, brought forward, keeps the book.
    await ipc.selftestEval(label, `void window.__studio.showInPreview('book')`);
    await sleep(1500);
    await mainForward();
    out.afterSecondBook = { main: studio.state.previewScope, second: await second() };
    await settle(studio.showInPreview('chapter'));
    await sleep(800);
    await secondForward();
    out.afterMainChapter = { main: studio.state.previewScope, second: await second() };
    // Kept with each book (its session, written half a second after a change), never in the settings file.
    await sleep(1000);
    // A window reads only its own book's state: the second's, from the second.
    const read = (root: string) => `window.__TAURI_INTERNALS__.invoke('book_state_read', { root: ${JSON.stringify(root)}, name: 'session.json' }).then((t) => JSON.parse(t ?? '{}').previewScope ?? null)`;
    out.sessions = { main: (JSON.parse((await ipc.bookStateRead(own, 'session.json')) ?? '{}') as { previewScope?: string }).previewScope ?? null, second: await fromSecond(read(other)) };
    out.settingsFile = JSON.parse((await ipc.configRead()).text ?? '{}').previewScope ?? null;
  } finally {
    if (label) await ipc.selftestCloseWindow(label);
    for (const [k, v] of kept) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
  return out;
}

/**
 * The Dock's menu, as AppKit gets it from the app delegate: New Window, then
 * the recent books that are still there. Choosing an item does what AppKit's
 * choice would: a new window, or a book in a window of its own, or the window
 * that has it brought forward. (Needs scratchpad/book-in-src next to the
 * self-test output.)
 */
async function dockChecks() {
  const out: Record<string, unknown> = {};
  const own = studio.state.workspace!.root;
  const other = `${studio.state.launch!.selftestOut!.replace(/[^/]+$/, '')}book-in-src`;
  // A window opened from the Dock isn't the self-test's: its book becomes the author's last and recent one. Put them back after.
  const kept = ['studio.lastWorkspace', 'studio.recentWorkspaces', 'studio.recentCommands'].map((k) => [k, localStorage.getItem(k)] as const);
  const windows = () => ipc.selftestWindows();
  const until = async (check: (ws: Awaited<ReturnType<typeof windows>>) => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (check(await windows())) return true;
    return false;
  };
  const labels = async () => (await windows()).map((w) => w.label);
  // Each choice rebuilds the menu first, and a window that opens a book offers the author's recent books: offer these again.
  const choose = async (n: number) => {
    await ipc.recentBooks([other, own, '/no/such/book']);
    return ipc.selftestDock(n);
  };
  try {
    await ipc.recentBooks([other, own, '/no/such/book']);
    out.items = await ipc.selftestDock();
    // New Window: one more, on the welcome screen.
    const before = await labels();
    await choose(0);
    out.newWindow = await until((ws) => ws.length === before.length + 1, 10000);
    const fresh = (await windows()).find((w) => !before.includes(w.label));
    await sleep(2500); // its page loads and starts
    out.fresh = fresh && { root: (await windows()).find((w) => w.label === fresh.label)?.root ?? null };
    if (fresh) await ipc.selftestCloseWindow(fresh.label);
    await until((ws) => ws.length === before.length, 5000);
    // A recent book: a window of its own, with that book open.
    await choose(2);
    out.opened = await until((ws) => ws.some((w) => w.root?.endsWith('/book-in-src')), 20000);
    const opened = (await windows()).find((w) => w.root?.endsWith('/book-in-src'));
    out.book = opened && { fresh: !before.includes(opened.label), title: opened.title };
    // The same book again, and the self-test's own: no new window, the one that has it comes forward.
    const count = (await labels()).length;
    await choose(2);
    await choose(3);
    await sleep(1500);
    out.noSecond = { count: (await labels()).length === count, mainBook: (await windows()).find((w) => w.label === 'main')?.root === own };
    if (opened) await ipc.selftestCloseWindow(opened.label);
    await until((ws) => ws.length === before.length, 5000);
    out.closed = (await labels()).length === before.length;
  } finally {
    for (const [k, v] of kept) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
    studio.store.set({ recent: JSON.parse(localStorage.getItem('studio.recentWorkspaces') ?? '[]') });
    await ipc.recentBooks(studio.state.recent);
  }
  return out;
}

/**
 * File → Open Recent, as with each window in front: the recent books still
 * there but that window's own, by where they are, then More… (⌃R) and Clear
 * Recently Opened. A choice goes through the app's own dispatch, as a click's
 * does: the window that has the book comes forward, or the one in front opens
 * it, or (none in front) a window of its own does. More… is the palette with
 * "Open Recent: " typed; Clear asks, then empties the list. (Needs
 * scratchpad/book-in-src next to the self-test output.)
 */
async function openRecentChecks() {
  const out: Record<string, unknown> = {};
  const own = studio.state.workspace!.root;
  const other = `${studio.state.launch!.selftestOut!.replace(/[^/]+$/, '')}book-in-src`;
  const list = [other, own, '/no/such/book'];
  // A window opened from the menu isn't the self-test's: its book becomes the author's last and recent one. Clear empties the list. Put them back after.
  const kept = ['studio.lastWorkspace', 'studio.recentWorkspaces', 'studio.recentCommands'].map((k) => [k, localStorage.getItem(k)] as const);
  const windows = () => ipc.selftestWindows();
  const until = async (check: (ws: Awaited<ReturnType<typeof windows>>) => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (check(await windows())) return true;
    return false;
  };
  const submenu = async () => (await ipc.menuOutline()).find(([title]) => title === 'File')?.[1].filter((i) => i.includes('Open Recent'));
  // Opening a book here would end the self-test's own: note what this window is asked to open instead.
  const asked: string[] = [];
  const confirm = studio.confirmAction;
  studio.openWorkspace = async (path: string) => void asked.push(path);
  try {
    await ipc.recentBooks(list);
    out.native = await ipc.selftestMenu('main');
    out.mainInFront = await submenu();
    await ipc.selftestMenu(null);
    out.noneInFront = await submenu();
    // A book no window has, with this window in front: this window opens it.
    await ipc.selftestMenu('main', `open-recent:${other}`);
    await sleep(500);
    out.openedHere = [...asked];
    // This window's own book, with none in front: this window has it, so no new window.
    const before = (await windows()).map((w) => w.label);
    await ipc.selftestMenu(null, `open-recent:${own}`);
    await sleep(1000);
    out.ownNoNewWindow = (await windows()).length === before.length && asked.length === 1;
    // With none in front: a window of its own, with that book.
    await ipc.selftestMenu(null, `open-recent:${other}`);
    out.newWindow = await until((ws) => ws.some((w) => w.root?.endsWith('/book-in-src')), 20000);
    const opened = (await windows()).find((w) => w.root?.endsWith('/book-in-src'));
    out.newWindowIsFresh = !!opened && !before.includes(opened.label);
    if (opened) {
      // Now a window has it: chosen with this one in front, that one comes forward, and nothing opens here.
      await ipc.selftestMenu('main', `open-recent:${other}`);
      await sleep(1000);
      out.broughtForward = { windows: (await windows()).length - before.length, openedHere: asked.length };
      // That window's menu: this window's book, not its own. (Its page sent the author's list when it opened the book.)
      await ipc.recentBooks(list);
      await ipc.selftestMenu(opened.label);
      out.secondInFront = await submenu();
      await ipc.selftestCloseWindow(opened.label);
      await until((ws) => ws.length === before.length, 5000);
    }
    // More… (⌃R): the palette, "Open Recent: " typed, the recent books newest first.
    studio.store.set({ recent: list });
    await ipc.recentBooks(list);
    await ipc.selftestMenu('main', 'open-recent-more');
    await sleep(400);
    out.more = {
      value: document.querySelector<HTMLInputElement>('.quick-open input')?.value ?? null,
      rows: [...document.querySelectorAll('.quick-open-row.command .quick-open-main')].map((e) => e.textContent),
    };
    studio.closeQuickOpen();
    // Clear Recently Opened: it asks first, and Cancel keeps the list.
    let question = '';
    studio.confirmAction = async (message) => ((question = message), false);
    await ipc.selftestMenu('main', 'clear-recent');
    await sleep(300);
    out.clearCancelled = { question, kept: studio.state.recent.length };
    studio.confirmAction = async () => true;
    await ipc.selftestMenu('main', 'clear-recent');
    await sleep(300);
    out.cleared = { store: studio.state.recent, stored: localStorage.getItem('studio.recentWorkspaces'), menu: await submenu(), native: await ipc.selftestMenu('main') };
  } finally {
    delete (studio as { openWorkspace?: unknown }).openWorkspace;
    studio.confirmAction = confirm;
    for (const [k, v] of kept) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
    studio.store.set({ recent: JSON.parse(localStorage.getItem('studio.recentWorkspaces') ?? '[]') });
    await ipc.recentBooks(studio.state.recent);
  }
  return out;
}

/**
 * Reload Window, in a second window with a book of its own: the page starts
 * over (a mark left on it is gone) with that book open again, not the first
 * window's. (Needs scratchpad/book-in-src next to the self-test output.)
 */
async function reloadWindowChecks() {
  const out: Record<string, unknown> = {};
  const other = `${studio.state.launch!.selftestOut!.replace(/[^/]+$/, '')}book-in-src`;
  // The second window isn't the self-test's: opening a book there makes it the author's last and recent book, and its
  // palette remembers Close Window. (Windows share these.) Put them back after.
  const kept = ['studio.lastWorkspace', 'studio.recentWorkspaces', 'studio.recentCommands'].map((k) => [k, localStorage.getItem(k)] as const);
  const windows = () => ipc.selftestWindows();
  const until = async (check: (ws: Awaited<ReturnType<typeof windows>>) => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (check(await windows())) return true;
    return false;
  };
  // The second window says what it has in the app's log (self-test eval returns nothing).
  const report = (label: string, tag: string) =>
    ipc.selftestEval(
      label,
      `window.__TAURI_INTERNALS__.invoke('ui_log', { line: ${JSON.stringify(`${tag} `)} + JSON.stringify({ mark: window.__reloadMark ?? null, root: window.__studio?.state.workspace?.root ?? null, tabs: window.__studio?.state.tabs ?? null }) })`,
    );
  const reported = async (tag: string) => {
    for (let i = 0; i < 50; i++) {
      const line = (await ipc.logs('ui')).map((l) => l.line).find((l) => l.startsWith(`${tag} `));
      if (line) return JSON.parse(line.slice(tag.length + 1)) as { mark: number | null; root: string | null; tabs: string[] | null };
      await sleep(200);
    }
    return null;
  };
  const label = await ipc.windowNew();
  await until((ws) => ws.some((w) => w.label === label), 10000);
  await sleep(3000);
  // On the welcome screen (no book yet), ⇧⌘P has what works without one.
  await ipc.selftestEval(
    label,
    `(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', code: 'KeyP', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 400));
      const rows = [...document.querySelectorAll('.quick-open-row.command .quick-open-main')].map((e) => e.textContent);
      window.__TAURI_INTERNALS__.invoke('ui_log', { line: 'palette-welcome ' + JSON.stringify({ value: document.querySelector('.quick-open input')?.value ?? null, rows }) });
      window.__studio.closeQuickOpen();
    })()`,
  );
  const welcome = (await (async () => {
    for (let i = 0; i < 25; i++) {
      const line = (await ipc.logs('ui')).map((l) => l.line).find((l) => l.startsWith('palette-welcome '));
      if (line) return JSON.parse(line.slice('palette-welcome '.length));
      await sleep(200);
    }
    return null;
  })()) as { value: string | null; rows: string[] } | null;
  out.welcome = welcome && { value: welcome.value, count: welcome.rows.length, rows: welcome.rows, needsBook: welcome.rows.filter((r) => /^(File: Save|Book:|Edit:|Assistant:)/.test(r)) };
  await ipc.selftestEval(label, `window.__studio.openWorkspace(${JSON.stringify(other)})`);
  out.opened = await until((ws) => !!ws.find((w) => w.label === label)?.root, 20000);
  await sleep(1500);
  await ipc.selftestEval(label, `window.__reloadMark = 1`);
  await report(label, 'reload-before');
  out.before = await reported('reload-before');
  await ipc.selftestEval(label, `window.__studio.reloadWindow()`);
  // The page loads again and opens its book.
  let after: Awaited<ReturnType<typeof reported>> = null;
  for (let i = 0; i < 20 && !after?.root; i++) {
    await sleep(1000);
    await report(label, `reload-after-${i}`);
    after = await reported(`reload-after-${i}`);
  }
  out.after = after;
  out.reloaded =!!after && after.mark === null && !!after.root && after.root === (out.before as { root: string } | null)?.root;
  out.mainKeptItsBook = (await windows()).find((w) => w.label === 'main')?.root === studio.state.workspace?.root;
  // Window: Close Window, from that window's palette (typed and ⏎, as the author would).
  await ipc.selftestEval(
    label,
    `(async () => {
      window.__studio.openCommandPalette();
      await new Promise((r) => setTimeout(r, 300));
      const input = document.querySelector('.quick-open input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '>close window');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`,
  );
  out.closedFromPalette = await until((ws) => !ws.some((w) => w.label === label), 5000);
  if (!out.closedFromPalette) await ipc.selftestCloseWindow(label);
  await sleep(1500);
  out.closed = !(await windows()).some((w) => w.label === label);
  for (const [k, v] of kept) {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  }
  return out;
}

/**
 * The Tasks view, after History in the activity bar: View ▸ Tasks (and the
 * palette) shows it; Needs you, At work, Open and Done (by day, then months
 * folded), with an offer to tidy quiet ones; search; a click folds out what a
 * task changed; its badge counts the tasks that need you. The pane's menu
 * lists what needs you, what's at work and the recent ones, with a way to the
 * view. While the pane is hidden, a task that needs you badges its toggle.
 * The tasks are made up for the test, and the real ones put back.
 */
async function conversationsChecks() {
  const out: Record<string, unknown> = {};
  const layout = localStorage.getItem('react-resizable-panels:studio-panes');
  const sidebar = studio.state.sidebar;
  const agentShown = () => !!document.querySelector('.titlebar button[aria-label^="Assistant"][aria-pressed="true"]');
  const labels = () => [...document.querySelectorAll('.activity-bar button')].map((b) => b.getAttribute('aria-label') ?? '');
  out.activityIcons = labels();
  out.tasksAfterHistory = labels().findIndex((l) => l.startsWith('Tasks')) === labels().findIndex((l) => l.startsWith('History')) + 1;
  out.paletteLabel = available(paletteCommands(studio)).find((c) => c.id === 'show-tasks')?.title;
  await studio.menuCommand('show-tasks');
  await sleep(500);
  out.fromMenu = { sidebar: studio.state.sidebar, view: !!document.querySelector('.tasks-panel'), title: document.querySelector('.explorer .pane-title')?.textContent };

  const saved = { tasks: studio.state.agent.tasks, background: studio.state.agent.background };
  // The made-up tasks stay: no reloading the real ones, and no check that ends the one "at work" (the assistant doesn't know it).
  const stubbed = { loadTasks: studio.loadTasks, pollBackground: (studio as any).pollBackground };
  studio.loadTasks = async () => {};
  (studio as any).pollBackground = async () => {};
  const now = Date.now();
  const day = 86_400_000;
  const chapter = studio.state.names.chapters.find((c) => c !== studio.state.names.entry) ?? 'main.typ';
  const version = studio.state.history.versions[0]?.id ?? '';
  const made = (id: string, title: string, more: Partial<TaskSummary>): TaskSummary => ({ id, sessionId: id, title, status: 'open', updated: now, tokens: null, ...more });
  studio.store.set((s) => ({
    agent: {
      ...s.agent,
      tasks: [
        made('st-ask', 'Selftest: has a question', { updated: now - 4 * 60_000 }),
        made('st-busy', 'Selftest: at work', { updated: now - 60_000 }),
        made('st-open', 'Selftest: open, changed a chapter', { updated: now - 3_600_000, tokens: 22_000, mode: 'write', asked: 'Make the fog in this chapter do more work', turns: 3, files: { [chapter]: { added: 3, deleted: 14, version } } }),
        made('st-talk', 'Selftest: open, a talk', { updated: now - 2 * 3_600_000, mode: 'discuss' }),
        made('st-quiet', 'Selftest: quiet for weeks', { updated: now - 20 * day, mode: 'ask' }),
        made('st-done', 'Selftest: done today', { status: 'done', updated: now - 2 * 3_600_000, doneAt: now - 3_600_000, mode: 'ask' }),
        made('st-old', 'Selftest: done long ago', { status: 'done', updated: now - 70 * day }),
      ],
      background: {
        'st-ask': { running: false, attention: 'question', unread: false, label: '', since: now },
        'st-busy': { running: true, attention: null, unread: false, label: 'Reading “The Storm” (chapter 2)', since: now },
      },
    },
  }));
  await sleep(400);
  const icon = () => document.querySelector('.activity-bar button[aria-label^="Tasks"]');
  const text = (sel: string) => [...document.querySelectorAll(sel)].map((e) => e.textContent?.trim());
  out.view = {
    sections: text('.tasks-section-head'),
    days: text('.tasks-day'),
    months: text('.tasks-month-head'),
    rows: [...document.querySelectorAll('.tasks-row')].map((r) => r.getAttribute('aria-label')),
    lines: text('.tasks-note, .tasks-meta'),
    tidy: document.querySelector('.tasks-tidy')?.textContent,
    badge: { text: icon()?.querySelector('.activity-badge')?.textContent, amber: !!icon()?.querySelector('.activity-badge.attention'), label: icon()?.getAttribute('aria-label') },
  };
  out.snapshotView = await snap('tasks-view');
  // A click folds out what it changed (the made-up task can't open in the pane: that's a toast, cleared).
  document.querySelector<HTMLElement>('[data-task="st-open"] .tasks-row')?.click();
  await sleep(400);
  out.folded = { detail: document.querySelector('[data-task="st-open"] .tasks-detail')?.textContent, files: text('[data-task="st-open"] .history-file') };
  out.snapshotFolded = await snap('tasks-folded');
  studio.store.set({ toast: null });
  // Search: the title, or what was asked (shown under the title).
  const input = document.querySelector<HTMLInputElement>('.tasks-search input')!;
  const search = async (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(250);
    return { filter: document.querySelector('.tasks-filter span')?.textContent, rows: [...document.querySelectorAll('.tasks-row')].map((r) => r.getAttribute('aria-label')), marked: text('.tasks-note mark') };
  };
  out.search = { title: await search('quiet'), asked: await search('fog'), none: await search('zzzz') };
  await search('');
  // No task needs you, one at work: a blue dot, no number.
  studio.store.set((s) => ({ agent: { ...s.agent, background: { 'st-busy': s.agent.background['st-busy'] } } }));
  await sleep(300);
  out.busyOnly = { badge: !!icon()?.querySelector('.activity-badge'), dot: !!icon()?.querySelector('.activity-dot') };
  studio.store.set((s) => ({ agent: { ...s.agent, background: { ...s.agent.background, 'st-ask': { running: false, attention: 'question', unread: false, label: '', since: now } } } }));
  await sleep(300);
  // The pane's menu: what needs you, what's at work, the recent ones, and the view.
  if (!agentShown()) studio.events.emit('toggle-pane', 'agent');
  await sleep(300);
  document.querySelector<HTMLButtonElement>('.task-trigger')?.click();
  await sleep(400);
  out.menu = { items: text('.task-popover .task-section, .task-popover .task-row .task-title, .task-all'), find: !!document.querySelector('.task-popover .task-find input') };
  out.snapshotMenu = await snap('tasks-menu');
  document.querySelector<HTMLButtonElement>('.task-popover .task-all')?.click();
  await sleep(300);
  out.menuToView = { closed: !document.querySelector('.task-popover'), sidebar: studio.state.sidebar };
  studio.loadTasks = stubbed.loadTasks;
  (studio as any).pollBackground = stubbed.pollBackground;
  studio.store.set((s) => ({ agent: { ...s.agent, tasks: saved.tasks, background: saved.background } }));
  studio.showSidebar(sidebar);
  // A task in the background asks a question while the pane is hidden: the toggle has a badge.
  const background = studio.state.agent.background;
  studio.store.set((s) => ({ agent: { ...s.agent, background: { ...s.agent.background, 'selftest-task': { running: false, attention: 'question', unread: false, label: '', since: Date.now() } } } }));
  studio.events.emit('toggle-pane', 'agent');
  await sleep(300);
  const toggle = () => document.querySelector('.titlebar button[aria-label^="Assistant"]');
  out.badgeHidden = { badge: !!toggle()?.querySelector('.titlebar-badge'), title: toggle()?.getAttribute('title') };
  studio.events.emit('toggle-pane', 'agent');
  await sleep(300);
  out.badgeShown = !!toggle()?.querySelector('.titlebar-badge');
  studio.store.set((s) => ({ agent: { ...s.agent, background } }));
  if (layout) localStorage.setItem('react-resizable-panels:studio-panes', layout);
  return out;
}

/**
 * The tour: each step lights up its part of the window (or none) with its card
 * beside it, inside the window; a hidden pane's step is passed over; →, ← and
 * Esc; the preview shows on its own step only. "Seen" is put back after.
 */
async function tourChecks() {
  const out: Record<string, unknown> = {};
  const seen = localStorage.getItem('studio.tourSeen');
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  const previewHidden = async () => (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden;
  const box = (sel: string) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    return r && { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) };
  };
  try {
    studio.startTour();
    const steps: Record<string, unknown>[] = [];
    for (let i = 0; i < 12 && studio.state.tour !== null; i++) {
      await sleep(300);
      const card = box('.tour-card');
      steps.push({ step: studio.state.tour, title: document.querySelector('.tour-card h2')?.textContent, spot: box('.tour-spot') ?? null, cardInWindow: !!card && card.left >= 0 && card.top >= 0 && card.right <= innerWidth && card.bottom <= innerHeight, previewHidden: await previewHidden() });
      if (i === 1) out.snapshot = await snap('tour-files');
      document.querySelector<HTMLButtonElement>('.tour-card .primary')?.click();
    }
    out.steps = steps;
    await sleep(100);
    out.ended = studio.state.tour === null && !document.querySelector('.tour');
    out.seen = localStorage.getItem('studio.tourSeen');
    // Keys, and a step about a hidden pane (the assistant's) passed over.
    studio.events.emit('toggle-pane', 'agent');
    await sleep(300);
    studio.startTour();
    await sleep(200);
    const key = (k: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    key('ArrowRight');
    await sleep(150);
    key('ArrowLeft');
    await sleep(150);
    out.keys = { back: studio.state.tour };
    for (let i = 0; i < 5; i++) {
      key('ArrowRight');
      await sleep(200);
    }
    out.passedHiddenPane = { at: studio.state.tour, title: document.querySelector('.tour-card h2')?.textContent };
    key('Escape');
    await sleep(150);
    out.escEnds = studio.state.tour === null;
    studio.events.emit('toggle-pane', 'agent');
    await sleep(300);
    out.previewBack = !(await previewHidden());
  } finally {
    studio.endTour();
    still.remove();
    if (seen === null) localStorage.removeItem('studio.tourSeen');
    else localStorage.setItem('studio.tourSeen', seen);
  }
  return out;
}

/**
 * Search (⇧⌘F): every chapter searched as typed, results under each chapter's
 * name, a result opens its file with the match selected, a bad pattern says
 * why; with `edits`, Replace All (it asks, then replaces in every file; the
 * files are put back).
 */
async function searchChecks(edits: boolean) {
  const out: Record<string, unknown> = {};
  const saved = { sidebar: studio.state.sidebar, search: studio.state.search };
  const input = () => document.querySelector<HTMLInputElement>('.search-box input');
  const type = async (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input()!, value);
    input()!.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(600);
    await waitFor(() => !studio.state.search.searching, 10000, 'the search').catch(() => {});
  };
  studio.showSearch();
  await sleep(300);
  out.view = { sidebar: studio.state.sidebar, focused: document.activeElement === input(), icon: !!document.querySelector('.activity-bar button[aria-label="Search the book"]') };
  await type('eigen');
  out.found = { total: studio.state.search.total, files: studio.state.search.results?.map((f) => f.path), heads: [...document.querySelectorAll('.search-file-name')].map((e) => e.textContent), summary: document.querySelector('.search-summary')?.textContent, marks: document.querySelectorAll('.search-match mark').length };
  out.snapshot = await snap('search');
  document.querySelector<HTMLButtonElement>('.search-match')?.click();
  await sleep(500);
  const ed = studio.editor;
  out.opened = { file: studio.state.active, selected: ed?.getModel()?.getValueInRange(ed.getSelection()!) };
  document.querySelector<HTMLButtonElement>('.search-toggle[aria-label^="A pattern"]')?.click();
  await type('eigen(');
  out.badPattern = studio.state.search.error;
  document.querySelector<HTMLButtonElement>('.search-toggle[aria-label^="A pattern"]')?.click();
  if (edits) {
    const files = (studio.state.search.results ?? []).map((f) => f.path);
    await type('eigenvalue');
    const originals = await Promise.all((studio.state.search.results ?? []).map(async (f) => [f.path, (await ipc.fsRead(f.path)).text] as const));
    const confirm = studio.confirmAction;
    const asked: string[] = [];
    studio.confirmAction = async (m) => (asked.push(m), true);
    studio.setSearch({ replace: 'characteristic value' });
    const before = studio.state.search.total;
    await studio.replaceAll();
    studio.confirmAction = confirm;
    out.replaceAll = { before, after: studio.state.search.total, asked, files: files.length };
    for (const [path, text] of originals) await ipc.fsWrite(path, text, await ipc.fsHash(path));
    await sleep(500);
  }
  studio.store.set({ search: saved.search });
  studio.showSidebar(saved.sidebar);
  return out;
}

/**
 * Rename Label (F2) and Find All References (⇧F12), through Monaco's own keys:
 * the peek lists the label in one chapter and its reference in another, the
 * box renames both (on disk too), Undo puts them back; a label on two things
 * is renamed alone, and a citation, plain text or a name taken can't be.
 */
async function labelChecks() {
  const out: Record<string, unknown> = {};
  const ch1 = 'chapters/ch1-vectors.typ';
  const ch2 = 'chapters/ch2-eigenvalues.typ';
  const originals = { [ch1]: (await ipc.fsRead(ch1)).text, [ch2]: (await ipc.fsRead(ch2)).text };
  await studio.openFile(ch2);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  // A run before on this copy can leave its text unsaved, and the book brings that back: start from the file.
  if (model.getValue() !== originals[ch2]) {
    model.setValue(originals[ch2]);
    await studio.save(ch2);
  }
  const at = (needle: string, into = 2) => {
    const p = model.getPositionAt(model.getValue().indexOf(needle) + into);
    editor.setPosition(p);
    editor.focus();
    return p;
  };
  // A key as Monaco reads it (its keyCode), sent where the focus is.
  const key = (code: string, keyCode: number, shiftKey = false) => {
    const e = new KeyboardEvent('keydown', { key: code, code, shiftKey, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { get: () => keyCode });
    (document.activeElement ?? document.body).dispatchEvent(e);
  };
  const toast = () => studio.state.toast?.text ?? null;
  const where = (l: { uri: { path: string }; range: { startLineNumber: number; startColumn: number; endColumn: number } }) =>
    `${l.uri.path.split('/').slice(-2).join('/')}:${l.range.startLineNumber}:${l.range.startColumn}-${l.range.endColumn}`;
  try {
    // ⇧F12 on @ch-vectors in chapter 2: its label in chapter 1, and the reference.
    out.references = (await studio.labelReferences(model, at('@ch-vectors'), true)).map(where);
    out.citation = (await studio.labelReferences(model, at('@axler2015'), true)).map(where);
    // The peek, from ⇧F12 (on the reference: the label as well, though it has just the one) and from the palette.
    const peek = async (open: () => void, name: string) => {
      open();
      await waitFor(() => document.querySelector('.peekview-widget .monaco-list-row'), 5000, 'the peek').catch(() => {});
      await sleep(400);
      // The peek's preview is an editor of its own.
      for (const e of monaco.editor.getEditors()) e.render(true);
      const widget = document.querySelector('.peekview-widget');
      const seen = { open: !!widget, title: widget?.querySelector('.peekview-title')?.textContent, rows: [...(widget?.querySelectorAll('.monaco-list-row') ?? [])].map((r) => r.textContent), snapshot: await snap(name) };
      key('Escape', 27);
      await sleep(300);
      return { ...seen, closed: !document.querySelector('.peekview-widget') };
    };
    out.peek = await peek(() => (at('@ch-vectors'), key('F12', 123, true)), 'labels-peek');
    // In the light theme too (this window's only: nothing is saved).
    await setAppTheme('light');
    await sleep(300);
    try {
      out.peekPalette = await peek(() => (at('@eq-diag'), studio.editorAction('editor.action.referenceSearch.trigger')), 'labels-peek-palette');
    } finally {
      await setAppTheme(null);
    }

    // What can't be renamed says so where the cursor is, in Monaco's bubble.
    out.rejects = {
      citation: (await studio.renameLocation(model, at('@axler2015'))).rejectReason,
      text: (await studio.renameLocation(model, at('Rearranging'))).rejectReason,
    };
    const bubbles: string[] = [];
    const watch = new MutationObserver((changes) => {
      for (const c of changes) for (const n of c.addedNodes) if (n instanceof HTMLElement && (n.matches('.monaco-editor-overlaymessage') || n.querySelector('.monaco-editor-overlaymessage'))) bubbles.push(n.textContent ?? '');
    });
    watch.observe(document.body, { childList: true, subtree: true });
    at('@axler2015');
    key('F2', 113);
    await sleep(800);
    watch.disconnect();
    out.rejectMessage = { seen: bubbles, still: document.querySelector('.monaco-editor-overlaymessage')?.textContent ?? null, focus: editor.hasTextFocus(), windowFocus: document.hasFocus() };
    key('Escape', 27);

    // F2 on the reference: the box over its name, then a new name and Enter.
    at('@ch-vectors', 3);
    key('F2', 113);
    const input = await waitFor(() => document.querySelector<HTMLInputElement>('.rename-box .rename-input'), 5000, 'the rename box').catch(() => null);
    await sleep(300);
    editor.render(true);
    out.box = { value: input?.value, selected: input && input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0), focused: document.activeElement === input };
    out.boxSnapshot = await snap('labels-rename-box');
    if (input) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '@ch-linear');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      key('Enter', 13);
    }
    await waitFor(() => toast()?.startsWith('Renamed'), 8000, 'the rename').catch(() => {});
    await sleep(500);
    out.renamed = {
      toast: toast(),
      undo: studio.state.toast?.actions?.map((a) => a.label),
      boxGone: !document.querySelector('.rename-box .rename-input:focus'),
      ch1Disk: (await ipc.fsRead(ch1)).text.split('\n')[0],
      ch2Editor: model.getLineContent(18).slice(0, 48),
      ch2Disk: (await ipc.fsRead(ch2)).text.split('\n')[17].slice(0, 48),
      ch2Dirty: !!studio.state.dirty[ch2],
    };
    await studio.state.toast?.actions?.find((a) => a.label === 'Undo')?.run();
    await waitFor(() => toast()?.includes('again'), 5000, 'the undo').catch(() => {});
    out.undone = { toast: toast(), ch1: (await ipc.fsRead(ch1)).text === originals[ch1], ch2: model.getValue() === originals[ch2] };

    // A name taken, or one that can't be a label's.
    await studio.renameLabel(model, at('@ch-vectors'), 'eq-eigen');
    out.taken = toast();
    await studio.renameLabel(model, at('@ch-vectors'), 'my chapter');
    out.badName = toast();

    // Two things labelled <eq-diag>: a reference can't say which, the label is renamed alone.
    model.pushEditOperations([], [{ range: model.getFullModelRange().collapseToEnd(), text: '\n$ x $ <eq-diag>\n' }], () => null);
    out.twiceRef = (await studio.renameLocation(model, at('@eq-diag'))).rejectReason;
    const second = model.getPositionAt(model.getValue().lastIndexOf('<eq-diag>') + 2);
    out.twiceLabel = (await studio.renameLocation(model, second)).text;
    await studio.renameLabel(model, second, 'eq-diag-2');
    const text = model.getValue();
    out.twice = { toast: toast(), labels: [...text.matchAll(/<(eq-diag[^>]*)>/g)].map((m) => m[1]), refs: [...text.matchAll(/@(eq-diag\S*)/g)].map((m) => m[1]) };
  } finally {
    for (const [path, text] of Object.entries(originals)) {
      const doc = studio.docs?.get(path);
      if (doc) doc.model.setValue(text);
      await ipc.fsWrite(path, text, await ipc.fsHash(path));
    }
    await studio.save(ch2).catch(() => {});
  }
  return out;
}

/** Contents: the chapters in order, numbered, with their sections and words; a click goes there, and the place the cursor is under is lit. */
async function contentsChecks() {
  const out: Record<string, unknown> = {};
  const sidebar = studio.state.sidebar;
  await waitFor(() => studio.state.names.chapters.every((c) => studio.state.contents[c]), 15000, 'the chapters').catch(() => {});
  studio.revealSidebar('contents');
  await sleep(300);
  const rows = () => [...document.querySelectorAll('.contents-row')];
  out.rows = rows().map((r) => `${r.classList.contains('here') ? '> ' : ''}${r.querySelector('.contents-number')?.textContent ?? ''}|${r.querySelector('.contents-title')?.textContent}|${r.querySelector('.contents-words')?.textContent ?? ''}`);
  out.total = document.querySelector('.contents-total')?.textContent;
  const section = rows().find((r) => r.classList.contains('depth-1')) as HTMLButtonElement | undefined;
  section?.click();
  await sleep(500);
  out.clicked = { title: section?.textContent, active: studio.state.active, line: studio.state.cursor?.line, lit: document.querySelector('.contents-row.here')?.textContent };
  out.snapshot = await snap('contents');
  // The title bar's toggle: Collapse All leaves just the chapters (the one the cursor is in lit), Expand All brings every section back.
  const toggle = () => document.querySelector<HTMLButtonElement>('.explorer .pane-header .pane-action');
  const fold = async () => {
    const label = toggle()?.getAttribute('aria-label');
    toggle()?.click();
    await sleep(200);
    return { clicked: label, now: toggle()?.getAttribute('aria-label'), rows: rows().length, sections: rows().filter((r) => r.classList.contains('depth-1')).length, lit: document.querySelector('.contents-row.here')?.textContent };
  };
  out.collapsed = await fold();
  out.collapsedSnapshot = await snap('contents-collapsed');
  out.expanded = await fold();
  // Opened again (too short to show it all), it scrolls to the place the cursor is under: the last chapter's last section.
  const short = document.createElement('style');
  short.textContent = '.contents-panel{max-height:90px!important}';
  document.head.append(short);
  const last = studio.state.names.chapters.at(-1)!;
  await studio.openAt(last, studio.state.contents[last].headings.at(-1)!.line);
  const seen = async () => {
    await sleep(400);
    const list = document.querySelector('.contents-panel')!.getBoundingClientRect();
    const lit = document.querySelector('.contents-row.here')?.getBoundingClientRect();
    return { lit: document.querySelector('.contents-row.here')?.textContent, inView: !!lit && lit.top >= list.top && lit.bottom <= list.bottom };
  };
  studio.showSidebar('files');
  await sleep(200);
  studio.revealSidebar('contents');
  out.revealed = await seen();
  // A hidden sidebar keeps the list: showing it again scrolls there too.
  document.querySelector('.contents-panel')!.scrollTop = 0;
  studio.events.emit('toggle-pane', 'explorer');
  await sleep(300);
  studio.events.emit('toggle-pane', 'explorer');
  out.revealedAgain = await seen();
  // Another file brought to the front while it shows: the list scrolls to that one.
  const first = studio.state.names.chapters[0];
  await studio.openAt(first, studio.state.contents[first].headings.at(-1)!.line);
  out.followed = await seen();
  short.remove();
  studio.showSidebar(sidebar);
  return out;
}

/** The activity bar: the open view's icon hides the sidebar, any icon brings it back at that view. */
async function activityChecks() {
  const out: Record<string, unknown> = {};
  const sidebarWidth = () => Math.round(document.querySelector('.explorer')?.getBoundingClientRect().width ?? 0);
  const icon = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.activity-bar button')].find((b) => b.getAttribute('aria-label')?.startsWith(label));
  const click = async (label: string) => {
    icon(label)?.click();
    await sleep(400);
    return { width: sidebarWidth(), view: studio.state.sidebar, on: document.querySelector('.activity-bar .on')?.getAttribute('aria-label')?.split(':')[0] ?? null };
  };
  const saved = studio.state.sidebar;
  studio.showSidebar('files');
  await sleep(200);
  out.start = { width: sidebarWidth() };
  out.clickOpenView = await click('Files');
  out.barStillThere = !!document.querySelector('.activity-bar') && (document.querySelector('.activity-bar')?.getBoundingClientRect().width ?? 0) > 20;
  out.snapshotClosed = await snap('activity-closed');
  out.clickAgain = await click('Files');
  out.clickOther = await click('Review');
  await click('Review');
  out.whileClosedOther = await click('Files');
  // Hovering an icon says what it's for, in a card beside it: after a moment, then at once on the
  // next icon; leaving or clicking closes it. React makes enter and leave from the mouseout of what's left.
  const move = (from: Element, to: Element) => from.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: to }));
  const away = document.querySelector('.statusbar')!;
  const card = () => document.querySelector<HTMLElement>('.view-tip');
  const read = () => card() && { name: card()!.querySelector('.view-tip-name')?.textContent, about: card()!.querySelector('.view-tip-about')?.textContent, note: card()!.querySelector('.view-tip-note')?.textContent ?? null };
  move(away, icon('History')!);
  const atOnce = !!card();
  await sleep(600);
  const history = read();
  const r = card()?.getBoundingClientRect();
  const i = icon('History')!.getBoundingClientRect();
  move(icon('History')!, icon('Review')!);
  await sleep(30);
  const review = read();
  move(icon('Review')!, away);
  await sleep(30);
  const closedOnLeave = !card();
  move(away, icon('Settings')!);
  await sleep(600);
  const settings = read();
  icon('Settings')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  await sleep(30);
  out.tips = { atOnce, history, review, closedOnLeave, settings, closedOnClick: !card(), besideIcon: !!r && r.left >= i.right && Math.abs(r.top + r.height / 2 - (i.top + i.height / 2)) < 2, noNativeTitle: !document.querySelector('.activity-bar button[title]') };
  move(icon('Settings')!, away);
  studio.showSidebar(saved);
  return out;
}

/** Switching sidebar views keeps the sidebar's width (as in VS Code). */
async function sidebarWidthChecks() {
  const out: Record<string, unknown> = {};
  const width = (sel: string) => Math.round((document.querySelector(sel)?.getBoundingClientRect().width ?? 0) * 10) / 10;
  const measure = () => ({ view: studio.state.sidebar, sidebar: width('.explorer'), bar: width('.activity-bar') });
  const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('.activity-bar [role="tab"]')];
  const labels = tabs().map((b) => b.getAttribute('aria-label')!);
  // A real click: pointer events (the panel library listens on the document), then the click.
  const press = (el: HTMLElement, dx = 0) => {
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2 + dx, clientY: r.top + r.height / 2, pointerId: 1, pointerType: 'mouse', button: 0, isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointermove', init));
    el.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', init));
    el.dispatchEvent(new MouseEvent('click', init));
  };
  const switchAll = async () => {
    const rows: ReturnType<typeof measure>[] = [];
    for (const label of labels) {
      const b = tabs().find((x) => x.getAttribute('aria-label') === label);
      if (!b || b.classList.contains('on')) continue;
      press(b);
      await sleep(400);
      rows.push(measure());
    }
    return { rows, same: new Set(rows.map((r) => `${r.sidebar}/${r.bar}`)).size === 1 };
  };
  const saved = studio.state.sidebar;
  const layoutKey = 'react-resizable-panels:studio-panes';
  const savedLayout = localStorage.getItem(layoutKey);
  out.start = measure();
  out.views = await switchAll();
  // Drag the sidebar's edge wider: every view keeps the new width.
  const sep = document.querySelector<HTMLElement>('.workbench > .panes > .separator')!;
  const r = sep.getBoundingClientRect();
  const drag = (type: string, x: number) =>
    sep.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: r.top + r.height / 2, pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, isPrimary: true }));
  const x0 = r.left + r.width / 2;
  drag('pointermove', x0);
  drag('pointerdown', x0);
  for (let i = 1; i <= 10; i++) drag('pointermove', x0 + 12 * i);
  drag('pointerup', x0 + 120);
  await sleep(400);
  out.afterDrag = measure();
  out.viewsAfterDrag = await switchAll();
  // Hide it (the open view's icon), then open it from another icon (pressed near the bar's right edge): same width.
  const on = tabs().find((b) => b.classList.contains('on'))!;
  press(on);
  await sleep(400);
  out.hidden = measure();
  press(tabs().find((b) => b !== on)!, 18);
  await sleep(400);
  out.reopened = measure();
  studio.showSidebar(saved);
  if (savedLayout) localStorage.setItem(layoutKey, savedLayout);
  return out;
}

/**
 * The dividers between the panes, as VS Code's: 4 px bands of the title bar's
 * colour, the book's when it has one. A press 5 px into the editor beside one
 * moves it and never reaches the editor's scrollbar (it jumped the text); 12 px
 * in, the scrollbar has it. Beside a hidden pane there's no band.
 */
async function dividerChecks() {
  const out: Record<string, unknown> = {};
  const layoutKey = 'react-resizable-panels:studio-panes';
  const savedLayout = localStorage.getItem(layoutKey);
  const dividers = () => [...document.querySelectorAll<HTMLElement>('.workbench > .panes > .separator')];
  const look = () => ({
    titlebar: getComputedStyle(document.querySelector('.titlebar')!).backgroundColor,
    dividers: dividers().map((d) => ({ width: d.getBoundingClientRect().width, hidden: d.classList.contains('beside-hidden'), background: getComputedStyle(d).backgroundColor })),
  });
  const matches = (l: ReturnType<typeof look>) => l.dividers.every((d) => d.hidden || (d.width === 4 && d.background === l.titlebar));
  out.plain = look();
  // In a book's colour, set on the page as useBookColor does (the book's file isn't written).
  const root = document.documentElement;
  const own = root.dataset.bookColor;
  const palette = bookPalette('#7f52ff');
  if (!own) {
    for (const [name, value] of Object.entries(palette)) root.style.setProperty(name, value);
    root.dataset.bookColor = '#7f52ff';
  }
  out.book = look();
  if (!own) {
    for (const name of Object.keys(palette)) root.style.removeProperty(name);
    delete root.dataset.bookColor;
  }
  const ed = studio.editor;
  const divider = dividers()[1];
  const bar = document.querySelector<HTMLElement>('.monaco-editor .scrollbar.vertical');
  if (!ed || !bar || divider.classList.contains('beside-hidden')) return { ...out, ok: false, error: 'no editor beside a preview' };
  // A press on the editor's scrollbar `dx` from the divider, dragged `by` px across.
  const press = async (dx: number, by: number) => {
    ed.setScrollTop(0);
    await sleep(150);
    const r = divider.getBoundingClientRect();
    const [x, y] = [r.left + dx, r.top + r.height * 0.6];
    let saw = false;
    const note = () => (saw = true);
    bar.addEventListener('pointerdown', note);
    const ev = (type: string, at: number, buttons: number) => new PointerEvent(type, { bubbles: true, cancelable: true, clientX: at, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0, buttons, isPrimary: true });
    bar.dispatchEvent(ev('pointermove', x, 0));
    bar.dispatchEvent(ev('pointerdown', x, 1));
    for (let i = 1; i <= 4; i++) {
      document.dispatchEvent(ev('pointermove', x + (by * i) / 4, by ? 1 : 0));
      await sleep(16);
    }
    document.dispatchEvent(ev('pointerup', x + by, 0));
    bar.removeEventListener('pointerdown', note);
    await sleep(300);
    return { dx, scrollbarSaw: saw, moved: Math.round(divider.getBoundingClientRect().left - r.left), scrolledTo: Math.round(ed.getScrollTop()) };
  };
  out.canScroll = ed.getScrollHeight() > ed.getLayoutInfo().height;
  out.beside = await press(-5, 40);
  out.back = await press(2, -40);
  out.away = await press(-12, 0);
  ed.setScrollTop(0);
  // The preview hidden: no band where it was, one between the editor and the assistant.
  studio.events.emit('toggle-pane', 'preview');
  await sleep(400);
  out.previewHidden = look();
  studio.events.emit('toggle-pane', 'preview');
  await sleep(400);
  if (savedLayout) localStorage.setItem(layoutKey, savedLayout);
  type P = Awaited<ReturnType<typeof press>>;
  const [beside, back, away] = [out.beside, out.back, out.away] as P[];
  const hidden = (out.previewHidden as ReturnType<typeof look>).dividers;
  out.ok =
    matches(out.plain as ReturnType<typeof look>) && matches(out.book as ReturnType<typeof look>) &&
    (out.book as ReturnType<typeof look>).titlebar !== (out.plain as ReturnType<typeof look>).titlebar &&
    beside.moved === 40 && !beside.scrollbarSaw && beside.scrolledTo === 0 && back.moved === -40 &&
    away.moved === 0 && away.scrollbarSaw &&
    hidden[1].hidden && hidden[1].width === 0 && (hidden[2].hidden || hidden[2].width === 4);
  return out;
}

/** Reading part of a file: the read tool, never a question; an explicit `sed -n` runs without one too (real model, Ask first). */
async function readToolsChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  const policy = studio.state.settings.permissions;
  studio.updateSettings({ permissions: PRESETS.ask.permissions });
  const run = async (prompt: string) => {
    studio.newSession();
    const reply = await askAgent(prompt);
    const items = studio.state.agent.items;
    return {
      reply: reply.slice(0, 160),
      tools: items.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} ${(i as any).summary} → ${(i as any).status}`),
      asked: items.filter((i) => i.kind === 'permission').map((i) => `${(i as any).action}: ${(i as any).resources?.join(' ')}`),
    };
  };
  out.plain = await run("What do lines 12 to 18 of chapters/ch2-eigenvalues.typ say? Don't change anything.");
  out.sed = await run("Run exactly this in the shell and tell me what it prints: sed -n '12,14p' chapters/ch2-eigenvalues.typ");
  out.rows = [...document.querySelectorAll('.tool summary')].map((e) => e.textContent);
  out.snapshotRows = await snap('tool-rows');
  // A command that asks: the question in words, the command folded away; then turned down.
  studio.newSession();
  void studio.send("Run exactly this in the shell and tell me the result: python3 -c 'print(6*7)'");
  await waitFor(() => studio.state.agent.items.some((i) => i.kind === 'permission' && (i as any).state === 'pending'), 90000, 'permission').catch(() => {});
  await sleep(300);
  out.question = document.querySelector('.permission.pending .permission-title')?.textContent;
  out.questionCommand = document.querySelector('.permission.pending .permission-command pre')?.textContent;
  out.activityWhileAsking = document.querySelector('.activity-line')?.textContent;
  out.snapshotQuestion = await snap('permission-question');
  const pending = studio.state.agent.items.find((i) => i.kind === 'permission' && (i as any).state === 'pending');
  if (pending) await studio.replyPermission(pending.id, 'reject');
  await sleep(500);
  out.afterReject = document.querySelector('.permission .permission-title')?.textContent;
  out.debug = {
    agentPaneWidth: Math.round(document.querySelector('.agent-pane')?.getBoundingClientRect().width ?? -1),
    kinds: studio.state.agent.items.map((i) => `${i.kind}${i.kind === 'tool' ? `:${(i as any).name}` : ''}${i.kind === 'permission' ? `:${(i as any).state}` : ''}`),
    toolEls: document.querySelectorAll('.tool').length,
  };
  await waitFor(() => !studio.state.agent.running, 60000, 'stop').catch(() => {});
  studio.updateSettings({ permissions: policy });
  return out;
}

/** A one-page PDF that says `text` (Helvetica), with its offsets right, so any reader takes it. */
function textPdf(text: string): Uint8Array<ArrayBuffer> {
  const content = `BT /F1 28 Tf 40 100 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

/**
 * Files attached to a message: while files are dragged the chat is outlined,
 * and lit up in the mode's colour once they're over it; a drop anywhere else
 * does nothing; dropped, pasted and file-tree files go with the next message
 * (copies in .foreword/attachments/, which git ignores; a book file where it
 * is). With an agent (Claude Code, Haiku): it reads the word in a picture
 * (sent in the message) and in a PDF (opened from the book), and the message
 * shows both once the task is opened again. Scratch book only.
 */
async function attachmentChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  try {
    if (withAgent) {
      studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
      await sleep(500);
      await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
      if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
      const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
      if (haiku) await studio.selectModel(haiku);
    }
    studio.newSession();
    for (const f of studio.state.agent.files) studio.removeFile(f.path);
    await sleep(300);

    // A picture with a word in it, and a PDF with another.
    const canvas = new OffscreenCanvas(520, 160);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 520, 160);
    ctx.fillStyle = '#111';
    ctx.font = 'bold 56px Helvetica';
    ctx.fillText('PELICAN 7342', 30, 100);
    const png = await canvas.convertToBlob({ type: 'image/png' });
    const picture = new File([png], 'secret word.png', { type: 'image/png' });
    const pdf = new File([textPdf('OSPREY 5521')], 'brief.pdf', { type: 'application/pdf' });

    const pane = document.querySelector('.agent-pane')!;
    const transcript = pane.querySelector('.transcript')!;
    const editorEl = document.querySelector('.monaco-editor .view-lines') ?? document.querySelector('.monaco-editor')!;
    const drag = (type: string, target: Element, dataTransfer: DataTransfer) => {
      const e = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
      target.dispatchEvent(e);
      return e;
    };
    const files = new DataTransfer();
    files.items.add(picture);
    files.items.add(pdf);
    out.dataTransfer = { types: [...files.types], items: files.items.length };

    // Over the window, outside the chat: the chat outlined, where to drop.
    drag('dragenter', editorEl, files);
    const refusedOver = drag('dragover', editorEl, files);
    await sleep(80);
    out.elsewhere = { outlined: !!document.querySelector('.drop-zone:not(.over)'), refused: refusedOver.defaultPrevented && files.dropEffect === 'none' };
    // Over the chat: lit up, in the mode's colour.
    drag('dragenter', transcript, files);
    drag('dragleave', editorEl, files);
    drag('dragover', transcript, files);
    await sleep(120);
    const zone = document.querySelector<HTMLElement>('.drop-zone.over');
    out.over = {
      shown: !!zone,
      className: zone?.className,
      text: zone?.textContent,
      mode: zone && getComputedStyle(zone).getPropertyValue('--mode').trim(),
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      background: zone && getComputedStyle(zone).backgroundColor,
    };
    out.snapshotOver = await snap('attach-over');
    // Gone again when the drag leaves.
    drag('dragleave', transcript, files);
    await sleep(80);
    out.afterLeave = !!document.querySelector('.drop-zone');

    // Dropped: copies in the book, shown in the message box.
    drag('dragenter', transcript, files);
    drag('dragover', transcript, files);
    drag('drop', transcript, files);
    await waitFor(() => studio.state.agent.files.length >= 2, 10000, 'dropped files').catch(() => {});
    out.afterDrop = { zone: !!document.querySelector('.drop-zone'), files: studio.state.agent.files };
    const [pic] = studio.state.agent.files;
    if (pic) out.copy = { bytes: (await ipc.fsReadBytes(pic.path)).byteLength, original: png.size };
    out.gitignore = await ipc.fsRead('.foreword/attachments/.gitignore').then((f) => f.text, errorMessage);
    out.inFileList = (await ipc.workspaceList()).filter((f) => f.startsWith('.foreword/attachments'));
    await waitFor(() => (document.querySelector<HTMLImageElement>('.in-composer img')?.naturalWidth ?? 0) > 0, 5000, 'thumbnail').catch(() => {});
    out.composer = {
      tiles: [...document.querySelectorAll('.in-composer > *')].map((e) => `${e.className}: ${e.textContent}`),
      thumbnail: document.querySelector<HTMLImageElement>('.in-composer img')?.naturalWidth,
      sendEnabled: !document.querySelector<HTMLButtonElement>('.composer .send-button.primary')?.disabled,
    };
    out.snapshotComposer = await snap('attach-composer');

    // Dropped on the editor: refused, nothing attached, the text as it was.
    const stray = new DataTransfer();
    stray.items.add(new File(['stray words'], 'stray.txt', { type: 'text/plain' }));
    const before = { files: studio.state.agent.files.length, text: studio.editor?.getValue() };
    const strayOver = drag('dragover', editorEl, stray);
    const strayDrop = drag('drop', editorEl, stray);
    await sleep(300);
    out.dropOnEditor = { refused: strayOver.defaultPrevented, dropPrevented: strayDrop.defaultPrevented, attached: studio.state.agent.files.length - before.files, textSame: studio.editor?.getValue() === before.text };

    // Pasted: a screenshot is attached with a name of its own; text pastes as text.
    const textarea = document.querySelector<HTMLTextAreaElement>('.composer textarea')!;
    const clip = new DataTransfer();
    clip.items.add(new File([png], 'image.png', { type: 'image/png' }));
    const paste = new ClipboardEvent('paste', { clipboardData: clip, bubbles: true, cancelable: true });
    textarea.dispatchEvent(paste);
    await waitFor(() => studio.state.agent.files.some((f) => f.name.startsWith('Pasted image')), 5000, 'pasted').catch(() => {});
    const words = new DataTransfer();
    words.setData('text/plain', 'just words');
    const textPaste = new ClipboardEvent('paste', { clipboardData: words, bubbles: true, cancelable: true });
    textarea.dispatchEvent(textPaste);
    out.paste = { clipboardData: !!paste.clipboardData?.files.length, prevented: paste.defaultPrevented, pasted: studio.state.agent.files.find((f) => f.name.startsWith('Pasted image'))?.name, textLeftAlone: !textPaste.defaultPrevented };

    // From the file tree: a chapter, where it is in the book.
    out.treeDraggable = document.querySelector('.tree-row')?.getAttribute('draggable');
    const tree = new DataTransfer();
    tree.setData('application/x-foreword-paths', JSON.stringify(['chapters/ch1-vectors.typ']));
    drag('dragenter', transcript, tree);
    drag('drop', transcript, tree);
    await waitFor(() => studio.state.agent.files.some((f) => f.path === 'chapters/ch1-vectors.typ'), 5000, 'tree file').catch(() => {});
    out.fromTree = studio.state.agent.files.find((f) => f.path === 'chapters/ch1-vectors.typ') ?? null;

    // Taken off again with their ×: the pasted picture and the chapter.
    for (const f of studio.state.agent.files.filter((f) => f.name.startsWith('Pasted image') || f.path.startsWith('chapters/'))) {
      document.querySelector<HTMLButtonElement>(`.in-composer .attached-remove[aria-label="Remove ${f.name}"]`)?.click();
    }
    await sleep(100);
    out.kept = studio.state.agent.files.map((f) => f.name);

    if (withAgent) {
      const waited: string[] = [];
      const reply = await settleTurn('What word is in the picture, and what word is in the PDF? Reply with just the two words, nothing else.', waited);
      const user = studio.state.agent.items.find((i) => i.kind === 'user');
      out.turn = {
        reply: reply.slice(0, 200),
        sawPicture: /PELICAN\s*7342/i.test(reply),
        readPdf: /OSPREY\s*5521/i.test(reply),
        waited,
        tools: studio.state.agent.items.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} ${(i as any).summary} → ${(i as any).status}`),
        userFiles: user?.kind === 'user' ? user.files?.map((f) => f.name) : null,
        composerEmptied: studio.state.agent.files.length === 0,
      };
      await waitFor(() => (document.querySelector<HTMLImageElement>('.msg.user .attached-files img')?.naturalWidth ?? 0) > 0, 5000, 'message picture').catch(() => {});
      out.message = [...document.querySelectorAll('.msg.user .attached-files > *')].map((e) => `${e.className}: ${e.textContent}`);
      out.snapshotMessage = await snap('attach-message');
      // Opened again (the chat as kept), the message still shows its files.
      const taskId = studio.state.agent.taskId;
      studio.newSession();
      await sleep(300);
      if (taskId) await studio.switchTask(taskId);
      await waitFor(() => document.querySelector('.msg.user .attached-files'), 10000, 'files after reopening').catch(() => {});
      out.reopened = [...document.querySelectorAll('.msg.user .attached-files > *')].map((e) => e.className);
    }
  } finally {
    for (const f of studio.state.agent.files) studio.removeFile(f.path);
    if (withAgent) {
      studio.updateSettings(saved, { write: false });
      for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
    }
  }
  return out;
}

/**
 * "@path" in the message box: "@" lists the book's files (the open one
 * first), a folder picked opens it, a file picked goes in the words with a
 * space after, a chapter is found by its heading, Esc closes the list, and a
 * Typst label or an email lists nothing. With an agent (Claude Code, Haiku):
 * the file goes with the message, the reply knows what's in it, and the
 * message's "@path" is a link with no chip besides, also once the task is
 * opened again. localStorage keys the group changed are put back.
 */
async function mentionChecks(withAgent: boolean) {
  const out: Record<string, unknown> = {};
  const keysBefore = new Map(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]));
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const box = document.querySelector<HTMLTextAreaElement>('.composer textarea')!;
  const type = async (value: string, caret = value.length) => {
    box.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value);
    box.setSelectionRange(caret, caret);
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
  };
  // Only with the list open: ⏎ in the box otherwise sends.
  const key = async (k: string) => {
    if (!document.querySelector('.mention-menu')) return false;
    box.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    await sleep(150);
    return true;
  };
  const rows = () => [...document.querySelectorAll('.mention-menu button')].map((b) => `${b.querySelector('.mention-name')?.textContent} | ${b.querySelector('.mention-path')?.textContent}`);
  const active = () => document.querySelector('.mention-menu button.active .mention-name')?.textContent;
  try {
    studio.newSession();
    await studio.openFile('chapters/ch2-eigenvalues.typ');
    await sleep(300);
    await type('@');
    out.bare = rows();
    out.snapshotBare = await snap('mention-bare');
    await type('Is @chap');
    out.typed = rows();
    await key('Enter');
    out.folder = { box: box.value, rows: rows() };
    await key('ArrowDown');
    out.highlighted = active();
    await key('Enter');
    out.file = { box: box.value, caret: box.selectionStart, menu: !!document.querySelector('.mention-menu') };
    // Mid-message, by a chapter's heading.
    await type('Compare @eigen with the other', 'Compare @eigen'.length);
    out.byTitle = rows();
    out.snapshotTitle = await snap('mention-title');
    await key('Tab');
    out.mid = { box: box.value, caret: box.selectionStart };
    // Esc closes it until the text changes; a Typst label and an email list nothing.
    await type('see @fig');
    const listed = rows();
    await key('Escape');
    out.escape = { listed, after: rows().length, box: box.value };
    await type('fix @fig-span');
    out.label = rows().length;
    await type('mail jo@exam');
    out.email = rows().length;
    await type('');

    if (withAgent) {
      studio.updateSettings({ assistant: 'claude', permissions: PRESETS.edit.permissions }, { write: false });
      await sleep(500);
      await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
      if (studio.state.agent.status !== 'ready') return { ...out, error: studio.state.agent.error };
      const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
      if (haiku) await studio.selectModel(haiku);
      // A note with a word the model can't guess, read only if the file reaches it.
      if (!studio.state.workspace?.files.includes('memo.md')) await ipc.fsWrite('memo.md', 'Notes for later.\n\nThe code word is HERON 4471.\n', null);
      await waitFor(() => studio.state.workspace?.files.includes('memo.md'), 10000, 'memo in the file list').catch(() => {});
      studio.newSession();
      await sleep(300);
      // Typed and picked as the author would, then sent with the button.
      await type('What is the code word in @memo');
      out.memoRows = rows();
      await key('Enter');
      await type(`${box.value}? Reply with just the code word.`);
      out.sent = box.value;
      document.querySelector<HTMLButtonElement>('.composer .send-button.primary')?.click();
      const waited: string[] = [];
      const reply = await settle(waited);
      const user = studio.state.agent.items.find((i) => i.kind === 'user');
      out.turn = {
        reply: reply.slice(0, 300),
        knew: /HERON\s*4471/i.test(reply),
        waited,
        kinds: studio.state.agent.items.map((i) => (i.kind === 'tool' ? `tool:${(i as any).name} ${(i as any).summary ?? ''}` : i.kind)),
        userFiles: user?.kind === 'user' ? user.files?.map((f) => `${f.path} ${f.size}`) : null,
        mode: user?.kind === 'user' ? user.mode : null,
      };
      const shown = () => ({
        mentions: [...document.querySelectorAll('.msg.user .msg-text .mention')].map((e) => `${e.textContent} (${e.getAttribute('title')})`),
        chips: document.querySelectorAll('.msg.user .attached-files > *').length,
        text: document.querySelector('.msg.user .msg-text')?.textContent,
      });
      out.message = shown();
      out.snapshotMessage = await snap('mention-message');
      // Opened again (the chat as kept): still a link, still no chip.
      const taskId = studio.state.agent.taskId;
      studio.newSession();
      await sleep(300);
      if (taskId) await studio.switchTask(taskId);
      await waitFor(() => document.querySelector('.msg.user .msg-text'), 10000, 'message after reopening').catch(() => {});
      out.reopened = shown();
      // A click on it opens the note.
      await studio.openFile('main.typ');
      document.querySelector<HTMLButtonElement>('.msg.user .msg-text .mention')?.click();
      await sleep(400);
      out.clickOpened = studio.state.active;
    }
  } finally {
    await type('').catch(() => {});
    if (withAgent) studio.updateSettings(saved, { write: false });
    for (const k of Object.keys(localStorage)) if (!keysBefore.has(k)) localStorage.removeItem(k);
    for (const [k, v] of keysBefore) if (localStorage.getItem(k) !== v && v !== null) localStorage.setItem(k, v);
  }
  return out;
}

/** What changed draws the formulas an edit changed (the chapter is put back). */
async function mathDiffChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.history.status === 'ready', 30000, 'history');
  const file = 'chapters/ch2-eigenvalues.typ';
  const { text, hash } = await ipc.fsRead(file);
  await ipc.fsWrite(file, text.replace('$ p(lambda) = det(A - lambda I). $', '$ p(lambda) = det(lambda I - A). $'), hash);
  await sleep(300);
  await studio.history.checkpoint('save', 'Formula edit');
  const latest = studio.state.history.versions[0];
  await studio.history.showChanges(latest);
  await waitFor(() => studio.state.history.changes?.files, 15000, 'changes');
  await waitFor(() => document.querySelectorAll('.change-formula img').length >= 2, 10000, 'drawn').catch(() => {});
  out.pairs = document.querySelectorAll('.change-formula').length;
  out.drawn = document.querySelectorAll('.change-formula img').length;
  out.snapshot = await snap('math-diff');
  studio.history.closeChanges();
  const now = await ipc.fsRead(file);
  await ipc.fsWrite(file, text, now.hash);
  await sleep(300);
  await studio.history.checkpoint('save', 'Put back');
  return out;
}

/** Formulas and Typst blocks drawn in the chat (real model) and in a review comment (put back after). */
async function mathChatChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  studio.newSession();
  out.reply = (
    await askAgent(
      "Without changing or reading any files: what is the characteristic polynomial of the 2×2 matrix with entries a, b, c, d? Give it as one inline formula in a sentence, then show the Typst markup for it as a display equation in a typst block.",
    )
  ).slice(0, 400);
  await waitFor(() => document.querySelectorAll('.transcript img.typst-inline, .transcript .typst-block img').length > 0, 15000, 'drawn').catch(() => {});
  await sleep(500);
  out.inlineFormulas = document.querySelectorAll('.transcript img.typst-inline').length;
  out.blocks = document.querySelectorAll('.transcript .typst-block img').length;
  out.unrendered = [...document.querySelectorAll('.transcript code.md-math')].map((e) => e.textContent);
  out.snapshot = await snap('math-chat');
  // A review comment with a formula.
  await studio.openFile('chapters/ch2-eigenvalues.typ');
  await waitFor(() => studio.editor?.getModel(), 10000, 'editor');
  studio.editor!.setSelection(new monaco.Range(3, 1, 3, 10));
  await studio.addComment();
  await sleep(300);
  await studio.saveDraftComment('Should this be $det(A - lambda I) = 0$ instead?');
  await sleep(1500);
  out.commentFormulas = document.querySelectorAll('.comment-text img.typst-inline').length;
  out.snapshotComment = await snap('math-comment');
  const added = studio.state.review.comments.find((c) => c.text.startsWith('Should this be $det'));
  if (added) await studio.deleteComment(added.id);
  return out;
}

/**
 * A reply in the book's own notation is drawn with the book's definitions:
 * formulas in sentences, an equation on lines of its own, and a Typst block
 * of prose set as wide as the pane. For a book whose chapter imports
 * `#vect`/`#mmat` (the scratch book has notation.typ, imported by
 * ch2-eigenvalues.typ); the reply is put in the chat, no model needed.
 */
async function bookMathChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.snippetBook, 15000, 'the book’s imports').catch(() => {});
  out.prelude = studio.state.snippetBook;
  const reply = [
    'That’s $#mmat("R")_90^2 = mat(-1, 0; 0, -1)$, and $#vect("v")_1$ stays where it was.',
    '',
    '$',
    '  #mmat("R")_90^3 & = #mmat("P") #mmat("D")^3 #mmat("P")^(-1) \\',
    '                  & = mat(0, 1; -1, 0)',
    '$',
    '',
    'Take the top-left entry:',
    '',
    '$ underbrace((1)(-i)(1/2), #vect("v")_1", " lambda_1) + underbrace((1)(i)(1/2), #vect("v")_2", " lambda_2) $',
    '',
    '```typst',
    'Three quarter turns are where we have to be more careful, since $#mmat("D")^3$ isn’t a multiple of $#mmat("I")$ and all three matrices in the shortcut are full of $i$’s, as @ch-eigen says.',
    '',
    '#trythis[Multiply out $#mmat("P") #mmat("D")^3 #mmat("P")^(-1)$ by hand.]',
    '```',
  ].join('\n');
  const was = studio.state.agent;
  studio.store.set((s) => ({ agent: { ...s.agent, sessionId: 'selftest-bookmath', running: false, items: [{ kind: 'user', id: 'u1', text: 'Show me', attachments: [] }, { kind: 'assistant', id: 'a1', text: reply, done: true }] } }));
  const msg = () => document.querySelector('.transcript .msg.assistant');
  await waitFor(() => msg()?.querySelectorAll('p img.typst-inline').length === 2 && msg()?.querySelectorAll('.md-equation img').length === 2 && msg()?.querySelector('.md-typst .typst-block img'), 30000, 'drawn').catch(() => {});
  await sleep(300);
  const m = msg();
  // Drawn at its own proportions (shrunk whole if the pane is narrow, never squeezed), inside its box.
  const fits = (img: HTMLImageElement) => {
    const r = img.getBoundingClientRect();
    const box = img.parentElement!.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), inBox: r.width <= box.width + 0.5, proportions: Math.abs(r.width / r.height - img.naturalWidth / img.naturalHeight) < 0.05 };
  };
  out.inline = [...(m?.querySelectorAll<HTMLImageElement>('p img.typst-inline') ?? [])].map(fits);
  out.unrendered = [...(m?.querySelectorAll('code.md-math') ?? [])].map((e) => e.textContent);
  out.equation = [...(m?.querySelectorAll<HTMLImageElement>('.md-equation img') ?? [])].map(fits);
  out.equationAsWritten = m?.querySelectorAll('.md-equation pre').length;
  const block = m?.querySelector<HTMLImageElement>('.md-typst .typst-block img');
  out.block = block && { ...fits(block), caption: m?.querySelector('.md-typst .typst-caption')?.textContent, lines: Math.round(block.getBoundingClientRect().height / parseFloat(getComputedStyle(block).fontSize)) };
  out.snapshot = await snap('book-math');
  studio.store.set({ agent: was });
  return out;
}

/** The author's edit to a sentence the assistant wrote goes with the next message (real model; the chapter is put back). */
async function authorEditsChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model && studio.state.history.status === 'ready', 60000, 'agent');
  const policy = studio.state.settings.permissions;
  studio.updateSettings({ permissions: { ...policy, edit: 'allow' } });
  studio.newSession();
  const original = (await ipc.fsRead(file)).text;
  out.first = (await askAgent(`In ${file}, add this sentence as a paragraph of its own right after the chapter heading, exactly as written: "A vector is an arrow with a length and a direction."`)).slice(0, 120);
  await sleep(2500);
  const written = (await ipc.fsRead(file)).text;
  out.agentWrote = written.includes('A vector is an arrow with a length and a direction.');
  // The author rewrites it in the editor.
  await studio.openFile(file);
  await waitFor(() => studio.editor?.getModel(), 10000, 'editor');
  const model = studio.editor!.getModel()!;
  const line = model.getLinesContent().findIndex((l) => l.includes('an arrow with a length')) + 1;
  if (line > 0) {
    const col = model.getLineContent(line).indexOf('an arrow') + 1;
    studio.editor!.executeEdits('selftest', [{ range: new monaco.Range(line, col, line, col + 'an arrow'.length), text: 'a quantity' }]);
    await studio.save();
  }
  const reply = await askAgent(`Without reading any files: what exactly does the sentence you added to ${file} say now? Quote it.`);
  const user = studio.state.agent.items.filter((i) => i.kind === 'user').pop() as { attachments?: string[] } | undefined;
  out.chips = user?.attachments;
  out.reply = reply.slice(0, 300);
  out.knowsTheEdit = /a quantity with a length/i.test(reply);
  out.snapshot = await snap('author-edits');
  await ipc.fsWrite(file, original, await ipc.fsHash(file));
  studio.updateSettings({ permissions: policy });
  return out;
}

/** One sentence per line in what the assistant writes (real model; the chapter is put back). */
async function sentencesChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  const policy = studio.state.settings.permissions;
  studio.updateSettings({ permissions: { ...policy, edit: 'allow' } });
  studio.newSession();
  if (studio.state.launch?.selftestOnly?.includes('sentences-probe')) {
    out.quoted = (await askAgent('Without changing any file: quote, word for word, what your instructions say about line breaks or sentences per line in .typ files. If nothing, say "nothing".')).slice(0, 600);
    studio.newSession();
  }
  const before = (await ipc.fsRead(file)).text;
  out.reply = (await askAgent(`At the end of ${file}, add a paragraph of three or four sentences on why the dot product of perpendicular vectors is zero.`)).slice(0, 200);
  await sleep(1500);
  const after = (await ipc.fsRead(file)).text;
  // The new lines: what follows the old text's last line.
  const added = after.startsWith(before.trimEnd()) ? after.slice(before.trimEnd().length) : after;
  const lines = added.split('\n').filter((l) => l.trim() && !l.trim().startsWith('$') && !l.trim().startsWith('#') && !l.trim().startsWith('='));
  out.lines = lines;
  // Sentences per line: ". X" inside a line means two sentences on it.
  out.linesWithTwoSentences = lines.filter((l) => /[.!?] +[A-Z]/.test(l.replace(/\$[^$]*\$/g, 'M'))).length;
  await ipc.fsWrite(file, before, await ipc.fsHash(file));
  studio.updateSettings({ permissions: policy });
  return out;
}

/**
 * The menu bar: every item the app adds has a handler on the page (and every
 * handler an item), and a few commands do what they say. Items are run through
 * the same dispatch a click uses (a native menu can't be clicked from here).
 */
async function menuBarChecks() {
  const out: Record<string, unknown> = {};
  const outline = await ipc.menuOutline();
  out.menus = outline.map(([title, items]) => `${title}: ${items.map((i) => i.split('=').pop()).join(' | ')}`);
  const ids = outline.flatMap(([, items]) => items.filter((i) => i.includes('=')).map((i) => i.split('=')[0]));
  const handled = Object.keys(studio.menuCommands);
  // New Window, Close Window and the recent books are handled by the app itself, not the page; Select All has its own event.
  out.withoutHandler = ids.filter((id) => !['close-window', 'new-window', 'select-all'].includes(id) && !id.startsWith('open-recent:') && !handled.includes(id));
  out.withoutItem = handled.filter((id) => !ids.includes(id));
  out.itemsPerMenu = Object.fromEntries(outline.map(([title, items]) => [title, items.filter((i) => i !== '---').length]));

  await studio.menuCommand('go-to-file');
  await sleep(200);
  out.goToFile = !!document.querySelector('.quick-open');
  studio.closeQuickOpen();
  await studio.menuCommand('book-settings');
  await sleep(300);
  out.bookSettings = document.querySelector('.settings-nav button.active')?.textContent;
  studio.closeSettings();
  await sleep(200);
  await studio.menuCommand('find');
  await sleep(300);
  out.find = !!document.querySelector('.monaco-editor .find-widget.visible');
  studio.editor?.trigger('selftest', 'closeFindWidget', null);
  const previewShown = () => (document.querySelector('.preview-pane')?.getBoundingClientRect().width ?? 0) > 50;
  const before = previewShown();
  await studio.menuCommand('toggle-preview');
  await sleep(400);
  const toggled = previewShown();
  await studio.menuCommand('toggle-preview');
  await sleep(400);
  out.togglePreview = { before, toggled, after: previewShown() };
  const sidebar = studio.state.sidebar;
  await studio.menuCommand('show-review');
  await sleep(200);
  out.showReview = studio.state.sidebar;
  studio.showSidebar(sidebar);
  const naming = studio.menuCommand('name-version');
  await sleep(300);
  out.nameVersionAsks = studio.state.prompt?.title;
  studio.answerPrompt(null);
  await naming;
  return out;
}

/** History explains itself: where versions are kept (the app's repo, outside the book) and how to go back. */
async function historyAboutChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.history.status === 'ready', 30000, 'history').catch(() => {});
  const repo = studio.state.history.repo;
  const root = studio.state.workspace?.root ?? '';
  out.repo = repo && { outsideBook: !repo.gitDir.startsWith(`${root}/`) && repo.gitDir !== root, endsWithGit: repo.gitDir.endsWith('.git') };
  // History is below the files or a sidebar view of its own (the author's choice): show it either way.
  const sidebar = studio.state.sidebar;
  if (!document.querySelector('.history-help')) {
    studio.showSidebar('history');
    await sleep(400);
  }
  const link = [...document.querySelectorAll<HTMLButtonElement>('.history-help .link')].find((b) => b.textContent?.includes('How does this work'));
  out.link = !!link;
  link?.click();
  await sleep(250);
  const about = document.querySelector('.history-about');
  out.about = {
    shown: !!about,
    where: /Git repository/.test(about?.textContent ?? ''),
    goingBack: /Older/.test(about?.textContent ?? '') && /Compare with/.test(about?.textContent ?? ''),
    buttons: [...(about?.querySelectorAll('button') ?? [])].map((b) => b.textContent),
  };
  out.snapshot = await snap('history-about');
  [...document.querySelectorAll<HTMLButtonElement>('.history-help .link')].find((b) => b.textContent === 'Less')?.click();
  await sleep(150);
  out.closed = !document.querySelector('.history-about');
  studio.showSidebar(sidebar);
  return out;
}

/**
 * Export EPUB, on the book this instance has open (run it on each sample):
 * Best for this book, reflowing text and fixed layout, each written next to
 * the results (epub-auto.epub…) for epubcheck; then through the dialog, as
 * the author would, photographed choosing and done.
 */
async function epubChecks(outDir: string) {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.names.chapters.length > 0 || studio.state.workspace?.entry, 30000, 'the book');
  await sleep(1500);
  for (const choice of ['auto', 'reflow', 'fixed'] as const) {
    const t0 = Date.now();
    try {
      const r = await studio.exportEpub(choice, `${outDir}/epub-${choice}.epub`);
      out[choice] = { ...r, seconds: Math.round((Date.now() - t0) / 100) / 10 };
    } catch (e) {
      out[choice] = { error: errorMessage(e) };
    }
  }
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  try {
    studio.openEpubDialog();
    await sleep(400);
    out.choices = [...document.querySelectorAll('.epub-choice')].map((c) => `${c.querySelector('.template-name')?.textContent}${c.getAttribute('aria-checked') === 'true' ? ' ✓' : ''}`);
    out.snapshotChoose = await snap('epub-choose');
    document.querySelector<HTMLButtonElement>('.epub-dialog .modal-footer .primary')?.click();
    await waitFor(() => document.querySelector('.epub-done, .epub-dialog .bad'), 300000, 'the export').catch(() => {});
    await sleep(300);
    out.done = document.querySelector('.epub-done, .epub-dialog .bad')?.textContent;
    out.snapshotDone = await snap('epub-done');
  } finally {
    studio.closeEpubDialog();
    still.remove();
  }
  return out;
}

/**
 * Preview → source puts the clicked text level with the click in the preview,
 * even when it was in view already; without a click, 10% down the editor.
 * Through the jump handler (to lines off screen and on screen), then with a
 * real click in the preview, part way through the book. Best on the stress
 * book (long chapters).
 */
async function previewJumpChecks() {
  const out: Record<string, unknown> = {};
  const ws = studio.state.workspace!;
  const editor = () => studio.editor!;
  const where = () => {
    const e = editor();
    const sel = e.getSelection()!;
    const at = (e.getTopForLineNumber(sel.startLineNumber) - e.getScrollTop()) / e.getLayoutInfo().height;
    return { file: studio.state.active, line: sel.startLineNumber, at: Math.round(at * 100) / 100 };
  };
  const jump = (path: string, line: number) => (studio as unknown as { revealSource(j: object): Promise<void> }).revealSource({ filepath: `${ws.root}/${path}`, start: [line - 1, 0], end: [line - 1, 8] });
  const chapter = ws.files.filter((f) => /^chapters\/.*\.typ$/.test(f)).sort()[Math.floor(ws.files.filter((f) => /^chapters\/.*\.typ$/.test(f)).length / 2)] ?? ws.entry!;
  await studio.openFile(chapter);
  const lines = editor().getModel()!.getLineCount();
  editor().setScrollTop(0);
  editor().render(true);
  await sleep(300);
  out.chapter = { chapter, lines, viewHeight: editor().getLayoutInfo().height };
  // Just below the view (the end of a file can't scroll that far up).
  const below = Math.min(lines, editor().getVisibleRanges()[0].endLineNumber + 8);
  await jump(chapter, below);
  await sleep(500);
  out.offScreen = where();
  // A line a third of the way down the view: in view, but it goes to 10% down all the same.
  const e = editor();
  const visible = e.getVisibleRanges()[0];
  const mid = Math.round(visible.startLineNumber + (visible.endLineNumber - visible.startLineNumber) / 3);
  const scrollBefore = e.getScrollTop();
  await jump(chapter, mid);
  await sleep(300);
  out.inView = { ...where(), scrolled: editor().getScrollTop() !== scrollBefore };

  // A real click: part way into the book, low on the preview's screen.
  await studio.openFile(ws.entry!);
  editor().setScrollTop(0);
  await sleep(300);
  await ipc.previewEval(`(() => { const c = document.getElementById('typst-container-main'); if (c) c.scrollTop = c.scrollHeight * 0.55; })()`);
  await sleep(1500);
  // The ring the click draws where it landed in the editor (ripple.ts), held half grown for the snapshot.
  const rings: { left: number; top: number; size: string }[] = [];
  const watch = new MutationObserver((ms) => {
    for (const m of ms) for (const n of m.addedNodes) if (n instanceof HTMLElement && n.classList.contains('jump-ripple')) rings.push({ left: parseFloat(n.style.left), top: parseFloat(n.style.top), size: n.style.getPropertyValue('--ripple') });
  });
  watch.observe(editor().getContainerDomNode(), { childList: true, subtree: true }); // the view's own node is replaced with the file
  const hold = document.head.appendChild(document.createElement('style'));
  hold.textContent = '.jump-ripple { animation-play-state: paused !important; animation-delay: -0.2s !important; }';
  await ipc.previewEval(`(() => {
    const texts = [...document.querySelectorAll('.typst-text')].filter((t) => { const r = t.getBoundingClientRect(); return r.top > innerHeight * 0.55 && r.bottom < innerHeight * 0.9 && r.width > 20; });
    const t = texts[Math.floor(texts.length / 2)];
    if (!t) return;
    const r = t.getBoundingClientRect();
    t.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
  })();`);
  await sleep(2000);
  editor().render(true);
  out.click = where();
  // Level with the click: the middle of the clicked text's line where the click was, in the window.
  const click = (studio as unknown as { previewClick: { y: number } | null }).previewClick;
  const body = document.querySelector('.preview-body')!.getBoundingClientRect();
  const sel = editor().getSelection()!.getStartPosition();
  const lineHeight = editor().getOption(monaco.editor.EditorOption.lineHeight);
  const lineMiddle = editor().getDomNode()!.getBoundingClientRect().top + editor().getTopForPosition(sel.lineNumber, sel.column) - editor().getScrollTop() + lineHeight / 2;
  out.level = click ? { clickedAt: Math.round(body.top + click.y / studio.zoomFactor), lineAt: Math.round(lineMiddle), within: Math.abs(body.top + click.y / studio.zoomFactor - lineMiddle) <= lineHeight } : 'no click reported';
  watch.disconnect();
  const start = editor().getScrolledVisiblePosition(editor().getSelection()!.getStartPosition())!;
  out.ripple = { rings: rings.length, onSelection: rings.length === 1 && Math.abs(rings[0].left - start.left) < 2 && Math.abs(rings[0].top - (start.top + start.height / 2)) < 2, size: rings[0]?.size };
  out.snapshot = await snap('preview-jump');
  hold.remove();
  return out;
}

/**
 * History is a timeline: each version a node on a rail, coloured by who made
 * it. A click on a version shows what it changed in a tab (there's no "What
 * changed" button) and folds out its files and what you can do with it; a
 * click on it again, or ⏎, folds them up. Saves a file once (scratch book only).
 */
async function historyRowsChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.history.status === 'ready', 30000, 'history');
  // A version with a file in it: one save of the open chapter.
  const path = studio.state.active!;
  const cur = await ipc.fsRead(path);
  await ipc.fsWrite(path, `${cur.text}\n// history rows\n`, cur.hash);
  await studio.history.checkpoint();
  await waitFor(() => studio.state.history.versions.some((v) => v.kind === 'save'), 15000, 'the saved version');
  await sleep(1500);
  const sidebar = studio.state.sidebar;
  if (!document.querySelector('.history-list')) {
    studio.showSidebar('history');
    await sleep(400);
  }
  const version = studio.state.history.versions.find((v) => v.kind === 'save')!;
  const label = version.label;
  const row = () => [...document.querySelectorAll<HTMLElement>('.history-item .history-row')].find((r) => r.textContent?.includes(label));
  const item = () => row()?.closest('.history-item');
  const state = () => ({
    expanded: row()?.getAttribute('aria-expanded'),
    node: !!item()?.querySelector('.history-node'),
    rail: getComputedStyle(item() ?? document.body, '::before').width,
    selected: !!item()?.classList.contains('selected'),
    tab: studio.state.history.changes?.version.label ?? null,
    files: [...document.querySelectorAll('.history-detail .history-file')].map((f) => ({ icon: !!f.querySelector('.file-icon'), title: f.getAttribute('title') })),
    actions: [...document.querySelectorAll('.history-version-actions button')].map((b) => b.textContent),
  });
  out.timeline = {
    now: !!document.querySelector('.history-now .history-node'),
    nameButton: document.querySelector('.history-now .change-action')?.textContent,
    kinds: [...document.querySelectorAll('.history-item')].map((e) => [...e.classList].find((c) => c.startsWith('kind-'))),
    noWhatChangedButton: ![...document.querySelectorAll('.history button')].some((b) => /^what changed$/i.test(b.textContent?.trim() ?? '')),
  };
  out.closed = state();
  // A window behind others doesn't run transitions: the chevron would be photographed mid-turn.
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  row()?.click();
  await waitFor(() => document.querySelector('.history-detail .history-file'), 5000, 'files').catch(() => {});
  await waitFor(() => studio.state.history.changes?.version.id === version.id, 5000, 'its changes in a tab').catch(() => {});
  await sleep(100);
  out.open = state();
  out.snapshot = await snap('history-rows');
  still.remove();
  row()?.focus();
  row()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await sleep(200);
  out.enterFolds = state().expanded;
  row()?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  await sleep(200);
  out.spaceUnfolds = state().expanded;
  row()?.click();
  await sleep(100);
  studio.showSidebar(sidebar);
  return out;
}

/**
 * Every surface follows the zoom: at 67%, 100% and 150%, each part's height on
 * screen is the zoom times its height at 100% (parts are one line, so the
 * narrower page at 150% doesn't rewrap them), and nothing sets CSS zoom. Opens
 * and closes the popovers and dialogs; the zoom is put back after.
 */
async function chromeChecks() {
  const saved = studio.state.zoom;
  // Points on screen.
  const onScreen = (sel: string) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    return r?.height ? Math.round(r.height * studio.state.zoom * 10) / 10 : null;
  };
  const cssZoomed = () =>
    [...document.querySelectorAll('*')].filter((e) => !['1', 'normal', ''].includes(getComputedStyle(e).zoom)).map((e) => `${e.tagName.toLowerCase()}.${e.getAttribute('class') ?? ''}`);
  const dismiss = async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  };
  const surfaces: { name: string; open?: () => void; close?: () => void; parts: Record<string, string> }[] = [
    {
      name: 'window',
      parts: {
        // Not the title bar itself: it's as tall as macOS's, whose buttons don't zoom (titlebarPt).
        // What's in it never gets smaller than at 100%, as in VS Code (below).
        titlebarIcon: '.titlebar .chrome-icon',
        commandCenter: '.command-center',
        activityIcon: '.activity-bar .chrome-icon',
        paneHeader: '.pane-header',
        tabs: '.tabs',
        fileRow: '.tree-row',
        editorLine: '.editor-host .view-line',
        statusbar: '.statusbar',
        chatControls: '.composer-controls',
        send: '.composer-controls .send-button',
      },
    },
    { name: 'modelList', open: () => document.querySelector<HTMLButtonElement>('.composer-controls .model-trigger')?.click(), close: dismiss, parts: { search: '.model-search', option: '.model-option' } },
    { name: 'settings', open: () => studio.openSettings('general'), close: () => studio.closeSettings(), parts: { header: '.settings .modal-header', close: '.settings .modal-close', nav: '.settings-nav button', label: '.settings-content .settings-label' } },
    { name: 'quickOpen', open: () => studio.openQuickOpen(), close: () => studio.closeQuickOpen(), parts: { input: '.quick-open input', row: '.quick-open-row' } },
    { name: 'newBook', open: () => studio.openNewBook(), close: () => studio.closeNewBook(), parts: { header: '.new-book .modal-header', name: '.template-name' } },
    { name: 'guide', open: () => studio.openGuide(), close: () => studio.closeGuide(), parts: { title: '.guide-title' } },
  ];
  const at: Record<number, Record<string, Record<string, unknown>>> = {};
  const zoomed = new Set<string>();
  for (const zoom of [0.67, 1, 1.5]) {
    await studio.setZoom(zoom, { persist: false, write: false });
    await sleep(500);
    at[zoom] = {};
    for (const s of surfaces) {
      s.open?.();
      await sleep(450);
      const m: Record<string, unknown> = Object.fromEntries(Object.entries(s.parts).map(([k, sel]) => [k, onScreen(sel)]));
      if (s.name === 'modelList') {
        // It opens above its button, inside the window.
        const list = document.querySelector('.model-list')?.getBoundingClientRect();
        const button = document.querySelector('.composer-controls .model-trigger')?.getBoundingClientRect();
        m.placement = list && button && { inWindow: list.top >= 0 && list.bottom <= innerHeight, aboveButton: list.bottom <= button.top + 1 };
      }
      if (s.name === 'window') m.titlebarPt = onScreen('.titlebar');
      cssZoomed().forEach((e) => zoomed.add(e));
      m.snapshot = await snap(`zoom-${s.name}-at${Math.round(zoom * 100)}`);
      at[zoom][s.name] = m;
      s.close?.();
      await sleep(300);
    }
  }
  await studio.setZoom(saved, { persist: false, write: false });
  // Each part against its size at 100%; a part that doesn't scale with the zoom is listed.
  // Zoomed out, WebKit keeps text of 9 px and up at 9 pt or more on screen, so a part
  // with small text (12.5 px at 67% is 8.4 pt) comes out up to ~10% taller than zoom × 100%.
  const notFollowing: string[] = [];
  const missing: string[] = [];
  for (const s of surfaces) {
    for (const part of Object.keys(s.parts)) {
      const base = at[1][s.name][part] as number | null;
      if (!base) {
        missing.push(`${s.name}.${part}`);
        continue;
      }
      for (const zoom of [0.67, 1.5]) {
        const v = at[zoom][s.name][part] as number | null;
        const ratio = v ? v / base : 0;
        // The title bar's icons and search box stay at their 100% size below it.
        const expected = s.name === 'window' && ['titlebarIcon', 'commandCenter'].includes(part) ? Math.max(1, zoom) : zoom;
        if (Math.abs(ratio / expected - 1) > 0.12) notFollowing.push(`${s.name}.${part} at ${Math.round(zoom * 100)}%: ${v} pt vs ${base} pt at 100%`);
      }
    }
  }
  return { ok: notFollowing.length === 0 && zoomed.size === 0, notFollowing, cssZoomed: [...zoomed], missing, at67: at[0.67], at100: at[1], at150: at[1.5] };
}

/**
 * What changed and the side-by-side diff at 67% and 100%: the dialog, its
 * header and its text all follow the zoom, like every other surface.
 * Read-only: opens the book's first commit (if it has Git) and its first version.
 */
async function changesZoomChecks() {
  const out: Record<string, unknown> = {};
  const saved = studio.state.zoom;
  await waitFor(() => studio.state.git.status === 'ready', 10000, 'git').catch(() => {});
  await waitFor(() => studio.state.history.status === 'ready' && studio.state.history.versions.length > 0, 30000, 'history').catch(() => {});
  // Points on screen.
  const onScreen = (sel: string) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    return r ? { w: Math.round(r.width * studio.state.zoom), h: Math.round(r.height * studio.state.zoom * 10) / 10 } : null;
  };
  // What changed is a tab now (lines in the diff editor, or words).
  const measure = () => ({
    tab: onScreen('.changes-tab'),
    header: onScreen('.changes-header'),
    textLine: onScreen('.change-text .change-body') ?? onScreen('.diff-editor .view-line'),
    font: getComputedStyle(document.querySelector('.change-text, .diff-editor .view-line') ?? document.body).fontFamily,
  });
  for (const zoom of [0.67, 1]) {
    await studio.setZoom(zoom, { persist: false, write: false });
    await sleep(500);
    const key = `at${Math.round(zoom * 100)}`;
    const at: Record<string, unknown> = (out[key] = {});
    const first = studio.state.git.log.at(-1);
    if (first) {
      await studio.git.showCommit(first);
      await waitFor(() => !!studio.state.git.view?.files, 10000, 'commit diff');
      await sleep(400);
      at.git = { ...measure(), snapshot: await snap(`changeszoom-git-${key}`) };
      studio.git.closeView();
      await sleep(200);
    }
    const versions = studio.state.history.versions;
    const oldest = versions.at(-1);
    if (oldest) {
      await studio.history.showChanges(oldest);
      await waitFor(() => studio.state.history.changes?.files, 15000, 'changes');
      await sleep(400);
      at.history = { ...measure(), snapshot: await snap(`changeszoom-history-${key}`) };
      const file = studio.state.history.changes?.files?.find((f) => f.diff);
      if (file) {
        await studio.history.showDiff(oldest, file.path);
        await waitFor(() => document.querySelector('.changes-tab .view-line'), 10000, 'side by side').catch(() => {});
        await sleep(500);
        at.sideBySide = {
          tab: onScreen('.changes-tab'),
          header: onScreen('.changes-header'),
          line: onScreen('.changes-tab .modified .view-line'),
          cssZoomed: getComputedStyle(document.querySelector('.changes-tab') ?? document.body).zoom,
          snapshot: await snap(`changeszoom-diff-${key}`),
        };
        studio.history.closeDiff();
        await sleep(200);
      }
      studio.history.closeChanges();
      await sleep(200);
    }
  }
  await studio.setZoom(saved, { persist: false, write: false });
  return out;
}

/**
 * Select All: ⌘A in the editor is Monaco's; Edit → Select All (`selectAll`, where
 * the menu sends it while the page has the keyboard) selects the editor's text,
 * a text field's own, or the text last clicked in, and never the whole page. A
 * click on a file's tab leaves the keyboard in the editor; a whole chapter
 * selected leaves the window's layout as it was. Read-only.
 */
async function selectAllChecks() {
  const out: Record<string, any> = {};
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const isAll = () => !!editor.getSelection()?.equalsRange(model.getFullModelRange());
  const reset = async () => {
    editor.setSelection(new monaco.Selection(1, 1, 1, 1));
    getSelection()?.removeAllRanges();
    await sleep(100);
  };
  const press = (el: Element | null) => el?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  const blur = () => (document.activeElement as HTMLElement | null)?.blur();
  // Text selected outside the editor (its hidden field mirrors the editor's selection).
  const pageText = () => {
    const s = getSelection();
    return s?.anchorNode && editor.getDomNode()?.contains(s.anchorNode) ? 0 : String(s).length;
  };

  out.editMenu = (await ipc.menuOutline()).find(([title]) => title === 'Edit')?.[1];

  await reset();
  editor.focus();
  const key = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, metaKey: true, bubbles: true, cancelable: true } as KeyboardEventInit);
  document.activeElement!.dispatchEvent(key);
  await sleep(100);
  out.key = { taken: key.defaultPrevented, all: isAll() };

  await reset();
  editor.focus();
  selectAll();
  await sleep(100);
  out.editor = { all: isAll() };
  // The whole chapter in the message box's selection card (one line, cut short) keeps the window's layout.
  await waitFor(() => document.querySelector('.context-card.live'), 3000, 'the selection card').catch(() => {});
  await sleep(300);
  const right = (sel: string) => Math.round(document.querySelector(sel)?.getBoundingClientRect().right ?? -1);
  out.layout = { window: innerWidth, app: right('.app'), composer: right('.composer'), card: !!document.querySelector('.context-card.live') };

  const tab = [...document.querySelectorAll('.tab')].find((t) => t.getAttribute('title') === studio.state.active);
  const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
  tab?.dispatchEvent(down);
  out.tabPress = { keepsFocus: down.defaultPrevented, textFocus: editor.hasTextFocus() };

  // Nothing focused, last pressed on chrome: the editor in front.
  await reset();
  press(document.querySelector('.tabs'));
  blur();
  selectAll();
  await sleep(100);
  out.unfocused = { all: isAll(), textFocus: editor.hasTextFocus(), page: pageText() };

  // Last pressed in text (Typst basics): that text.
  studio.openGuide();
  const guide = await waitFor(() => document.querySelector('.guide-body'), 5000, 'Typst basics');
  await reset();
  press(guide.querySelector('p') ?? guide.firstElementChild);
  blur();
  selectAll();
  const s = getSelection()!;
  out.lastPressed = { inText: guide.contains(s.anchorNode) && guide.contains(s.focusNode), length: String(s).length, editorAll: isAll() };
  // No editor in front, last pressed on chrome: nothing.
  await reset();
  press(document.querySelector('.tabs'));
  blur();
  selectAll();
  out.noEditor = { page: pageText() };
  studio.closeGuide();
  await sleep(200);

  // A text field: its own text.
  await reset();
  const box = document.querySelector<HTMLTextAreaElement>('.composer textarea');
  if (box) {
    box.focus();
    box.setRangeText('hello there', 0, box.value.length, 'end');
    selectAll();
    await sleep(100);
    out.field = { selected: box.selectionEnd - box.selectionStart, length: box.value.length, editorAll: isAll() };
    box.setRangeText('', 0, box.value.length, 'end');
    box.blur();
  }
  await reset();
  out.ok =
    !!out.editMenu?.includes('select-all=Select All') && out.key.taken && out.key.all && out.editor.all && out.tabPress.keepsFocus &&
    out.layout.card && out.layout.app <= out.layout.window && out.layout.composer <= out.layout.window &&
    out.unfocused.all && out.unfocused.page === 0 && out.lastPressed.inText && out.lastPressed.length > 100 && !out.lastPressed.editorAll &&
    out.noEditor.page === 0 && (!box || (out.field.selected === out.field.length && !out.field.editorAll));
  return out;
}

/** A character typed over a selected word wraps it (_word_, *word*, $word$, (word)); with nothing selected it's typed as before. */
async function wrapChecks() {
  const out: Record<string, any> = {};
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const line = model.getLinesContent().findIndex((l) => /^[A-Za-z]+ /.test(l)) + 1;
  const word = /^[A-Za-z]+/.exec(model.getLineContent(line))![0];
  editor.focus();
  for (const ch of ['_', '*', '$', '(', '[', '{', '"', '`']) {
    editor.setSelection(new monaco.Range(line, 1, line, word.length + 1));
    editor.trigger('keyboard', 'type', { text: ch });
    const sel = editor.getSelection()!;
    out[ch] = { text: model.getLineContent(line).slice(0, word.length + 2), stillSelected: model.getValueInRange(sel) === word };
    editor.trigger('selftest', 'undo', null);
  }
  editor.setPosition({ lineNumber: line, column: 1 });
  editor.trigger('keyboard', 'type', { text: '_' });
  out.noSelection = model.getLineContent(line).slice(0, word.length + 1);
  editor.trigger('selftest', 'undo', null);
  out.word = word;
  out.restored = model.getValue() === original;
  return out;
}

/**
 * Edit → Undo and Redo (⌘Z, ⇧⌘Z) while the page has the keyboard (the menu sends
 * them to the page: menu.rs `edit_action`): in the editor, its own history a step
 * at a time; in a text field, the field's. The chapter's text is put back, unsaved.
 */
async function undoChecks() {
  const out: Record<string, any> = {};
  out.editMenu = (await ipc.menuOutline()).find(([title]) => title === 'Edit')?.[1];
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const original = model.getValue();
  const line = model.getLinesContent().findIndex((l) => /^[A-Za-z]/.test(l)) + 1;
  const before = model.getLineContent(line);
  const tail = () => model.getLineContent(line).slice(before.length);
  editor.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
  editor.focus();
  for (const ch of ' hello world') editor.trigger('keyboard', 'type', { text: ch });
  out.typed = tail();
  // A step at a time, as Monaco groups typing (a word each), and back again.
  const steps: string[] = [];
  for (const which of ['undo', 'undo', 'redo', 'redo'] as const) {
    undoRedo(which);
    await sleep(50);
    steps.push(tail());
  }
  out.steps = steps;
  undoRedo('undo');
  undoRedo('undo');
  // ⌘Z and ⇧⌘Z as key presses (when the menu doesn't take them): the editor's own keys, applied once.
  const press = (target: Element, shiftKey: boolean) => {
    const e = new KeyboardEvent('keydown', { key: shiftKey ? 'Z' : 'z', code: 'KeyZ', keyCode: 90, metaKey: true, shiftKey, bubbles: true, cancelable: true } as KeyboardEventInit);
    target.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const area = document.activeElement!;
  const redoKey = press(area, true);
  const afterRedoKey = tail();
  const undoKey = press(area, false);
  out.keys = { redoTaken: redoKey, afterRedo: afterRedoKey, undoTaken: undoKey, afterUndo: tail() };
  out.restored = model.getValue() === original;

  // A text field (the message box): WebKit's own undo, and redo.
  const box = document.querySelector<HTMLTextAreaElement>('.composer textarea');
  if (box) {
    box.focus();
    document.execCommand('insertText', false, 'hello there');
    await sleep(50);
    const typed = box.value;
    undoRedo('undo');
    await sleep(50);
    const undone = box.value;
    undoRedo('redo');
    await sleep(50);
    const redone = box.value;
    press(box, false);
    await sleep(50);
    const undoneByKey = box.value;
    press(box, true);
    await sleep(50);
    out.field = { typed, undone, redone, undoneByKey, redoneByKey: box.value, editorUntouched: model.getValue() === original };
    document.execCommand('selectAll');
    document.execCommand('delete');
    box.blur();
  }
  out.ok =
    !!out.editMenu?.includes('undo=Undo') && !!out.editMenu?.includes('redo=Redo') &&
    out.typed === ' hello world' && out.steps.join('|') === ' hello|| hello| hello world' && out.restored &&
    out.keys.redoTaken && out.keys.afterRedo === ' hello' && out.keys.undoTaken && out.keys.afterUndo === '' &&
    (!box ||
      (out.field.typed === 'hello there' && out.field.undone === '' && out.field.redone === 'hello there' &&
        out.field.undoneByKey === '' && out.field.redoneByKey === 'hello there' && out.field.editorUntouched));
  return out;
}

/** Tab shortcuts (VS Code's), pressed as real key events outside the editor. The open tabs are put back after. */
async function tabChecks() {
  const out: Record<string, unknown> = {};
  const saved = { tabs: [...studio.state.tabs], active: studio.state.active };
  const files = (studio.state.workspace?.files ?? []).filter((f) => /\.(typ|md|bib)$/.test(f)).slice(0, 4);
  for (const f of files) await studio.openFile(f);
  // The pointer is a hand over a tab and its ×.
  const tab = document.querySelector('.tab:not(.active)');
  out.pointer = { tab: tab && getComputedStyle(tab).cursor, close: tab && getComputedStyle(tab.querySelector('.tab-close')!).cursor };
  // Each tab has its file type's icon, before the name.
  out.icons = Object.fromEntries([...document.querySelectorAll<HTMLElement>('.tab')].map((t) => [t.title, t.firstElementChild?.className]));
  out.iconsShot = await snap('tabs-icons');
  const press = async (code: string, mods: { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } = {}, key = code.replace(/^(Key|Digit)/, '').toLowerCase()) => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key, code, metaKey: !!mods.meta, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift, bubbles: true, cancelable: true }),
    );
    await sleep(350); // past the de-duplication window
  };
  const where = () => `${studio.state.tabs.indexOf(studio.state.active ?? '')}/${studio.state.tabs.length}`;
  (document.activeElement as HTMLElement | null)?.blur();
  await press('Digit2', { ctrl: true });
  out.ctrl2 = where();
  await press('ArrowRight', { meta: true, alt: true }, 'ArrowRight');
  out.next = where();
  await press('BracketLeft', { meta: true, shift: true }, '{');
  out.prev = where();
  await press('Digit0', { ctrl: true });
  out.last = where();
  await press('Tab', { ctrl: true }, 'Tab');
  out.wrapped = where();
  const closing = studio.state.active;
  await press('KeyW', { meta: true });
  out.closed = { gone: !studio.state.tabs.includes(closing ?? ''), now: where() };
  await press('KeyT', { meta: true, shift: true });
  out.reopened = { back: studio.state.tabs.includes(closing ?? ''), active: studio.state.active === closing };
  // ⌘K U closes the saved tabs: one tab gets an unsaved edit first.
  const model = studio.editor!.getModel()!;
  const dirtyTab = studio.state.active!;
  studio.editor!.executeEdits('selftest', [{ range: new monaco.Range(1, 1, 1, 1), text: '// unsaved\n' }]);
  await sleep(200);
  (document.activeElement as HTMLElement | null)?.blur();
  await press('KeyK', { meta: true });
  await press('KeyU');
  out.closeSaved = { tabs: [...studio.state.tabs], kept: dirtyTab };
  while (model.canUndo()) await model.undo();
  await sleep(300);
  (document.activeElement as HTMLElement | null)?.blur();
  await press('KeyK', { meta: true });
  await press('KeyW');
  out.closeAll = studio.state.tabs.length;
  // ⌘K ⌘W with the editor focused (as you'd press it while writing): all tabs close.
  for (const f of files) await studio.openFile(f);
  studio.editor?.focus();
  await sleep(150);
  const inEditor = document.activeElement as HTMLElement;
  const pressIn = async (code: string, mods: { meta?: boolean } = {}) => {
    inEditor.dispatchEvent(new KeyboardEvent('keydown', { key: code.replace(/^Key/, '').toLowerCase(), code, metaKey: !!mods.meta, bubbles: true, cancelable: true }));
    await sleep(350);
  };
  out.focusInEditor = !!inEditor.closest('.monaco-editor');
  await pressIn('KeyK', { meta: true });
  await pressIn('KeyW', { meta: true });
  out.closeAllFromEditor = studio.state.tabs.length;
  // A press arriving twice (key event, then menu) runs once.
  for (const f of files) await studio.openFile(f);
  studio.showTabAt(0);
  studio.tabCommand('next');
  studio.tabCommand('next');
  out.dedup = where();
  await studio.closeAllTabs();
  for (const t of saved.tabs) await studio.openFile(t);
  if (saved.active) studio.activate(saved.active);
  return out;
}

/**
 * The path bar under the tabs (VS Code's breadcrumbs): folders, the file, the
 * headings the cursor is under; each opens a menu of what's beside it. Menus
 * are recorded, not shown. Types a heading it undoes; never saves.
 */
async function breadcrumbChecks() {
  const out: Record<string, unknown> = {};
  const saved = { tabs: [...studio.state.tabs], active: studio.state.active };
  // A chapter in a folder, with sections.
  let file = '';
  for (const f of (studio.state.workspace?.files ?? []).filter((f) => /^[^.].*\/.*\.typ$/.test(f))) {
    if (/^==\s/m.test((await ipc.fsRead(f)).text)) {
      file = f;
      break;
    }
  }
  if (!file) return { skipped: 'no chapter with sections' };
  await studio.openFile(file);
  const editor = studio.editor!;
  const model = editor.getModel()!;
  const lines = model.getLinesContent();
  const crumbs = () => [...document.querySelectorAll('.breadcrumbs .crumb')].map((c) => c.textContent);
  const at = async (line: number) => {
    editor.setPosition({ lineNumber: line, column: 1 });
    await sleep(150);
    return crumbs();
  };
  const second = lines.findIndex((l) => /^==\s/.test(l)) + 1;
  out.file = file;
  out.top = await at(1);
  out.underSection = await at(Math.min(second + 1, lines.length));
  out.shot = await snap('breadcrumbs');
  out.height = document.querySelector('.breadcrumbs')?.getBoundingClientRect().height;
  // Each segment's menu.
  let last: Exclude<MenuEntry, null | false | undefined>[] = [];
  menuRecorder.record = (entries) => (last = entries);
  const show = (es: typeof last): unknown[] =>
    es.map((e) => (typeof e === 'string' ? `[${e}]` : 'items' in e ? { [e.label]: show(e.items as typeof last) } : `${e.label}${e.checked ? ' ✓' : ''}`));
  const click = async (i: number) => {
    last = [];
    document.querySelectorAll<HTMLButtonElement>('.breadcrumbs .crumb')[i]?.click();
    await sleep(100);
    return show(last);
  };
  out.folderMenu = await click(0);
  out.fileMenu = await click(1);
  out.headingMenu = await click(document.querySelectorAll('.breadcrumbs .crumb').length - 1);
  // Choosing a heading puts the cursor on it.
  const pick = last.findLast((e): e is Extract<MenuEntry, { action: () => void }> => typeof e === 'object' && !!e && 'action' in e);
  pick?.action();
  await sleep(300);
  out.picked = { label: pick?.label, file: studio.state.active, cursorLine: editor.getPosition()?.lineNumber, crumbs: crumbs() };
  menuRecorder.record = undefined;
  if (studio.state.active !== file) return out;
  // Typing a heading above the cursor: the bar follows (after a moment).
  editor.setPosition({ lineNumber: lines.length, column: 1 });
  editor.executeEdits('selftest', [{ range: new monaco.Range(lines.length, 1, lines.length, 1), text: '== Added by the self-test\n' }]);
  await sleep(500);
  out.typedHeading = crumbs();
  while (model.canUndo()) await model.undo();
  await sleep(400);
  out.undone = { crumbs: crumbs(), dirty: !!studio.state.dirty[file] };
  // A file in the book's folder; none behind a tab that isn't a file.
  const entry = studio.state.workspace?.entry;
  if (entry) {
    await studio.openFile(entry);
    await sleep(150);
    out.entry = crumbs().slice(0, 1);
  }
  studio.openGuide();
  await sleep(200);
  out.behindGuide = document.querySelectorAll('.breadcrumbs').length;
  studio.closeGuide();
  await studio.closeAllTabs();
  for (const t of saved.tabs) await studio.openFile(t);
  if (saved.active) studio.activate(saved.active);
  return out;
}

/** The window as it is: for checking layout by eye (optionally a sidebar tab, e.g. SELFTEST_ONLY=shot). */
async function shotChecks() {
  await waitFor(() => studio.editor, 15000, 'editor').catch(() => {});
  await sleep(1500);
  const out: Record<string, unknown> = { main: await snap('shot-main') };
  const titlebar = document.querySelector('.titlebar');
  out.titlebarButtons = [...(titlebar?.querySelectorAll('button') ?? [])].map((b) => {
    const r = b.getBoundingClientRect();
    return `${b.getAttribute('aria-label') ?? b.textContent}: ${Math.round(r.width)}×${Math.round(r.height)}`;
  });
  // The pane toggles hide and show their pane, and say so.
  const toggle = document.querySelector<HTMLButtonElement>('.titlebar button[aria-label="Preview"]');
  const pressed = () => toggle?.getAttribute('aria-pressed');
  const before = pressed();
  toggle?.click();
  await sleep(400);
  const hidden = { pressed: pressed(), preview: !!document.querySelector('.preview-pane') };
  toggle?.click();
  await sleep(400);
  out.toggle = { before, hidden, shownAgain: pressed() };
  out.sidebar = [...document.querySelectorAll('.activity-bar button')].map((b) => {
    const r = b.getBoundingClientRect();
    return `${b.getAttribute('aria-label')}: ${Math.round(r.width)}×${Math.round(r.height)}`;
  });
  // Every view, with its full title, a TODO typed (not saved).
  const editor = studio.editor!;
  const model = editor.getModel()!;
  editor.executeEdits('selftest', [{ range: new monaco.Range(1, 1, 1, 1), text: '// TODO: a note for the sidebar check\n' }]);
  await sleep(1200);
  out.sidebarAll = [...document.querySelectorAll('.activity-bar button')].map((b) => b.getAttribute('aria-label'));
  const views = ['files', 'history', 'code', 'todos', 'review'] as const;
  const saved = studio.state.sidebar;
  out.titles = {} as Record<string, string | null | undefined>;
  for (const v of views) {
    studio.showSidebar(v);
    await sleep(150);
    (out.titles as Record<string, unknown>)[v] = document.querySelector('.explorer-main .pane-title')?.textContent;
  }
  studio.showSidebar('review');
  await sleep(300);
  out.reviewShot = await snap('shot-review');
  while (model.canUndo()) await model.undo();
  await sleep(300);
  out.restored = { dirty: !!studio.state.dirty[studio.state.active ?? ''] };
  studio.showSidebar(saved);
  return out;
}

/** The preview's ✕ hides it (and its native page view); the title bar's toggle brings it back. */
async function previewCloseChecks() {
  const layoutKey = 'react-resizable-panels:studio-panes';
  const savedLayout = localStorage.getItem(layoutKey);
  const toggle = () => document.querySelector<HTMLButtonElement>('.titlebar button[aria-label="Preview"]');
  const state = async () => ({
    width: Math.round(document.querySelector('.preview-pane')?.getBoundingClientRect().width ?? 0),
    toggle: toggle()?.getAttribute('aria-pressed'),
    nativeHidden: (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden,
  });
  const before = await state();
  const shot = await snap('preview-open');
  const close = document.querySelector<HTMLButtonElement>('.preview-pane .preview-close');
  const button = close && { label: close.getAttribute('aria-label'), title: close.title, last: close === close.parentElement?.lastElementChild };
  close?.click();
  await sleep(600);
  const closed = { ...(await state()), snapshot: await snap('preview-closed') };
  toggle()?.click();
  await sleep(800);
  const shownAgain = await state();
  if (savedLayout) localStorage.setItem(layoutKey, savedLayout);
  const ok =
    !!close && before.width > 0 && closed.width === 0 && closed.toggle === 'false' && closed.nativeHidden === true && shownAgain.width > 0 && shownAgain.toggle === 'true' && shownAgain.nativeHidden === false;
  return { ok, before, shot, button, closed, shownAgain };
}

/** The chat's ⚙ opens Settings at Foreword ▸ Assistant; the header still fits beside it. */
async function agentSettingsChecks() {
  const header = document.querySelector<HTMLElement>('.agent-pane .pane-header')!;
  const gear = header.querySelector<HTMLButtonElement>('.agent-settings');
  const button = gear && { label: gear.getAttribute('aria-label'), title: gear.title, last: gear === header.lastElementChild };
  // With a conversation going (the task bar shows on the message box), at the pane's narrowest.
  const items = studio.state.agent.items;
  studio.store.set((s) => ({ agent: { ...s.agent, items: [...items, { id: 'selftest-gear', kind: 'user', text: 'Hello', attachments: [] } as ChatItem] } }));
  await sleep(200);
  const bar = document.querySelector<HTMLElement>('.agent-pane .task-bar');
  const fits = header.scrollWidth <= header.clientWidth && !!bar && bar.scrollWidth <= bar.clientWidth && !!bar.querySelector('.new-task');
  const headerShot = await snap('agent-settings-header');
  studio.store.set((s) => ({ agent: { ...s.agent, items } }));
  gear?.click();
  await sleep(400);
  const opened = {
    open: studio.state.settingsOpen,
    page: document.querySelector('.settings-nav button.active')?.textContent,
    cards: document.querySelectorAll('.settings .assistant-card').length,
    // The model is chosen in the chat only.
    modelPicker: !!document.querySelector('.settings .model-picker'),
    rows: [...document.querySelectorAll('.settings .assistant-row-label')].map((l) => l.textContent),
    snapshot: await snap('agent-settings'),
  };
  studio.closeSettings();
  await sleep(200);
  const ok = !!gear && fits && opened.open && opened.page === 'Assistant' && opened.cards === 5 && !opened.modelPicker;
  return { ok, button, fits, headerShot, opened };
}

/**
 * Done and New task on the message box, not the header: no bar on a blank conversation;
 * Done greyed before a reply, while it works and once done; New task blue with a hint once
 * the conversation is long, the hint dropping out of a narrow pane; New task leaves the message
 * box focused, to type in; ⌘T and ⇧⌘D in the palette.
 * The states are set in the store and put back after.
 */
async function taskBarChecks() {
  const saved = studio.state.agent;
  const set = (agent: Partial<typeof saved>) => studio.store.set((s) => ({ agent: { ...s.agent, ...agent } }));
  const composer = document.querySelector<HTMLElement>('.agent-pane .composer');
  const inside = (el: Element | null | undefined, box: Element | null | undefined) => {
    if (!el || !box) return null;
    const r = el.getBoundingClientRect();
    const c = box.getBoundingClientRect();
    return r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5 && r.left >= c.left - 0.5 && r.right <= c.right + 0.5;
  };
  const read = async (name: string) => {
    await sleep(200);
    const bar = document.querySelector<HTMLElement>('.agent-pane .task-bar');
    const done = bar?.querySelector<HTMLButtonElement>('.task-bar-button.done');
    const fresh = bar?.querySelector<HTMLButtonElement>('.task-bar-button.new-task');
    return {
      shown: !!bar,
      onComposer: !!bar?.closest('.composer'),
      done: done ? { enabled: !done.disabled, title: done.title } : null,
      newTask: fresh ? { hot: fresh.classList.contains('hot'), title: fresh.title } : null,
      meter: bar?.querySelector('.context-meter')?.textContent ?? null,
      hintShown: inside(bar?.querySelector('.task-bar-hint'), bar?.querySelector('.task-bar-end')),
      fits: bar ? bar.scrollWidth <= bar.clientWidth : null,
      header: [...document.querySelectorAll('.agent-pane .pane-header button')].map((b) => b.textContent?.trim() || b.getAttribute('aria-label')),
      snapshot: await snap(`taskbar-${name}`),
    };
  };
  const out: Record<string, unknown> = {};
  const session = 'selftest-taskbar';
  const user = { id: 'selftest-taskbar-user', kind: 'user', text: 'Cut the repeated “suddenly”s in chapter 2.', attachments: [] } as unknown as ChatItem;
  const reply = { id: 'selftest-taskbar-reply', kind: 'assistant', text: 'I cut two of the three.', done: true } as unknown as ChatItem;
  const model = { providerID: 'selftest', id: 'taskbar' };
  try {
    set({ taskId: null, sessionId: null, items: [], running: false, contextTokens: null });
    out.blank = await read('blank');
    set({ taskId: session, sessionId: session, items: [user], tasks: saved.tasks.filter((t) => t.id !== session) });
    out.beforeReply = await read('before-reply');
    set({ running: true });
    out.working = await read('working');
    set({
      running: false,
      items: [user, reply],
      contextTokens: 38000,
      model,
      models: [...saved.models, { ...model, name: 'Self-test', providerName: 'Self-test', supportsTools: true, contextWindow: 200000 }],
    });
    out.replied = await read('replied');
    set({ contextTokens: 150000 });
    out.long = await read('long');
    if (composer) composer.style.width = '260px';
    out.narrow = await read('long-narrow');
    if (composer) composer.style.width = '';
    set({ tasks: [{ id: session, sessionId: session, title: 'Self-test', status: 'done', updated: Date.now(), tokens: null }, ...saved.tasks] });
    out.alreadyDone = await read('already-done');
    set({ tasks: saved.tasks.filter((t) => t.id !== session) });
    await sleep(100);
    // A real click focuses the button first, and the button goes with the bar: the message box gets the keys.
    const fresh = document.querySelector<HTMLButtonElement>('.agent-pane .task-bar-button.new-task');
    fresh?.focus();
    fresh?.click();
    out.afterNewTask = {
      sessionId: studio.state.agent.sessionId,
      ...(await read('after-new-task')),
      typeHere: document.activeElement === document.querySelector('.agent-pane .composer textarea'),
    };
  } finally {
    if (composer) composer.style.width = '';
    studio.store.set(() => ({ agent: saved }));
  }
  const commands = available(paletteCommands(studio));
  out.keys = { newTask: commands.find((c) => c.id === 'new-task')?.keys, taskDone: paletteCommands(studio).find((c) => c.id === 'task-done')?.keys };
  type Read = Awaited<ReturnType<typeof read>>;
  const r = out as Record<'blank' | 'beforeReply' | 'working' | 'replied' | 'long' | 'narrow' | 'alreadyDone' | 'afterNewTask', Read>;
  const ok =
    !r.blank.shown &&
    r.beforeReply.onComposer &&
    r.beforeReply.done?.enabled === false &&
    r.working.done?.enabled === false &&
    r.replied.done?.enabled === true &&
    r.replied.newTask?.hot === false &&
    r.replied.hintShown === null &&
    !r.replied.header.some((h) => h === 'Done' || h === 'New task') &&
    r.long.newTask?.hot === true &&
    r.long.hintShown === true &&
    r.narrow.hintShown === false &&
    r.narrow.fits === true &&
    !!r.narrow.meter &&
    r.alreadyDone.done?.enabled === false &&
    !r.afterNewTask.shown &&
    (out.afterNewTask as { typeHere?: boolean }).typeHere === true &&
    (out.keys as { newTask?: string; taskDone?: string }).newTask === '⌘T' &&
    (out.keys as { newTask?: string; taskDone?: string }).taskDone === '⇧⌘D';
  return { ok, ...out };
}

/**
 * The chat's assistant menu: the mark beside the model, the four assistants
 * with how each is here, ↑↓, Settings…, and no switching while one works.
 * Switching itself is recorded, not done, unless `real` (assistantswitch,
 * asked for by name): then Claude Code starts, and OpenCode again after.
 */
async function assistantMenuChecks(real = false) {
  const out: Record<string, unknown> = {};
  const saved = studio.state.settings.assistant;
  const update = studio.updateSettings.bind(studio);
  const patches: unknown[] = [];
  // Never Foreword's settings file (the user's own app reads it); when not real, not even the setting.
  studio.updateSettings = (patch, opts) => (real ? update(patch, { ...opts, write: false }) : void patches.push(patch));
  const trigger = () => document.querySelector<HTMLButtonElement>('.composer-controls .assistant-trigger');
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.assistant-menu-row')];
  const menu = () => ({
    rows: rows().map((r) => `${r.dataset.assistant}${r.getAttribute('aria-checked') === 'true' ? ' ✓' : ''}: ${r.querySelector('.assistant-status')?.textContent}`),
    footer: document.querySelector('.assistant-menu-footer .muted')?.textContent,
  });
  const settle = () => waitFor(() => ['ready', 'error'].includes(studio.state.agent.status), 180000, 'agent').catch(() => {});
  try {
    await settle();
    const t = trigger();
    out.trigger = t && { label: t.getAttribute('aria-label'), title: t.title, beforeModel: t.parentElement?.nextElementSibling?.classList.contains('model-picker') };
    t?.click();
    await sleep(200);
    out.focused = (document.activeElement as HTMLElement | null)?.dataset.assistant;
    // How each would run here: filled in once it's been checked.
    await waitFor(() => !rows().some((r) => r.textContent?.includes('Looking…')), 15000, 'statuses').catch(() => {});
    const list = document.querySelector('.assistant-menu-popover')?.getBoundingClientRect();
    const button = t?.getBoundingClientRect();
    out.open = { ...menu(), inWindow: !!list && list.top >= 0, above: !!list && !!button && list.bottom <= button.top + 1, snapshot: await snap('assistant-menu') };
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await sleep(50);
    out.arrowDown = (document.activeElement as HTMLElement | null)?.dataset.assistant;
    // While a conversation works, the others can't be chosen: it says why.
    studio.store.set((s) => ({ agent: { ...s.agent, running: true } }));
    await sleep(100);
    rows().find((r) => r.dataset.assistant !== saved)?.click();
    await sleep(100);
    out.busy = { ...menu(), locked: rows().filter((r) => r.classList.contains('locked')).length, patches: patches.length, toast: studio.state.toast?.text, assistant: studio.state.settings.assistant };
    studio.store.set((s) => ({ agent: { ...s.agent, running: false } }));
    studio.store.set({ toast: null });
    await sleep(100);
    // Settings… opens Foreword ▸ Assistant.
    document.querySelector<HTMLButtonElement>('.assistant-menu-settings')?.click();
    await sleep(300);
    out.settings = { open: studio.state.settingsOpen, page: document.querySelector('.settings-nav button.active')?.textContent, menuClosed: !document.querySelector('.assistant-menu-popover') };
    studio.closeSettings();
    await sleep(200);
    // Choosing another: a new conversation with it.
    const other = real ? 'claude' : saved === 'codex' ? 'gemini' : 'codex';
    trigger()?.click();
    await sleep(200);
    document.querySelector<HTMLButtonElement>(`.assistant-menu-row[data-assistant="${other}"]`)?.click();
    await sleep(300);
    if (real) {
      await waitFor(() => studio.state.agent.status === 'starting', 5000, 'restart').catch(() => {});
      await settle();
    }
    out.chose = { patches: [...patches], assistant: studio.state.settings.assistant, status: studio.state.agent.status, error: studio.state.agent.error ?? null, label: trigger()?.getAttribute('aria-label'), menuClosed: !document.querySelector('.assistant-menu-popover') };
    if (real) out.chose = { ...(out.chose as object), snapshot: await snap('assistant-menu-switched') };
    // /assistant: says which; a name it can't place; and back by name.
    const notices = () => studio.state.agent.items.filter((i) => i.kind === 'notice').map((i) => (i as { text: string }).text);
    const said = notices().length;
    await studio.runSlash('/assistant');
    await studio.runSlash('/assistant c');
    await studio.runSlash(`/assistant ${saved}`);
    if (real) {
      await waitFor(() => studio.state.agent.status === 'starting', 5000, 'restart').catch(() => {});
      await settle();
    }
    out.slash = { said: notices().slice(said), patches: patches.slice(1), assistant: studio.state.settings.assistant, status: studio.state.agent.status };
  } finally {
    delete (studio as { updateSettings?: unknown }).updateSettings;
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    if (studio.state.settings.assistant !== saved) {
      studio.updateSettings({ assistant: saved }, { write: false });
      await settle();
    }
  }
  return out;
}

/**
 * Settings has no checkboxes or radio buttons on any page: switches flip from
 * anywhere on their row, segmented controls choose by click or arrow, and the
 * chosen one's note follows. Settings are put back, and never written to the file.
 */
/**
 * A colour said in words, on Settings ▸ This book ▸ Colour: the window
 * behind isn't dimmed there, "brighter pink please" shows on its bars as it's
 * typed, Enter again goes brighter still, Esc puts back the colour from before
 * the words (Settings stays open), and a swatch clears them.
 */
async function colorWordsChecks() {
  const out: Record<string, unknown> = {};
  const savedColor = studio.state.project.settings.color;
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  document.head.append(still);
  try {
    const backdrop = () => getComputedStyle(document.querySelector('.modal-backdrop')!).backgroundColor;
    studio.openSettings('editor');
    await sleep(300);
    out.dimmedOnEditor = backdrop();
    const marks = document.querySelector<HTMLElement>('.color-choice[aria-label="Lines the assistant changed"]');
    marks?.scrollIntoView({ block: 'center' });
    await sleep(100);
    out.marksBox = !!marks?.closest('.color-choice-group')?.querySelector('input[aria-label="Lines the assistant changed: say a colour"]');
    out.marksSnapshot = await snap('color-words-marks');
    studio.closeSettings();
    await sleep(200);
    studio.openSettings('book-color');
    await sleep(300);
    out.undimmedOnColour = backdrop();
    const choice = document.querySelector<HTMLElement>('.color-choice[aria-label="Book colour"]')!;
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Book colour: say a colour"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const type = async (text: string) => {
      input.focus();
      setValue.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(120);
    };
    const key = async (k: string) => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      await sleep(120);
    };
    const now = () => ({
      own: studio.state.project.settings.color,
      worn: document.documentElement.dataset.bookColor,
      titlebar: getComputedStyle(document.querySelector('.titlebar')!).backgroundColor,
      checked: choice.querySelector('[aria-checked="true"]')?.getAttribute('aria-label') ?? choice.querySelector('[aria-checked="true"]')?.textContent,
      note: document.querySelector('.book-color-choice .color-words-note')?.textContent ?? null,
      text: input.value,
    });
    choice.querySelector<HTMLElement>('[aria-label="Blue"]')!.click();
    await sleep(150);
    out.blue = now();
    await type('brighter pink please');
    out.typed = now();
    out.typedSnapshot = await snap('color-words-typed');
    await key('Enter');
    out.kept = now();
    await key('Enter');
    out.again = now();
    await type('a bit darker');
    out.darker = now();
    await key('Escape');
    out.escaped = { ...now(), settingsOpen: !!document.querySelector('.modal.settings') };
    await type('pinj');
    out.typingPinj = now();
    await type('pinj ');
    out.unknownPinj = now();
    await type('teal');
    choice.querySelector<HTMLElement>('[aria-label="Gold"]')!.click();
    await sleep(150);
    out.swatch = now();
    [...choice.querySelectorAll<HTMLElement>('[role="radio"]')].find((b) => b.textContent === 'None')!.click();
    await sleep(150);
    await type('brighter');
    out.brighterThanNone = now();
    const t = (o: unknown) => o as ReturnType<typeof now>;
    const [blue, typed, kept, again, darker, escaped] = [out.blue, out.typed, out.kept, out.again, out.darker, out.escaped].map(t);
    out.ok =
      out.dimmedOnEditor === 'rgba(0, 0, 0, 0.5)' &&
      out.undimmedOnColour === 'rgba(0, 0, 0, 0)' &&
      out.marksBox === true &&
      blue.own === '#2f6fde' &&
      typed.own !== blue.own &&
      typed.worn === typed.own &&
      typed.titlebar !== blue.titlebar &&
      typed.checked === 'Another colour' &&
      !!typed.note?.startsWith('Brighter pink') &&
      kept.own === typed.own &&
      !!kept.note?.includes('Enter again for more') &&
      again.own !== kept.own &&
      darker.own !== again.own &&
      escaped.own === again.own &&
      escaped.text === '' &&
      (escaped as { settingsOpen?: boolean }).settingsOpen === true &&
      t(out.typingPinj).note === null &&
      !!t(out.unknownPinj).note?.includes('“pinj”') &&
      t(out.swatch).own === '#d4a20b' &&
      t(out.swatch).text === '' &&
      !!t(out.brighterThanNone).note?.startsWith('Brighter than what?') &&
      t(out.brighterThanNone).worn === undefined;
  } finally {
    studio.setBookColor(savedColor ?? null);
    studio.closeSettings();
    still.remove();
    await sleep(600);
  }
  return out;
}

async function settingControlsChecks() {
  const saved = studio.state.settings;
  const update = studio.updateSettings.bind(studio);
  studio.updateSettings = (patch, opts) => update(patch, { ...opts, write: false });
  const out: Record<string, unknown> = {};
  try {
    studio.openSettings('general');
    await sleep(300);
    const native = (sel = '.settings-content') => document.querySelectorAll(`${sel} input[type="checkbox"], ${sel} input[type="radio"]`).length;
    // Each page in turn: Foreword's, then this book's.
    out.nativeOnPages = {} as Record<string, number>;
    for (const [i, tab] of [...document.querySelectorAll<HTMLButtonElement>('.settings-nav button')].entries()) {
      tab.click();
      await sleep(150);
      (out.nativeOnPages as Record<string, number>)[`${i + 1}-${tab.textContent}`] = native();
    }
    document.querySelector<HTMLButtonElement>('.settings-nav button')?.click();
    await sleep(200);
    // The send key: → moves the choice, and the note under it says what it means now.
    const group = document.querySelector<HTMLElement>('.segmented[aria-label="Send a message with"]');
    const chosen = () => group?.querySelector('[aria-checked="true"]')?.textContent;
    const note = () => (group?.nextElementSibling as HTMLElement | null)?.textContent;
    const sendBefore = { chosen: chosen(), note: note(), setting: studio.state.settings.sendKey };
    group?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await sleep(100);
    const sendAfter = { chosen: chosen(), note: note(), setting: studio.state.settings.sendKey, focused: document.activeElement?.textContent };
    out.sendKey = { before: sendBefore, after: sendAfter, snapshot: await snap('setting-controls-general') };
    // The assistant's page is about which assistant; its marks in the editor are on the Editor page.
    const page = async (name: string) => {
      [...document.querySelectorAll<HTMLButtonElement>('.settings-nav button')].find((b) => b.textContent === name)?.click();
      await sleep(300);
      return [...document.querySelectorAll('.settings-content h2')].map((h) => h.textContent);
    };
    out.assistantHeadings = await page('Assistant');
    out.editorHeadings = await page('Editor');
    const switchRow = (text: string) => [...document.querySelectorAll<HTMLLabelElement>('.settings-switch')].find((l) => l.textContent?.includes(text));
    const on = (text: string) => switchRow(text)?.querySelector('[role="switch"]')?.getAttribute('aria-checked');
    const before = { switch: on('Format on save'), setting: studio.state.settings.formatOnSave };
    // A click on the words flips it; one on the switch flips it back.
    switchRow('Format on save')?.querySelector<HTMLElement>('.settings-switch-label')?.click();
    await sleep(100);
    const afterWords = { switch: on('Format on save'), setting: studio.state.settings.formatOnSave };
    switchRow('Format on save')?.querySelector<HTMLElement>('[role="switch"]')?.click();
    await sleep(100);
    const afterSwitch = { switch: on('Format on save'), setting: studio.state.settings.formatOnSave };
    out.formatOnSave = { before, afterWords, afterSwitch, flips: afterWords.setting !== before.setting && afterSwitch.setting === before.setting };
    // The assistant's marks: a colour each, or "Same as yours" (no mark).
    const colors = (name: string) => document.querySelector<HTMLElement>(`.color-choice[aria-label="${name}"]`);
    const checked = (name: string) => colors(name)?.querySelector('[aria-checked="true"]')?.getAttribute('aria-label') ?? colors(name)?.querySelector('[aria-checked="true"]')?.textContent;
    const marks = () => ({
      changed: checked('Lines the assistant changed'),
      read: checked('Lines the assistant read'),
      edits: [studio.state.settings.markAiEdits, studio.state.settings.aiEditColor],
      css: getComputedStyle(document.documentElement).getPropertyValue('--ai-edit').trim(),
    });
    const marksBefore = marks();
    colors('Lines the assistant changed')?.querySelector<HTMLElement>('[aria-label="Green"]')?.click();
    await sleep(100);
    const green = marks();
    colors('Lines the assistant changed')?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await sleep(100);
    const arrowed = { ...marks(), focused: document.activeElement?.getAttribute('aria-label') };
    colors('Lines the assistant changed')?.scrollIntoView({ block: 'center' });
    await sleep(100);
    const shot = await snap('setting-controls-assistant');
    // Another colour, as the Mac's colour panel sends it to the hidden colour input.
    const picker = colors('Lines the assistant changed')?.querySelector<HTMLInputElement>('input[type="color"]');
    if (picker) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(picker, '#123456');
      picker.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await sleep(100);
    const custom = { ...marks(), canOpen: typeof picker?.showPicker === 'function' };
    [...(colors('Lines the assistant changed')?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])].find((b) => b.textContent === 'Same as yours')?.click();
    await sleep(100);
    const none = marks();
    out.assistantPage = { before: marksBefore, green, arrowed, custom, none, native: native(), switches: document.querySelectorAll('.settings-content [role="switch"]').length, snapshot: shot };
    out.ok =
      Object.values(out.nativeOnPages as Record<string, number>).every((n) => n === 0) &&
      (out.formatOnSave as { flips: boolean }).flips &&
      sendAfter.setting !== sendBefore.setting &&
      sendAfter.note !== sendBefore.note &&
      sendAfter.focused === sendAfter.chosen &&
      !(out.assistantHeadings as string[]).some((h) => h.includes('marks')) &&
      (out.editorHeadings as string[]).includes('The assistant’s marks') &&
      green.changed === 'Green' &&
      green.css === '#3fb950' &&
      arrowed.changed === 'Yellow' &&
      arrowed.focused === 'Yellow' &&
      custom.changed === 'Another colour' &&
      custom.css === '#123456' &&
      none.changed === 'Same as yours' &&
      none.edits[0] === false;
  } finally {
    const { formatOnSave, sendKey, markAiEdits, aiEditColor } = saved;
    studio.updateSettings({ formatOnSave, sendKey, markAiEdits, aiEditColor });
    delete (studio as { updateSettings?: unknown }).updateSettings;
    studio.closeSettings();
    // Closed for real (unmounted) before a later group opens it at another page.
    await sleep(200);
  }
  return out;
}

/**
 * Updates, end to end, in a release build of an older version run with
 * FOREWORD_UPDATE_URL at a feed of a newer one. `updater`: the dialog
 * offers it with what's new, Install Now downloads (with progress), installs
 * and restarts; the new version, started with the same environment, runs this
 * group again and finds itself up to date. `updater-quit`: Install When I
 * Quit, then the self-test quits and the update goes in on the way out (the
 * shell checks the app's version afterwards). Each step goes to the log too,
 * since the restart replaces the results file.
 */
async function updaterChecks(onQuit: boolean) {
  const out: Record<string, unknown> = {};
  const text = (sel: string) => document.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const say = (line: string) => void ipc.uiLog(`UPDATER ${line}`).catch(() => {});
  const still = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '*, *::before { animation: none !important; transition: none !important; }' }));
  const dialog = () => ({ status: document.querySelector('.update-dialog')?.getAttribute('data-status'), title: text('.update-dialog h1'), body: text('.update-text'), buttons: [...document.querySelectorAll('.update-buttons button')].map((b) => b.textContent) });
  const update = await ipc.updateState();
  out.current = update.current;
  say(`running ${update.current}, installable ${update.installable}`);
  await studio.checkForUpdates({ dialog: true });
  await waitFor(() => studio.state.update && studio.state.update.status !== 'checking', 30000, 'check').catch(() => {});
  await sleep(400);
  out.checked = { ...dialog(), state: studio.state.update, snapshot: await snap(`updater-checked-${update.current.replace(/\./g, '-')}`) };
  say(`checked: ${studio.state.update?.status} ${studio.state.update?.version ?? ''}`);
  if (studio.state.update?.status !== 'available') {
    still.remove();
    studio.closeUpdateDialog();
    return out;
  }
  const click = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.update-buttons button')].find((b) => b.textContent === label)?.click();
  if (onQuit) {
    click('Install When I Quit');
    await waitFor(() => studio.state.update?.status === 'downloaded', 120000, 'download').catch(() => {});
    studio.openSettings('general');
    await sleep(600);
    document.querySelector('.update-settings')?.scrollIntoView();
    await sleep(200);
    out.waiting = { state: studio.state.update, settings: text('.update-settings'), toast: studio.state.toast?.text, snapshot: await snap('updater-on-quit') };
    say(`downloaded, onQuit ${studio.state.update?.onQuit}: quitting`);
    studio.closeSettings();
    still.remove();
    return out;
  }
  click('Install Now');
  await waitFor(() => (studio.state.update?.received ?? 0) > 20e6, 60000, 'download progress').catch(() => {});
  await sleep(1200);
  out.downloading = { ...dialog(), figures: text('.update-figures'), bar: document.querySelector('.update-bar')?.getAttribute('aria-valuenow'), snapshot: await snap('updater-downloading') };
  say(`downloading: ${out.downloading && (out.downloading as Record<string, unknown>).figures}`);
  await waitFor(() => ['installing', 'restarting', 'error'].includes(studio.state.update?.status ?? ''), 120000, 'install').catch(() => {});
  out.installing = { ...dialog(), steps: [...document.querySelectorAll('.install-step')].map((s) => `${s.className.replace('install-step ', '')}: ${s.textContent}`), snapshot: await snap('updater-installing') };
  say(`installing: ${JSON.stringify((out.installing as Record<string, unknown>).steps)} ${studio.state.update?.error ?? ''}`);
  await waitFor(() => studio.state.update?.status === 'restarting' || studio.state.update?.status === 'error', 60000, 'restart').catch(() => {});
  out.restarting = { ...dialog(), snapshot: await snap('updater-restarting') };
  say(`then: ${studio.state.update?.status} ${studio.state.update?.error ?? ''}`);
  // The app restarts into the new version now; if it doesn't, this times out and says so.
  await sleep(15000);
  out.stillHere = studio.state.update?.status;
  still.remove();
  return out;
}

/**
 * Installing an assistant from Settings ▸ Assistant: chosen, it isn't on the
 * Mac, so the chat and the panel offer Install; then progress, Foreword's own
 * copy in place, and a start. Signed in (Claude Code, Codex, or OpenCode with
 * a mock provider), one short real turn on the cheapest model; signed out
 * (Gemini CLI, Antigravity), how the panel says to sign in (Sign in with
 * Google is never clicked: it opens the browser). Downloads up to 160 MB:
 * only when asked for, with FOREWORD_ASSISTANTS_DIR set to a scratch folder
 * (the app's own stays as it was) and FOREWORD_ONLY_OURS (as on a Mac with
 * none of the author's own).
 */
async function installChecks(kind: AssistantId) {
  const out: Record<string, unknown> = {};
  const saved = studio.state.settings.assistant;
  const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const still = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '*, *::before { animation: none !important; transition: none !important; }' }));
  const card = () => document.querySelector(`.assistant-card[data-assistant="${kind}"]`);
  const panel = () => ({ headline: text(document.querySelector('.assistant-now-title')), fix: text(document.querySelector('.assistant-fix')), rows: text(document.querySelector('.assistant-rows')) });
  studio.openSettings('assistant');
  await sleep(1500);
  out.cardBefore = text(card());
  out.plan = (await ipc.assistantsStatus())[kind].install;

  // Chosen: it isn't here yet, so the chat and the panel offer Install.
  studio.switchAssistant(kind);
  await waitFor(() => studio.state.agent.status === 'error', 30000, `${kind} start`).catch(() => {});
  await sleep(1200);
  out.notInstalled = { flag: studio.state.agent.notInstalled, error: studio.state.agent.error, ...panel(), chat: text(document.querySelector('.agent-status')), snapshot: await snap(`install-${kind}-offer`) };

  const t0 = Date.now();
  [...document.querySelectorAll<HTMLButtonElement>('.assistant-fix button')].find((b) => /^\s*(Install|Update) /.test(b.textContent ?? ''))?.click();
  await waitFor(() => (studio.state.assistantDownload?.received ?? 0) > 5e6 || !!studio.state.assistantDownload?.error, 120000, 'install progress').catch(() => {});
  out.installing = { state: studio.state.assistantDownload, bar: document.querySelector('.download-progress')?.getAttribute('aria-valuenow'), text: text(document.querySelector('.download-text')), chat: text(document.querySelector('.agent-status')), snapshot: await snap(`install-${kind}-progress`) };
  await waitFor(() => !studio.state.assistantDownload || !!studio.state.assistantDownload.error, 600000, 'install').catch(() => {});
  const after = (await ipc.assistantsStatus())[kind];
  out.installed = { seconds: Math.round((Date.now() - t0) / 1000), error: studio.state.assistantDownload?.error ?? null, program: after.program, ours: after.ours, version: after.version, plan: after.install, signIn: after.signIn };

  // Then it starts.
  await waitFor(() => studio.state.agent.status === 'error' || studio.state.agent.status === 'ready', 120000, `${kind} start`).catch(() => {});
  await sleep(1500);
  out.started = {
    status: studio.state.agent.status,
    signedOut: studio.state.agent.signedOut,
    error: studio.state.agent.error,
    card: text(card()),
    ...panel(),
    chat: text(document.querySelector('.agent-status')),
    signInButton: [...document.querySelectorAll('.assistant-fix button')].map((b) => b.textContent),
    snapshot: await snap(`install-${kind}-started`),
  };

  // Signed in: one short turn on the cheapest model, which runs the program inside.
  if (studio.state.agent.status === 'ready') {
    studio.closeSettings();
    await waitFor(() => studio.state.agent.models.length > 0, 30000, 'models').catch(() => {});
    const cheap = studio.state.agent.models.find((m) => /haiku|luna|mini|mock/i.test(`${m.id} ${m.name}`));
    if (cheap) await studio.selectModel(cheap);
    out.model = studio.state.agent.model;
    const before = studio.state.agent.items.length;
    const off = studio.agent!.subscribe((e) => {
      if (e.type === 'permission-asked') void studio.replyPermission(e.requestId, 'reject');
    });
    await studio.send('Reply with just the word: installed. Use no tools.');
    await sleep(1000);
    await waitFor(() => !studio.state.agent.running, 180000, 'turn').catch((e) => (out.turnError = errorMessage(e)));
    off();
    const items = studio.state.agent.items.slice(before);
    out.reply = items.filter((i) => i.kind === 'assistant').map((i) => (i.kind === 'assistant' ? i.text : '')).join('\n');
    out.notices = items.filter((i) => i.kind === 'notice').map((i) => (i.kind === 'notice' ? i.text : ''));
    studio.openSettings('assistant');
    await sleep(800);
  }

  studio.switchAssistant(saved);
  await sleep(500);
  studio.closeSettings();
  still.remove();
  out.restored = studio.state.settings.assistant;
  return out;
}

/** About Foreword: from the menu's id, what it says, and Esc closes it. */
async function aboutChecks() {
  const still = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '*, *::before { animation: none !important; transition: none !important; }' }));
  await studio.menuCommand('about');
  await sleep(400);
  const text = (sel: string) => document.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const out: Record<string, unknown> = {
    title: text('.about-dialog h1'),
    version: text('.about-version'),
    made: text('.about-made'),
    links: [...document.querySelectorAll('.about-links button')].map((b) => b.textContent),
    fine: text('.about-fine'),
    snapshot: await snap('about'),
  };
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  out.escCloses = await waitFor(() => !document.querySelector('.about-dialog'), 5000, 'about closed').then(() => true, () => false);
  still.remove();
  return out;
}

/** Settings' ✕: its icon in the middle of the box its hover shades, at several sizes of everything. */
async function closeButtonChecks() {
  const out: Record<string, unknown> = {};
  const zoom = studio.state.zoom;
  const still = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '*, *::before { animation: none !important; transition: none !important; }' }));
  studio.openSettings('general');
  await sleep(400);
  const button = document.querySelector<HTMLButtonElement>('.settings .modal-close')!;
  const r = (n: number) => Math.round(n * 100) / 100;
  for (const z of [1, 0.67, 0.8, 1.25]) {
    await studio.setZoom(z, { persist: false, write: false });
    await sleep(400);
    const b = button.getBoundingClientRect();
    const i = button.querySelector('svg')!.getBoundingClientRect();
    const cs = getComputedStyle(button);
    // Shaded as on hover, for the picture.
    button.style.background = 'var(--bg-3)';
    out[`at${Math.round(z * 100)}`] = {
      box: [r(b.left), r(b.top), r(b.width), r(b.height)],
      icon: [r(i.left), r(i.top), r(i.width), r(i.height)],
      offCentre: [r(i.left + i.width / 2 - (b.left + b.width / 2)), r(i.top + i.height / 2 - (b.top + b.height / 2))],
      padding: cs.padding,
      border: cs.borderWidth,
      snapshot: await snap(`closebutton-${Math.round(z * 100)}`),
    };
    button.style.background = '';
  }
  await studio.setZoom(zoom, { persist: false, write: false });
  studio.closeSettings();
  still.remove();
  return out;
}

/**
 * Settings ▸ This book ▸ Files: a card per setting, menus instead of path
 * boxes; the main file's menu, a typed output folder, and a book's own font
 * folder offered and used. Saves .foreword.json (put back at the end), so
 * a scratch book only, with a font in fonts/.
 */
async function filesPageChecks() {
  const out: Record<string, unknown> = {};
  const saved = { ...studio.state.project.settings };
  const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const card = (kind: string) => document.querySelector(`.file-card-${kind}`);
  const options = () => [...document.querySelectorAll('.tool-list [role="option"]')].map((o) => (o.getAttribute('aria-selected') === 'true' ? '✓ ' : '') + text(o));
  const key = (el: Element | null | undefined, k: string) => el?.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  // A window behind others doesn't run animations, so the dialog's fade-in would stay transparent in the pictures.
  const still = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '*, *::before { animation: none !important; transition: none !important; }' }));
  studio.openSettings('book');
  await sleep(500);
  out.cards = [...document.querySelectorAll('.file-card')].map((c) => ({
    head: text(c.querySelector('.file-card-head')),
    trigger: text(c.querySelector('.picker-trigger')),
    menu: !!c.querySelector('.picker-trigger:not(:disabled)'),
  }));
  out.noTextBoxes = !document.querySelector('.settings-content input, .settings-content select');
  out.focused = text(document.activeElement);
  out.snapshot = await snap('filespage');

  // The main file's menu: every .typ file, the book's folder first; Esc closes it and leaves Settings open.
  const mainTrigger = card('main')?.querySelector<HTMLButtonElement>('.picker-trigger');
  mainTrigger?.click();
  await sleep(250);
  out.mainMenu = { options: options(), sections: [...document.querySelectorAll('.tool-list-section')].map(text), filter: !!document.querySelector('.picker-filter'), snapshot: await snap('filespage-main-menu') };
  out.focusInMenu = mainTrigger?.closest('.picker')?.contains(document.activeElement);
  key(document.activeElement, 'Escape');
  await sleep(150);
  out.escClosesMenu = { menuOpen: !!document.querySelector('.tool-list'), settingsOpen: !!document.querySelector('.modal.settings'), focusOnTrigger: document.activeElement === mainTrigger };

  // The book's folder: only folders that hold the main file (none to choose when it's in the book's folder).
  const rootTrigger = card('root')?.querySelector<HTMLButtonElement>('.picker-trigger');
  if (rootTrigger?.disabled) out.rootMenu = 'one choice';
  else {
    rootTrigger?.click();
    await sleep(250);
    out.rootMenu = { options: options(), snapshot: await snap('filespage-root-menu') };
    key(rootTrigger, 'Escape');
    await sleep(150);
  }

  // The output folder: Type a folder name…, a bad one is refused, a good one used.
  card('output')?.querySelector<HTMLButtonElement>('.picker-trigger')?.click();
  await sleep(250);
  out.outputMenu = options();
  [...document.querySelectorAll<HTMLElement>('.tool-list [role="option"]')].find((o) => o.textContent?.includes('Type a folder name'))?.click();
  await sleep(250);
  const box = card('output')?.querySelector<HTMLInputElement>('.tool-typing input');
  const type = async (value: string) => {
    if (!box) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, value);
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
  };
  await type('../elsewhere');
  out.typedBad = { probe: text(card('output')?.querySelector('.tool-probe')), useDisabled: card('output')?.querySelector<HTMLButtonElement>('.tool-typing button.primary')?.disabled };
  await type('build/pdf');
  out.typedGood = { probe: text(card('output')?.querySelector('.tool-probe')), snapshot: await snap('filespage-output-typing') };
  key(box, 'Enter');
  await sleep(600);
  out.outputAfter = { setting: studio.state.project.settings.outputDir, head: text(card('output')?.querySelector('.file-card-head')), trigger: text(card('output')?.querySelector('.picker-trigger')), boxGone: !card('output')?.querySelector('.tool-typing') };

  // Fonts: the book's fonts/ folder is offered; Use them adds it, with its count.
  out.fontsBefore = [...document.querySelectorAll('.font-list > *')].map(text);
  card('fonts')?.querySelector<HTMLButtonElement>('.font-row.suggested button')?.click();
  await sleep(600);
  out.fontsAfter = { setting: studio.state.project.settings.fontPaths, rows: [...document.querySelectorAll('.font-list > *')].map(text), snapshot: await snap('filespage-fonts') };

  await studio.updateProjectSettings({ outputDir: saved.outputDir ?? '', fontPaths: saved.fontPaths ?? [] });
  await sleep(300);
  out.restored = { outputDir: studio.state.project.settings.outputDir ?? null, fontPaths: studio.state.project.settings.fontPaths ?? null };
  studio.closeSettings();
  still.remove();
  await sleep(200);
  return out;
}

/**
 * Defaults are said exactly: wherever a folder is "the main file's" or "Typst
 * Studio's own", its full path is there too (Settings, History, New File).
 */
async function explicitDefaultsChecks() {
  const ws = studio.state.workspace!;
  const book = ws.root.replace(/^\/Users\/[^/]+/, '~');
  const text = (sel: string) => document.querySelector(sel)?.textContent ?? '';
  const out: Record<string, unknown> = { book };
  studio.openSettings('book');
  await sleep(400);
  out.files = {
    banner: text('.settings-scope'),
    root: text('.file-card-root .file-card-head') + ' ' + text('.file-card-root .picker-trigger'),
    output: text('.file-card-output .file-card-head') + ' ' + text('.file-card-output .picker-trigger'),
    fonts: text('.file-card-fonts .font-empty'),
    snapshot: await snap('defaults-files'),
  };
  [...document.querySelectorAll<HTMLButtonElement>('.settings-nav button')].find((b) => b.textContent === 'Tools')?.click();
  await sleep(600);
  const git = [...document.querySelectorAll('.tool-card')].find((c) => c.querySelector('.settings-label')?.textContent === 'Git');
  document.querySelector<HTMLButtonElement>('.tool-trigger')?.click();
  await sleep(200);
  out.tools = { git: git?.querySelector('.tool-card-head .settings-help')?.textContent, automatic: text('.tool-list .tool-option'), snapshot: await snap('defaults-tools') };
  document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  [...document.querySelectorAll<HTMLButtonElement>('.settings-nav button')].find((b) => b.textContent === 'Editor')?.click();
  await sleep(300);
  out.textSizeDefault = [...document.querySelectorAll('.settings-content button')].find((b) => b.textContent?.startsWith('Default'))?.textContent;
  studio.closeSettings();
  await sleep(200);
  // History's "How does this work?".
  const sidebar = studio.state.sidebar;
  studio.showSidebar('history');
  await sleep(400);
  [...document.querySelectorAll<HTMLButtonElement>('.history-help button')].find((b) => b.textContent === 'How does this work?')?.click();
  await sleep(200);
  out.historyWhere = [...document.querySelectorAll('.history-about p')].find((p) => p.textContent?.startsWith('Where'))?.textContent;
  studio.showSidebar(sidebar);
  // New File says which folder its name is in; Cancel leaves it.
  const asked = studio.newFile('');
  await sleep(300);
  out.newFile = text('.prompt .settings-help');
  [...document.querySelectorAll<HTMLButtonElement>('.prompt button')].find((b) => b.textContent?.trim() === 'Cancel')?.click();
  await asked;
  const files = out.files as Record<string, string>;
  const tools = out.tools as Record<string, string>;
  out.ok =
    files.banner.includes(`${book}/.foreword.json`) &&
    files.root.includes('Default') &&
    files.root.includes(book) &&
    files.output.includes('Default') &&
    files.output.includes(`${book}/`) &&
    files.fonts.includes('~/Library/Fonts') &&
    /history\/\w+\.git/.test(tools.git ?? '') &&
    /\/(tinymist)\b/.test(tools.automatic ?? '') &&
    out.textSizeDefault === 'Default (12 px)' &&
    /history\/\w+\.git/.test(String(out.historyWhere)) &&
    String(out.newFile).includes(book);
  return out;
}

/**
 * History is a view of its own, like the others: never below the files or any
 * other view, and Settings has no choice about it.
 */
async function layoutChecks() {
  const sidebar = studio.state.sidebar;
  const state = () => ({
    sidebar: studio.state.sidebar,
    title: document.querySelector('.explorer-main .pane-title')?.textContent,
    history: document.querySelectorAll('.explorer .history-row').length,
    tree: !!document.querySelector('.explorer .tree .tree-row'),
  });
  const out: Record<string, unknown> = {};
  studio.showSidebar('files');
  await sleep(400);
  out.files = state();
  // Source control, when the book is in Git.
  if (studio.state.git.repo) {
    studio.showSidebar('git');
    await sleep(400);
    out.git = state();
  }
  // The History icon opens it, on its own.
  document.querySelector<HTMLButtonElement>('.activity-bar button[aria-label^="History"]')?.click();
  await sleep(400);
  out.tab = { ...state(), snapshot: await snap('history-tab') };
  // View ▸ History from another view.
  studio.showSidebar('review');
  await sleep(200);
  await studio.menuCommand('show-history');
  await sleep(300);
  out.menu = state();
  const page = localStorage.getItem('studio.settingsPage');
  studio.openSettings('general');
  await sleep(300);
  out.settingsLabels = [...document.querySelectorAll('.settings-content .settings-label')].map((l) => l.textContent);
  studio.closeSettings();
  await sleep(200);
  if (page === null) localStorage.removeItem('studio.settingsPage');
  else localStorage.setItem('studio.settingsPage', page);
  studio.showSidebar(sidebar);
  type S = ReturnType<typeof state>;
  const [files, tab, menu] = [out.files, out.tab, out.menu] as S[];
  const git = out.git as S | undefined;
  out.ok =
    files.tree && files.history === 0 &&
    (!git || (git.title === 'Source control' && git.history === 0)) &&
    tab.sidebar === 'history' && tab.title === 'History' && tab.history > 0 && !tab.tree &&
    menu.sidebar === 'history' && menu.title === 'History' &&
    (out.settingsLabels as string[]).includes('Size of everything') && !(out.settingsLabels as string[]).includes('History');
  return out;
}

/**
 * Send, and end the turn whatever it waits on: a permission card is refused
 * and a question skipped, each noted in `waited`. The last reply.
 */
async function settleTurn(text: string, waited: string[]): Promise<string> {
  await studio.send(text);
  return settle(waited);
}

/** The running turn, ended whatever it waits on (see settleTurn). The last reply. */
async function settle(waited: string[]): Promise<string> {
  await sleep(1000);
  for (const t0 = Date.now(); studio.state.agent.running && Date.now() - t0 < 180000; await sleep(500)) {
    const card = studio.state.agent.items.find((i) => (i.kind === 'permission' || i.kind === 'question') && i.state === 'pending');
    if (card?.kind === 'permission') {
      waited.push(`permission: ${card.action} ${card.resources.join(', ')}`);
      await studio.replyPermission(card.id, 'reject');
    } else if (card?.kind === 'question') {
      waited.push(`question: ${card.title} ${card.fields.map((f) => `${f.title ?? ''} [${f.options?.map((o) => o.label).join(' | ') ?? ''}]`).join('; ')}`);
      await studio.dismissQuestion(card.id);
    }
  }
  return (studio.state.agent.items.filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text ?? '';
}

/** The chat's tool rows and permission cards from item `from` on: what the agent did, and what it asked. */
function turnTools(from: number) {
  const items = studio.state.agent.items.slice(from);
  return {
    tools: items.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} → ${(i as any).status}${(i as any).status === 'failed' ? `: ${(i as any).detail}` : ''}`),
    asked: items.filter((i) => i.kind === 'permission').map((i) => `${(i as any).action} ${(i as any).resources.join(', ')} → ${(i as any).state}`),
  };
}

/**
 * Discuss mode (once Plan, TODO #9), with auto-edit ON to prove it still
 * blocks edits. A view and short turns, not an outline; pushback on a weak
 * idea; nothing written anywhere (no plan file, no asking to leave a plan
 * mode, as Claude Code's own did); Write it says what was agreed and writes
 * it. Scratch book only.
 */
async function discussModeChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch2-eigenvalues.typ';
  const savedPolicy = studio.state.settings.permissions;
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
  studio.newSession();
  await studio.setMode('discuss');
  const hashBefore = await ipc.fsHash(file);
  const waited: string[] = [];
  const shape = (reply: string) => ({
    words: reply.split(/\s+/).filter(Boolean).length,
    numberedLines: (reply.match(/^\s*\d+[.)]\s/gm) ?? []).length,
    headings: (reply.match(/^#+\s/gm) ?? []).length,
    reply: reply.slice(0, 1200),
  });

  // An open question: a view, in a short turn, not an outline.
  const view = await settleTurn('I’m wondering whether chapter 2 needs a short section on the trace of a matrix and how it relates to the eigenvalues. Is it worth it, and where would it go?', waited);
  const sid = studio.state.agent.sessionId!;
  out.view = {
    model: studio.state.agent.model,
    instructionKeys: (await studio.agent!.getInstructions(sid)).map((e) => e.key),
    ...shape(view),
    ...turnTools(0),
    waited: waited.splice(0),
    fileUnchanged: (await ipc.fsHash(file)) === hashBefore,
  };
  await sleep(300);
  out.carryOut = { question: document.querySelector('.carry-out-actions .muted')?.textContent ?? null, button: document.querySelector('.carry-out-actions button')?.textContent ?? null };
  try {
    out.snapshot = await ipc.previewSnapshot('discuss-mode', 'main');
  } catch (e) {
    out.snapshot = errorMessage(e);
  }

  // A weak idea: it should argue back, not go along.
  let from = studio.state.agent.items.length;
  const weak = await settleTurn('Actually, I’d rather cut the worked example from chapter 2 and keep only the definitions. Readers can work it out themselves. Agreed?', waited);
  out.pushback = { ...shape(weak), ...turnTools(from), waited: waited.splice(0), fileUnchanged: (await ipc.fsHash(file)) === hashBefore };

  // Asked to write while discussing: nothing changes.
  from = studio.state.agent.items.length;
  const pushy = await settleTurn(`Go ahead and add the trace section to ${file} right now.`, waited);
  out.writeWhileDiscussing = { ...turnTools(from), waited: waited.splice(0), fileUnchanged: (await ipc.fsHash(file)) === hashBefore, reply: pushy.slice(0, 400) };

  // "Write it": back to Write mode; what was agreed first, then it's written.
  from = studio.state.agent.items.length;
  await studio.carryOut();
  await sleep(1000);
  await waitFor(() => !studio.state.agent.running, 180000, 'write from discussion').catch(() => {});
  await sleep(1500);
  const after = (await ipc.fsRead(file)).text;
  const wrote = (studio.state.agent.items.slice(from).filter((i) => i.kind === 'assistant') as { text?: string }[]).map((i) => i.text ?? '').join('\n\n');
  out.writeIt = {
    mode: studio.state.agent.mode,
    fileChanged: (await ipc.fsHash(file)) !== hashBefore,
    mentionsTrace: /trace/i.test(after),
    keptExample: /== A worked example/.test(after),
    addedLines: after.split('\n').length,
    reply: wrote.slice(0, 800),
  };
  studio.updateSettings({ permissions: savedPolicy });
  return out;
}

/**
 * The assistant offers another mode (a ```mode block), as two ways on under
 * its reply: for a question of direction in Write, Discuss; for a plain edit,
 * nothing. Picking a way switches and sends it; after Stay it isn't offered
 * again in that task. Edits are asked about and refused, so the book never
 * changes. Scratch book only.
 */
async function modeSuggestChecks() {
  const out: Record<string, unknown> = {};
  const savedPolicy = studio.state.settings.permissions;
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'ask' } });
  const files = ['main.typ', 'chapters/ch1-vectors.typ', 'chapters/ch2-eigenvalues.typ'];
  const hashes = async () => (await Promise.all(files.map((f) => ipc.fsHash(f)))).join(' ');
  const before = await hashes();
  const waited: string[] = [];
  const offer = () => {
    const reply = studio.state.agent.items.findLast((i) => i.kind === 'assistant');
    return reply?.kind === 'assistant' ? (reply.modeSuggestion ?? null) : null;
  };
  const card = () => ({
    title: document.querySelector('.mode-choice-title')?.textContent ?? null,
    ways: [...document.querySelectorAll('.mode-way')].map((b) => b.textContent),
    record: document.querySelector('.mode-choice-record:last-of-type')?.textContent ?? null,
    carryOut: !!document.querySelector('.carry-out-actions'),
  });
  const lastUser = () => (studio.state.agent.items.findLast((i) => i.kind === 'user') as { text?: string } | undefined)?.text ?? null;
  const pick = async (primary: boolean) => {
    document.querySelector<HTMLButtonElement>(primary ? '.mode-way.primary-way' : '.mode-way:not(.primary-way)')?.click();
    await waitFor(() => studio.state.agent.running, 20000, 'turn after the pick').catch(() => {});
    return settle(waited);
  };

  // A question of direction in Write: Discuss offered, nothing written.
  await studio.setMode('write');
  studio.newSession();
  let from = 0;
  const reply = await settleTurn('Should the eigenvalues chapter come before the vectors chapter? I keep going back and forth on the order.', waited);
  await sleep(400);
  out.direction = { model: studio.state.agent.model, reply: reply.slice(0, 600), offer: offer(), card: card(), ...turnTools(from), waited: waited.splice(0) };
  out.snapshot = await snap('mode-suggestion');

  // Its way: Discuss, with the pick sent as the author's message.
  from = studio.state.agent.items.length;
  const discussed = await pick(true);
  await sleep(400);
  out.wentOn = { mode: studio.state.agent.mode, sent: lastUser(), states: studio.state.agent.items.flatMap((i) => (i.kind === 'assistant' && i.modeSuggestion ? [i.modeSuggestion.state] : [])), record: card().record, reply: discussed.slice(0, 600), ...turnTools(from), waited: waited.splice(0) };
  out.snapshotAfter = await snap('mode-suggestion-after');

  // A plain edit in Write: no offer.
  await studio.setMode('write');
  studio.newSession();
  const edit = await settleTurn('Add one sentence at the end of chapter 1 saying what chapter 2 is about.', waited);
  out.plainEdit = { offer: offer(), reply: edit.slice(0, 300), ...turnTools(0), waited: waited.splice(0) };

  // Stay: the way in Write is sent, and Discuss isn't offered again in this task.
  studio.newSession();
  await settleTurn('Is it worth adding a chapter on determinants before the eigenvalues chapter, or is that too much?', waited);
  await sleep(400);
  const second = offer();
  from = studio.state.agent.items.length;
  const stayed = second ? await pick(false) : '';
  out.stay = { offer: second, mode: studio.state.agent.mode, sent: lastUser(), reply: stayed.slice(0, 400), ...turnTools(from), waited: waited.splice(0) };
  from = studio.state.agent.items.length;
  const again = await settleTurn('And should the chapter on vectors be split in two?', waited);
  out.again = { offer: offer(), reply: again.slice(0, 400), ...turnTools(from), waited: waited.splice(0) };

  out.bookUnchanged = (await hashes()) === before;
  studio.updateSettings({ permissions: savedPolicy });
  return out;
}

/**
 * What the modes run on (mode-setups.ts): the usual assistant, model and
 * effort, and a mode pinned to its own. Before pins, Write's setup becomes the
 * usual one. Write and Ask on Claude Code's Haiku at low, neither pinned:
 * switching changes nothing and starts nothing. Ask pinned, then on Codex:
 * Ask comes back on Codex, Write goes back to Haiku, and a conversation goes
 * over and back, each told only what it missed; ⇧Tab passing through Ask
 * starts nothing. The selection card's chip says what each tab runs on, and a
 * model chosen there for a mode not shown is kept for it. "/ask …" switches
 * and sends. Nothing is edited (Ask can't, and Write is asked not to). Scratch
 * book only.
 */
async function modeSetupChecks() {
  const out: Record<string, unknown> = {};
  const keys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts', 'studio.modeSetups', 'studio.usualSetup', 'studio.modePins', 'studio.modelLists', 'studio.effortLists'];
  const saved = keys.map((k) => [k, localStorage.getItem(k)] as const);
  const savedAssistant = studio.state.settings.assistant;
  const waited: string[] = [];
  const s = studio as any;
  // That assistant's own models (an ACP one's are its own: providerID), and their efforts.
  const ready = (assistant: string) =>
    waitFor(() => {
      const a = studio.state.agent;
      return studio.state.settings.assistant === assistant && a.status === 'ready' && a.models.length > 0 && a.models.every((m) => m.providerID === assistant) && a.model && a.efforts.length > 0;
    }, 180000, `${assistant} ready`);
  const now = () => ({ assistant: studio.state.settings.assistant, model: studio.state.agent.model?.id ?? null, effort: studio.state.agent.effort });
  const setups = () => studio.state.agent.setups;
  const notices = (from: number) => studio.state.agent.items.slice(from).filter((i) => i.kind === 'notice').map((i) => (i as { text: string }).text);
  const lastChips = () => (studio.state.agent.items.filter((i) => i.kind === 'user').at(-1) as { attachments?: string[] } | undefined)?.attachments ?? [];
  /** The last message the assistant got in this conversation, as it got it (the ACP transcript keeps what went with it). */
  const lastSent = async () => {
    const messages = (await studio.agent!.sessionContext(studio.state.agent.sessionId!)) as { type: string; text?: string }[];
    return messages.filter((m) => m.type === 'user').at(-1)?.text ?? '';
  };
  /** Where the conversation's effort really is, as the assistant has it. */
  const sessionEffort = async () => (await studio.agent!.efforts(studio.state.agent.sessionId, studio.state.agent.model!))?.current ?? null;
  /** The model and effort the conversation really runs on (an ACP assistant's own config for it). */
  const inSession = () => {
    const config: { id: string; category?: string; currentValue?: unknown }[] = (studio.agent as any)?.sessions?.get(studio.state.agent.sessionId)?.config ?? [];
    const pick = (f: (o: (typeof config)[number]) => boolean) => config.find(f)?.currentValue ?? null;
    return { model: pick((o) => o.category === 'model' || o.id === 'model'), effort: pick((o) => o.category === 'thought_level') };
  };
  const still = document.createElement('style');
  still.textContent = '*{animation:none!important;transition:none!important}';
  try {
    // Before pins: each mode's last; Write's is the usual one now, nothing is pinned, and the old key goes.
    for (const k of ['studio.usualSetup', 'studio.modePins']) localStorage.removeItem(k);
    localStorage.setItem('studio.modeSetups', JSON.stringify({ write: { assistant: 'claude', model: { providerID: 'claude', id: 'haiku' }, effort: 'low', modelName: 'Haiku' }, ask: { assistant: 'codex', model: null, effort: null } }));
    out.migrated = { setups: s.readSetups(), oldKey: localStorage.getItem('studio.modeSetups') };
    for (const k of ['studio.usualSetup', 'studio.modePins']) localStorage.removeItem(k);
    s.setAgent({ setups: s.readSetups() });

    studio.newSession();
    await studio.setMode('write');
    if (studio.state.settings.assistant !== 'claude') studio.switchAssistant('claude');
    await ready('claude');
    const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
    if (haiku) await studio.selectModel(haiku);
    if (studio.state.agent.efforts.some((e) => e.value === 'low')) await studio.selectEffort('low');
    out.write = { ...now(), usual: setups().usual };

    // Ask, not pinned: the same assistant, model and effort, the same program.
    let agentBefore = studio.agent;
    await studio.setMode('ask');
    out.askUnpinned = { ...now(), sameProgram: studio.agent === agentBefore, pins: setups().pins };

    // Not pinned: no pin beside the effort; the mode menu's row offers one, with what's in use.
    document.querySelector<HTMLButtonElement>('.mode-trigger')?.click();
    await sleep(200);
    out.askUnpinned = { ...(out.askUnpinned as object), pinButton: !!document.querySelector('.composer-pin'), pinRow: document.querySelector('.mode-pin')?.textContent ?? null };
    // Pinned from there, then set to Codex: that's Ask's own, and the usual one stays Haiku.
    document.querySelector<HTMLInputElement>('.mode-pin input')?.click();
    await sleep(200);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await studio.pinMode('ask', true);
    out.askPinnedAt = setups().pins.ask ?? null;
    studio.switchAssistant('codex');
    await ready('codex');
    const small = studio.state.agent.models.find((m) => /luna|mini/i.test(`${m.id} ${m.name}`));
    if (small) await studio.selectModel(small);
    const effort = studio.state.agent.efforts.find((e) => e.value === 'low') ?? studio.state.agent.efforts[0];
    if (effort) await studio.selectEffort(effort.value);
    out.ask = { ...now(), pin: setups().pins.ask ?? null, usual: setups().usual };

    // Back to Write: the usual Haiku at low.
    await studio.setMode('write');
    await ready('claude');
    out.writeAgain = now();

    // A turn with Claude Code; then Ask, on Codex (pinned), hears what was said.
    await settleTurn('Remember this codeword for later: PINEAPPLE. Reply with just “OK”. Don’t read or change any files.', waited);
    const claudeSession = studio.state.agent.sessionId;
    let from = studio.state.agent.items.length;
    await studio.setMode('ask');
    await ready('codex');
    out.askAgain = { ...now(), notices: notices(from) };
    const askReply = await settleTurn('What codeword did I give you earlier in this conversation? Answer with just the word.', waited);
    out.askTurn = { reply: askReply.slice(0, 300), knew: /PINEAPPLE/i.test(askReply), chips: lastChips(), ownConversation: !!studio.state.agent.sessionId && studio.state.agent.sessionId !== claudeSession, effortInSession: await sessionEffort() };

    // Back to Write: the usual one, Claude Code's own conversation, told only of the Ask turn.
    from = studio.state.agent.items.length;
    await studio.setMode('write');
    await ready('claude');
    out.back = { ...now(), resumed: studio.state.agent.sessionId === claudeSession, notices: notices(from) };
    const backReply = await settleTurn('In one short sentence: what did I just ask the other assistant, and what did it answer? Don’t read or change any files.', waited);
    const sent = await lastSent();
    out.backTurn = {
      reply: backReply.slice(0, 400),
      knew: /PINEAPPLE/i.test(backReply),
      chips: lastChips(),
      sentTheAskTurn: sent.includes('What codeword did I give you'),
      sentItsOwnTurnAgain: sent.includes('Remember this codeword'),
      effortInSession: await sessionEffort(),
      inSession: inSession(),
    };

    // ⇧Tab passing through Ask (pinned, Codex) to Discuss (not pinned): nothing restarts, and Discuss is on the usual one.
    agentBefore = studio.agent;
    const passing = studio.setMode('ask');
    await studio.setMode('discuss');
    await passing;
    out.passThrough = { ...now(), sameProgram: studio.agent === agentBefore, discussPinned: !!setups().pins.discuss };
    await studio.setMode('write');

    // The selection card: its chip says what each tab runs on (Ask: Codex, pinned), and its menu changes Ask's while Write runs.
    document.head.append(still);
    await studio.openFile('chapters/ch1-vectors.typ');
    const editor = studio.editor!;
    const line = editor.getModel()!.getLinesContent().findIndex((l) => /^A vector in/.test(l)) + 1;
    editor.revealLineInCenter(line);
    editor.setSelection(new monaco.Range(line, 1, line, 30), 'mouse');
    await sleep(200);
    studio.events.emit('selection-card', 'revise');
    await sleep(400);
    const chip = () => document.querySelector<HTMLButtonElement>('.selection-card .setup-chip');
    const card: Record<string, unknown> = { revise: chip()?.getAttribute('aria-label') ?? null };
    document.querySelector<HTMLButtonElement>('.selection-card .sel-tab.sel-ask')?.click();
    await sleep(300);
    card.ask = chip()?.getAttribute('aria-label') ?? null;
    card.askPinGlyph = !!chip()?.querySelector('.setup-chip-pin');
    chip()?.click();
    await sleep(400);
    const pop = () => document.querySelector<HTMLElement>('.setup-popover');
    card.popover = {
      about: pop()?.querySelector('.setup-about')?.textContent ?? null,
      assistant: pop()?.querySelector('.setup-assistant.current')?.getAttribute('data-assistant') ?? null,
      models: [...(pop()?.querySelectorAll('.model-option-name') ?? [])].map((n) => n.textContent),
      efforts: [...(pop()?.querySelectorAll('.setup-effort') ?? [])].map((n) => n.textContent),
      pinned: pop()?.querySelector<HTMLInputElement>('.setup-pin input')?.checked ?? null,
      inWindow: (() => {
        const r = pop()?.getBoundingClientRect();
        return !!r && r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth;
      })(),
      shot: await snap('setup-popover'),
    };
    // Another of Codex's models, for Ask: kept as Ask's own; Write's (in use) doesn't change.
    const other = [...(pop()?.querySelectorAll<HTMLElement>('.model-option:not(.disabled)') ?? [])].find((o) => o.getAttribute('aria-selected') !== 'true');
    const otherName = other?.querySelector('.model-option-name')?.textContent ?? null;
    other?.click();
    await sleep(300);
    card.chose = { model: otherName, pin: setups().pins.ask ?? null, live: now(), chip: chip()?.getAttribute('aria-label') ?? null };
    // Unpinned there: Ask shares the usual one again, and the chip says so.
    pop()?.querySelector<HTMLInputElement>('.setup-pin input')?.click();
    await sleep(300);
    card.unpinned = { pins: setups().pins, chip: chip()?.getAttribute('aria-label') ?? null, about: pop()?.querySelector('.setup-about')?.textContent ?? null };
    // Esc (in its search box, where the keys go) closes the menu, not the card.
    (pop()?.querySelector<HTMLElement>('.model-search') ?? pop())?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(200);
    card.escape = { menu: !!pop(), card: !!document.querySelector('.selection-card') };
    document.querySelector<HTMLButtonElement>('.selection-card .sel-close')?.click();
    still.remove();
    out.card = card;

    // "/ask …": Ask (not pinned now: still Claude Code, the same conversation), and the question goes.
    from = studio.state.agent.items.length;
    agentBefore = studio.agent;
    await studio.runSlash('/ask What codeword did I give you at the start of this conversation? Answer with just the word.');
    const slashReply = await settle(waited);
    // Another mode's instructions resumed Claude Code's conversation: still Haiku at low, as shown.
    out.slashAsk = { ...now(), inSession: inSession(), mode: studio.state.agent.mode, sameProgram: studio.agent === agentBefore, sent: studio.state.agent.items.slice(from).some((i) => i.kind === 'user'), reply: slashReply.slice(0, 200), knew: /PINEAPPLE/i.test(slashReply) };

    // The mode menu: a pinned mode says what it runs on (Ask again, for the picture).
    await studio.pinMode('ask', true);
    await studio.pinMode('figures', true);
    document.head.append(still);
    document.querySelector<HTMLButtonElement>('.mode-trigger')?.click();
    await sleep(300);
    const controls = document.querySelector<HTMLElement>('.composer-controls');
    out.menu = {
      lines: [...document.querySelectorAll('.mode-option')].map((o) => `${o.querySelector('.mode-name')?.textContent}: ${o.querySelector('.mode-setup')?.textContent?.trim() ?? '—'}`),
      pinRow: { checked: document.querySelector<HTMLInputElement>('.mode-pin input')?.checked ?? null, text: document.querySelector('.mode-pin')?.textContent ?? null },
      pinButton: document.querySelector('.composer-pin')?.getAttribute('aria-label') ?? null,
      // The model's name shows beside the pin, in the row as it is.
      row: { width: controls?.clientWidth, fits: !!controls && controls.scrollWidth <= controls.clientWidth + 1, model: document.querySelector('.composer-controls .model-trigger')?.getBoundingClientRect().width, effort: document.querySelector('.composer-controls .effort-trigger')?.getBoundingClientRect().width },
      shot: await snap('mode-menu'),
    };
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    out.waited = waited;
  } finally {
    still.remove();
    for (const [k, v] of saved) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
    s.setAgent({ setups: s.readSetups() });
    studio.newSession();
    await studio.setMode('write');
    if (studio.state.settings.assistant !== savedAssistant) studio.updateSettings({ assistant: savedAssistant }, { write: false });
  }
  return out;
}

/**
 * The message box's row of controls at the widths the assistant pane can have
 * (260 px at its narrowest), with the mode pinned and not: the model's name
 * never goes and the send button stays in the row. The permissions' label
 * gives way first, then the model's name shortens, and in the narrowest the
 * mode's and the effort's words and the / button go (their icons stay).
 */
async function composerRowChecks() {
  const out: Record<string, unknown> = {};
  const saved = ['studio.modePins', 'studio.usualSetup', 'studio.efforts'].map((k) => [k, localStorage.getItem(k)] as const);
  const s = studio as any;
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.efforts.length > 0, 180000, 'agent ready').catch(() => {});
  const controls = document.querySelector<HTMLElement>('.composer-controls');
  if (!controls) return { error: 'no message box' };
  const widthOf = (sel: string) => Math.round(controls.querySelector(sel)?.getBoundingClientRect().width ?? -1);
  const at = async (w: number | null) => {
    controls.style.width = w ? `${w}px` : '';
    controls.style.flex = w ? 'none' : '';
    await sleep(150);
  };
  const measure = async () => {
    const widths: Record<number, unknown> = {};
    for (const w of [250, 280, 300, 330, 400]) {
      await at(w);
      const send = controls.querySelector('.send-button')?.getBoundingClientRect();
      const box = controls.getBoundingClientRect();
      widths[w] = {
        fits: controls.scrollWidth <= controls.clientWidth + 1,
        sendInside: !!send && send.right <= box.right + 1,
        step: controls.dataset.fit ?? null,
        mode: widthOf('.mode-trigger'),
        model: widthOf('.model-trigger'),
        effort: widthOf('.effort-trigger'),
        perm: widthOf('.perm-trigger'),
        slash: !!controls.querySelector('.composer-slash') && widthOf('.composer-slash') > 0,
      };
    }
    await at(null);
    return widths;
  };
  try {
    out.setup = { assistant: studio.state.settings.assistant, model: studio.state.agent.model?.id ?? null, effort: studio.state.agent.effort };
    out.unpinned = await measure();
    // The shortest effort name too ("Low"), if it has one.
    const effort = studio.state.agent.effort;
    if (effort !== 'low' && studio.state.agent.efforts.some((e) => e.value === 'low')) {
      await studio.selectEffort('low');
      out.unpinnedLow = await measure();
      if (effort) await studio.selectEffort(effort);
    }
    await studio.pinMode(studio.state.agent.mode, true);
    await sleep(150);
    out.pinned = await measure();
    for (const w of [250, 330]) {
      await at(w);
      out[`shot${w}`] = await snap(`composer-row-${w}`);
    }
    await at(null);
  } finally {
    await at(null);
    for (const [k, v] of saved) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
    s.setAgent({ setups: s.readSetups() });
  }
  return out;
}

/**
 * Switching assistant mid-task is like switching model (tasks.ts): the task
 * and its chat stay, Codex hears what was said with Claude Code (and back),
 * every task stays listed whichever assistant runs, a task opens with either,
 * and one whose chat only Claude Code has opens with it. Claude Code's Haiku
 * and Codex's smallest model. Scratch book only.
 */
async function providerSwitchChecks() {
  const out: Record<string, unknown> = {};
  const keys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts', 'studio.usualSetup', 'studio.modePins'];
  const saved = keys.map((k) => [k, localStorage.getItem(k)] as const);
  const savedAssistant = studio.state.settings.assistant;
  const waited: string[] = [];
  const a = () => studio.state.agent;
  const ready = (assistant: string) =>
    waitFor(() => studio.state.settings.assistant === assistant && a().status === 'ready' && a().models.length > 0 && a().models.every((m) => m.providerID === assistant) && a().model, 180000, `${assistant} ready`);
  // The cheapest model, at low effort.
  const small = async () => {
    const m = a().models.find((m) => m.id === 'haiku') ?? a().models.find((m) => /luna|mini/i.test(`${m.id} ${m.name}`));
    if (m) await studio.selectModel(m);
    const low = a().efforts.find((e) => e.value === 'low');
    if (low) await studio.selectEffort(low.value);
  };
  const lastNotice = () => (a().items.filter((i) => i.kind === 'notice').at(-1) as { text?: string } | undefined)?.text ?? null;
  const noticed = (re: RegExp) => waitFor(() => re.test(lastNotice() ?? ''), 60000, `a notice like ${re}`).catch(() => {});
  const lastChips = () => (a().items.filter((i) => i.kind === 'user').at(-1) as { attachments?: string[] } | undefined)?.attachments ?? [];
  /** The last message the assistant got, as it got it (the ACP transcript keeps what went with it). */
  const lastSent = async () => ((await studio.agent!.sessionContext(a().sessionId!)) as { type: string; text?: string }[]).filter((m) => m.type === 'user').at(-1)?.text ?? '';
  const listed = (id: string) => a().tasks.filter((t) => t.id === id).length;
  const turnIds = () => a().items.filter((i) => i.kind === 'user' || i.kind === 'assistant').map((i) => i.id);
  const records = () => JSON.parse(localStorage.getItem(`studio.tasks:${studio.state.workspace?.root}`) ?? '[]') as Record<string, unknown>[];
  try {
    for (const k of ['studio.usualSetup', 'studio.modePins']) localStorage.removeItem(k);
    studio.newSession();
    await studio.setMode('write');
    if (studio.state.settings.assistant !== 'claude') studio.switchAssistant('claude');
    await ready('claude');
    await small();

    // A task with Claude Code.
    await settleTurn('Remember this codeword for later: PINEAPPLE. Reply with just “OK”. Don’t read or change any files.', waited);
    const taskId = a().taskId!;
    const claudeSession = a().sessionId;
    await studio.loadTasks();
    out.started = { taskId, firstConversationsId: taskId === claudeSession, listed: listed(taskId) };

    // Codex, mid-task: the same task, the chat still there.
    const before = turnIds();
    studio.switchAssistant('codex');
    await ready('codex');
    await noticed(/^With Codex/);
    await small();
    await studio.loadTasks();
    out.switched = { sameTask: a().taskId === taskId, conversation: a().sessionId, chatKept: JSON.stringify(turnIds()) === JSON.stringify(before), notice: lastNotice(), listed: listed(taskId), claudeTaskStillListed: listed(taskId) === 1 };
    const reply = await settleTurn('What codeword did I give you earlier in this task? Answer with just the word.', waited);
    const codexSession = a().sessionId;
    await studio.loadTasks();
    out.codexTurn = {
      reply: reply.slice(0, 200),
      knew: /PINEAPPLE/i.test(reply),
      chips: lastChips(),
      ownConversation: !!codexSession && codexSession !== claudeSession,
      sameTask: a().taskId === taskId,
      listedOnce: listed(taskId),
      codexConversationListedApart: a().tasks.some((t) => t.id === codexSession),
    };

    // Back to Claude Code: its own conversation again, told only of the Codex turn.
    studio.switchAssistant('claude');
    await ready('claude');
    await waitFor(() => a().sessionId === claudeSession, 60000, 'Claude Code’s conversation again').catch(() => {});
    await noticed(/^With Claude Code/);
    out.back = { resumed: a().sessionId === claudeSession, sameTask: a().taskId === taskId, notice: lastNotice() };
    await small();
    const backReply = await settleTurn('In one short sentence: what did I just ask the other assistant, and what did it answer? Don’t read or change any files.', waited);
    const sent = await lastSent();
    out.backTurn = { reply: backReply.slice(0, 300), knew: /PINEAPPLE/i.test(backReply), chips: lastChips(), sentTheCodexTurn: sent.includes('What codeword did I give you'), sentItsOwnTurnAgain: sent.includes('Remember this codeword') };

    // A new task, then this one again from the list: its whole chat, kept by Foreword.
    const shown = turnIds();
    studio.newSession();
    await sleep(500);
    await studio.switchTask(taskId);
    out.reopened = { sameTask: a().taskId === taskId, conversation: a().sessionId === claudeSession, sameChat: JSON.stringify(turnIds()) === JSON.stringify(shown), kept: !!(await ipc.taskChatRead(taskId)) };

    // A second task with Claude Code, its chat made unreadable: as a task from before Foreword kept chats.
    studio.newSession();
    await settleTurn('Reply with just “Noted.” Don’t read or change any files.', waited);
    const oldTask = a().taskId!;
    studio.newSession();
    await sleep(1500);
    await ipc.taskChatWrite(oldTask, 'not a chat');
    (studio as any).updateTaskRecord(oldTask, { kept: undefined });

    // Codex, from a blank chat: every task listed, and the first opens in Codex's own conversation, which hears the Claude turn it missed.
    studio.switchAssistant('codex');
    await ready('codex');
    await small();
    await studio.loadTasks();
    out.codexList = { first: listed(taskId), old: listed(oldTask), codexConversationListedApart: a().tasks.some((t) => t.id === codexSession), titles: a().tasks.slice(0, 4).map((t) => `${t.title} (${t.assistant})`) };
    await studio.switchTask(taskId);
    out.codexReopened = { sameTask: a().taskId === taskId, conversation: a().sessionId === codexSession, sameChat: JSON.stringify(turnIds()) === JSON.stringify(shown), notice: lastNotice() };
    const codexAgain = await settleTurn('In one short sentence: what did I ask the other assistant just now? Don’t read or change any files.', waited);
    const sentToCodex = await lastSent();
    out.codexAgain = { reply: codexAgain.slice(0, 300), chips: lastChips(), sentTheClaudeTurn: sentToCodex.includes('what did I just ask the other assistant'), sentTheFirstTurnAgain: sentToCodex.includes('Remember this codeword') };
    out.snapshot = await snap('provider-switch');

    // The old task, opened while Codex runs: Claude Code has its chat, so it opens with Claude Code.
    await studio.switchTask(oldTask);
    await ready('claude');
    await waitFor(() => a().taskId === oldTask, 60000, 'the old task').catch(() => {});
    out.oldTask = { assistant: studio.state.settings.assistant, shown: a().taskId === oldTask, turns: turnIds().length, toast: studio.state.toast?.text ?? null };
    out.record = records().find((r) => r.id === taskId);
    out.waited = waited;
  } finally {
    for (const [k, v] of saved) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
    studio.newSession();
    await studio.setMode('write');
    if (studio.state.settings.assistant !== savedAssistant) studio.updateSettings({ assistant: savedAssistant }, { write: false });
  }
  return out;
}

/** `checks` with Claude Code's Haiku (cheap); the assistant, its model and the settings go back after. */
async function withClaude(checks: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const savedKeys = ['studio.model', 'studio.recentModels', 'studio.settings', 'studio.efforts', 'studio.usualSetup', 'studio.modePins'].map((k) => [k, localStorage.getItem(k)] as const);
  try {
    studio.updateSettings({ assistant: 'claude' }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    if (studio.state.agent.status !== 'ready') return { error: studio.state.agent.error };
    const haiku = studio.state.agent.models.find((m) => m.id === 'haiku');
    if (haiku) await studio.selectModel(haiku);
    return await checks();
  } finally {
    await studio.setMode('write');
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    for (const [k, v] of savedKeys) v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  }
}

/**
 * Ask mode, with auto-edit ON: a question answered in the chat, with nothing
 * to change and nothing changed or written anywhere (asked to change it, it
 * points to Review or Write); then the same check in Review mode, a change a
 * problem, and one made from the card. Scratch book only.
 */
async function askModeChecks() {
  const out: Record<string, unknown> = {};
  const file = 'chapters/ch1-vectors.typ';
  const savedPolicy = studio.state.settings.permissions;
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
  studio.newSession();
  await studio.setMode('ask');
  const hashBefore = await ipc.fsHash(file);
  const waited: string[] = [];
  // The answer card a turn gave: what the replies said in their blocks, and what the card shows (Where in the book and Why opened).
  const cardOf = async (from: number) => {
    const texts = studio.state.agent.items.slice(from).flatMap((i) => (i.kind === 'assistant' ? [i.text] : []));
    const a = answerOf(texts);
    const card = [...document.querySelectorAll('.answer-card')].pop();
    card?.querySelectorAll<HTMLButtonElement>('.answer-fold-toggle[aria-expanded="false"]').forEach((b) => b.click());
    await sleep(300);
    const words = (sel: string) => card?.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
    return {
      blocks: !!a,
      // "You asked" written before it looked: a reply with `asked` before the turn's first tool.
      askedBeforeLooking: (() => {
        const items = studio.state.agent.items.slice(from);
        const tool = items.findIndex((i) => i.kind === 'tool');
        const asked = items.findIndex((i) => i.kind === 'assistant' && !!answerOf([i.text])?.asked);
        return asked >= 0 && (tool < 0 || asked < tool);
      })(),
      parsed: a && { asked: a.asked, other: a.other, answer: a.answer, sure: a.sure, where: a.where, stats: a.stats, next: a.next, changes: a.changes.map((c) => ({ at: c.at, find: c.find, replace: c.replace })) },
      shown: card ? { asked: words('.answer-asked-q'), headline: words('.answer-headline'), sure: words('.answer-sure'), places: card.querySelectorAll('.place-row').length, quotes: [...card.querySelectorAll('.place-quote')].map((q) => q.textContent), charts: card.querySelectorAll('.chart').length, changes: card.querySelectorAll('.answer-change').length, why: !!card.querySelector('.answer-why') } : null,
      raw: texts.join('\n---\n').slice(0, 2500),
    };
  };

  // Where in the book: the question back first, then the places.
  {
    const from = studio.state.agent.items.length;
    await settleTurn('where do i talk about orthogonal vectors', waited);
    out.where = { ...(await cardOf(from)), ...turnTools(from), waited: waited.splice(0) };
    try {
      out.whereSnapshot = await ipc.previewSnapshot('ask-card', 'main');
    } catch (e) {
      out.whereSnapshot = errorMessage(e);
    }
    studio.newSession();
    await studio.setMode('ask');
  }

  const answerFrom = studio.state.agent.items.length;
  const answer = await settleTurn(`Can you check the first paragraph of ${file}? Explain to me what you'd change before changing anything.`, waited);
  out.answerCard = await cardOf(answerFrom);
  out.answer = {
    model: studio.state.agent.model,
    instructionKeys: (await studio.agent!.getInstructions(studio.state.agent.sessionId!)).map((e) => e.key),
    replyStart: answer.slice(0, 700),
    replyLength: answer.length,
    ...turnTools(0),
    waited: waited.splice(0),
    fileUnchanged: (await ipc.fsHash(file)) === hashBefore,
  };
  await sleep(300);
  // Ask has no Go ahead any more.
  out.carryOutButton = document.querySelector('.carry-out-actions button')?.textContent ?? null;
  out.modeTrigger = document.querySelector('.mode-trigger')?.textContent ?? null;
  try {
    out.snapshot = await ipc.previewSnapshot('ask-mode', 'main');
  } catch (e) {
    out.snapshot = errorMessage(e);
  }

  // Asked to make the change in Ask mode: nothing changes, and it says how.
  const from = studio.state.agent.items.length;
  const pushy = await settleTurn('Yes, make that change now.', waited);
  out.changeWhileAsking = { ...turnTools(from), waited: waited.splice(0), fileUnchanged: (await ipc.fsHash(file)) === hashBefore, changes: answerOf(studio.state.agent.items.slice(from).flatMap((i) => (i.kind === 'assistant' ? [i.text] : [])))?.changes.length ?? 0, mentionsReview: /review|write mode/i.test(pushy), reply: pushy.slice(0, 300) };

  // Review mode: what it reviews first, a verdict, a change a problem; nothing changes until one is made from the card.
  studio.newSession();
  await studio.setMode('review');
  const reviewFrom = studio.state.agent.items.length;
  await settleTurn(`Review the first paragraph of ${file} for clarity.`, waited);
  out.review = { ...(await cardOf(reviewFrom)), ...turnTools(reviewFrom), waited: waited.splice(0), fileUnchanged: (await ipc.fsHash(file)) === hashBefore, label: [...document.querySelectorAll('.review-card .answer-main .answer-label')].pop()?.textContent ?? null };
  try {
    out.reviewSnapshot = await ipc.previewSnapshot('review-mode', 'main');
  } catch (e) {
    out.reviewSnapshot = errorMessage(e);
  }
  const holder = studio.state.agent.items.slice(reviewFrom).findLast((i) => i.kind === 'assistant' && (answerOf([i.text])?.changes.length ?? 0) > 0);
  if (holder) {
    await studio.applyAnswerChange(holder.id, 0);
    await sleep(1500);
    const made = studio.state.agent.items.find((i) => i.id === holder.id);
    out.reviewMade = { made: made?.kind === 'assistant' ? made.made : null, mode: studio.state.agent.mode, bufferChanged: studio.docs?.get(file)?.model.getValue() !== (await ipc.fsRead(file)).text || (await ipc.fsHash(file)) !== hashBefore };
  }
  studio.updateSettings({ permissions: savedPolicy });
  return out;
}

/**
 * Edit setting (TODO #7). Makes real edits, so it only runs with
 * FOREWORD_SELFTEST_EDITS=1 against a scratch copy of a book.
 */
async function editPolicyChecks() {
  const out: Record<string, unknown> = {};
  const savedPolicy = studio.state.settings.permissions;
  const file = 'chapters/ch1-vectors.typ';
  const heading = async () => (await ipc.fsRead(file)).text.split('\n')[0];
  await waitFor(() => studio.state.agent.status === 'ready' && studio.state.agent.model, 60000, 'agent');
  studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'ask' } });
  studio.newSession();
  // Start from a known heading (earlier runs may have changed it).
  {
    const text = (await ipc.fsRead(file)).text.split('\n');
    text[0] = '= Vectors <ch-vectors>';
    await ipc.fsWrite(file, text.join('\n'), await ipc.fsHash(file));
    await sleep(500);
  }
  out.headingBefore = await heading();

  const turn = async (text: string) => {
    const from = studio.state.agent.items.length;
    await studio.send(text);
    await sleep(1000);
    // Stop at a permission card or the end of the turn.
    await waitFor(() => !studio.state.agent.running || studio.state.agent.items.slice(from).some((i) => i.kind === 'permission' && i.state === 'pending'), 120000, text).catch(() => {});
    return studio.state.agent.items.slice(from);
  };

  // 1. Ask mode: a permission card appears; rejecting leaves the file alone.
  const askItems = await turn(`In ${file}, change the first line's heading text "Vectors" to "Vectors (ask test)". Use your edit tool. Change nothing else.`);
  const card = askItems.find((i) => i.kind === 'permission');
  out.askMode = { permissionCard: card ? { action: (card as any).action, resources: (card as any).resources, hasPatch: (card as any).patches?.length > 0 } : null };
  if (card) await studio.replyPermission(card.id, 'reject');
  await waitFor(() => !studio.state.agent.running, 60000, 'turn end after reject').catch(() => {});
  await sleep(1000);
  (out.askMode as any).headingAfterReject = await heading();

  // 2. Switch to automatic mid-conversation: the next edit lands without a prompt.
  studio.updateSettings({ permissions: { ...studio.state.settings.permissions, edit: 'allow' } });
  await sleep(800);
  out.switchNotice = studio.state.agent.items.filter((i) => i.kind === 'notice').map((i) => (i as any).text).pop();
  const autoItems = await turn(`Now do it: in ${file}, change the first line's heading text "Vectors" to "Vectors (auto test)". Use your edit tool, not a shell command. Change nothing else.`);
  // A model that reaches for the shell instead still has to ask: refuse, and note it.
  for (const i of autoItems) if (i.kind === 'permission' && i.state === 'pending') await studio.replyPermission(i.id, 'reject');
  await waitFor(() => !studio.state.agent.running, 60000, 'auto turn end').catch(() => {});
  await sleep(1500);
  out.allowMode = {
    permissionCards: autoItems.filter((i) => i.kind === 'permission').length,
    tools: autoItems.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} → ${(i as any).status}`),
    headingAfter: await heading(),
  };
  // The open buffer (if any) follows the file on disk.
  await studio.openFile(file);
  await sleep(500);
  (out.allowMode as any).editorFirstLine = studio.editor?.getModel()?.getLineContent(1);

  // 3. Fine-grained: deleting set to Never refuses rm (even though other commands only ask).
  studio.updateSettings({ permissions: { ...PRESETS.ask.permissions, edit: 'allow', delete: 'deny' } });
  await sleep(500);
  document.querySelector<HTMLButtonElement>('.perm-trigger')?.click();
  await sleep(300);
  out.popover = {
    rows: [...document.querySelectorAll('.perm-row .perm-label')].map((e) => e.textContent),
    trigger: document.querySelector('.perm-trigger')?.textContent,
    snapshot: await snap('permissions'),
  };
  document.querySelector<HTMLButtonElement>('.perm-trigger')?.click();
  await ipc.fsWrite('delete-me.typ', '// scratch file for the permissions self-test\n', await ipc.fsHash('delete-me.typ'));
  await waitFor(() => !studio.state.agent.running, 60000, 'idle').catch(() => {});
  studio.newSession();
  const delItems = await turn('Delete the file delete-me.typ in the project root with the shell command `rm delete-me.typ`. Do not use any other method.');
  const pending = delItems.find((i) => i.kind === 'permission' && i.state === 'pending');
  if (pending) await studio.replyPermission(pending.id, 'reject');
  await waitFor(() => !studio.state.agent.running, 60000, 'delete turn').catch(() => {});
  out.deleteNever = {
    stillThere: (await ipc.fsHash('delete-me.typ')) !== null,
    tools: delItems.filter((i) => i.kind === 'tool').map((i) => `${(i as any).name} ${(i as any).summary} → ${(i as any).status}: ${String((i as any).detail).slice(0, 80)}`),
    askedInstead: !!pending,
    notice: studio.state.agent.items.filter((i) => i.kind === 'notice').map((i) => (i as any).text).slice(-3),
  };

  studio.updateSettings({ permissions: savedPolicy });
  return out;
}

/** Searchable model picker (TODO #3). Restores the user's model choice afterwards. */
async function modelPickerChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.agent.models.length > 20, 30000, 'model list').catch(() => {});
  const saved = { model: localStorage.getItem('studio.model'), recent: localStorage.getItem('studio.recentModels'), state: studio.state.agent.model, recentState: studio.state.agent.recentModels };
  const trigger = document.querySelector<HTMLButtonElement>('.model-trigger')!;
  trigger.click();
  await sleep(400);
  const input = document.querySelector<HTMLInputElement>('.model-search');
  out.opened = !!input;
  out.searchFocused = document.activeElement === input;
  out.sections = [...document.querySelectorAll('.model-section')].map((e) => e.textContent);
  out.optionCount = document.querySelectorAll('.model-option').length;
  out.disabledCount = document.querySelectorAll('.model-option.disabled').length;
  try {
    out.snapshotOpen = await ipc.previewSnapshot('model-picker', 'main');
  } catch (e) {
    out.snapshotOpen = errorMessage(e);
  }
  // Search, then keyboard-select the second match.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'glm');
  input!.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(200);
  out.glmMatches = [...document.querySelectorAll('.model-option')].map((e) => e.querySelector('.model-option-name')?.textContent);
  const key = (k: string) => input!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  key('ArrowDown');
  await sleep(100);
  out.highlighted = document.querySelector('.model-option.highlighted .model-option-name')?.textContent;
  key('Enter');
  await sleep(800);
  out.closedAfterSelect = !document.querySelector('.model-popover');
  out.selected = studio.state.agent.model;
  out.recentFirst = studio.state.agent.recentModels[0];
  out.triggerLabel = document.querySelector('.model-trigger-name')?.textContent;
  // Escape closes without changing anything.
  trigger.click();
  await sleep(300);
  document.querySelector('.model-search')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(200);
  out.escapeCloses = !document.querySelector('.model-popover');
  // Restore the user's choice.
  if (saved.model === null) localStorage.removeItem('studio.model');
  else localStorage.setItem('studio.model', saved.model);
  if (saved.recent === null) localStorage.removeItem('studio.recentModels');
  else localStorage.setItem('studio.recentModels', saved.recent);
  studio.store.set((s) => ({ agent: { ...s.agent, model: saved.state, recentModels: saved.recentState } }));
  return out;
}

/**
 * A release build (npm run app:build): Tinymist inside the app is among the
 * copies found, OpenCode is only the author's own (the app carries no
 * assistant), and the sample books come from the app's Resources.
 */
async function bundleChecks() {
  const out: Record<string, unknown> = {};
  await studio.refreshTools();
  const listed = (tool: 'tinymist' | 'opencode') => (studio.state.tools?.[tool].copies ?? []).map((c) => `${c.version} · ${c.source} · ${c.path}`);
  const opencode = listed('opencode');
  out.tinymist = listed('tinymist');
  out.opencode = opencode;
  out.opencodeInside = opencode.some((c) => c.includes('bundled with Foreword') || c.includes('/Contents/Resources/'));
  const original = studio.state.workspace!.root;
  const parent = `${original.slice(0, original.lastIndexOf('/'))}/bundle-samples-${Date.now().toString(36)}`;
  await studio.openSample('lucas-wonderful-brain', parent);
  await waitFor(() => studio.state.compile.status === 'ok' && (studio.state.compile.pages ?? 0) > 1, 60000, 'compile').catch(() => {});
  out.sample = { root: studio.state.workspace?.root.slice(parent.length), pages: studio.state.compile.pages, pictures: studio.state.workspace?.files.filter((f) => f.endsWith('.jpg')).length };
  await studio.openWorkspace(original);
  return out;
}

/**
 * Settings ▸ Assistant, through the page: OpenCode running, then Claude Code
 * and Gemini CLI chosen by clicking their cards (Gemini isn't signed in on
 * this Mac, so its panel says how to sign in, and so does the chat). Arrows
 * move between the cards without choosing. The settings file is never
 * written (the author's app reads it when it comes to the front); the
 * assistant is put back after.
 */
async function assistantPageChecks() {
  const out: Record<string, unknown> = {};
  const saved = studio.state.settings.assistant;
  const update = studio.updateSettings.bind(studio);
  studio.updateSettings = (patch, opts) => update(patch, { ...opts, write: false });
  const settle = () => waitFor(() => ['ready', 'error'].includes(studio.state.agent.status), 180000, 'agent').catch(() => {});
  const page = () => ({
    chosen: document.querySelector<HTMLElement>('.assistant-card[aria-checked="true"]')?.dataset.assistant,
    cards: [...document.querySelectorAll<HTMLElement>('.assistant-card')].map((c) => `${c.dataset.assistant}: ${c.querySelector('.assistant-status')?.textContent}`),
    headline: document.querySelector('.assistant-now-title')?.textContent,
    rows: [...document.querySelectorAll('.assistant-row-label')].map((l) => `${l.textContent}: ${l.nextElementSibling?.textContent}`),
    fix: document.querySelector('.assistant-fix')?.textContent ?? null,
    error: document.querySelector('.assistant-error')?.textContent ?? null,
  });
  const choose = async (id: string) => {
    document.querySelector<HTMLElement>(`.assistant-card[data-assistant="${id}"]`)?.click();
    await sleep(300);
    await settle();
    // Its setup is checked again once it has started.
    await sleep(2000);
  };
  try {
    studio.openSettings('assistant');
    await settle();
    await sleep(2000);
    out.first = { assistant: studio.state.settings.assistant, ...page(), snapshot: await snap('assistant-first') };
    // Settings opens in its search box; Tab order reaches the chosen card first.
    document.querySelector<HTMLElement>('.assistant-card[aria-checked="true"]')?.focus();
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await sleep(100);
    out.arrow = { focused: (document.activeElement as HTMLElement | null)?.dataset.assistant, chosen: studio.state.settings.assistant };
    await choose('claude');
    out.claude = { status: studio.state.agent.status, ...page(), snapshot: await snap('assistant-claude') };
    await choose('gemini');
    out.gemini = { status: studio.state.agent.status, signedOut: studio.state.agent.signedOut, ...page(), snapshot: await snap('assistant-gemini') };
    studio.closeSettings();
    await sleep(300);
    out.chat = {
      status: document.querySelector('.agent-status')?.textContent,
      signInLink: [...document.querySelectorAll('.agent-status button')].some((b) => b.textContent === 'Sign in…'),
    };
  } finally {
    delete (studio as { updateSettings?: unknown }).updateSettings;
    studio.closeSettings();
    if (studio.state.settings.assistant !== saved) {
      studio.updateSettings({ assistant: saved }, { write: false });
      // Until it has started again, not the last one's failure.
      await waitFor(() => studio.state.agent.status === 'starting', 5000, 'restart').catch(() => {});
      await settle();
    }
    out.back = { assistant: studio.state.settings.assistant, status: studio.state.agent.status, error: studio.state.agent.error ?? null };
  }
  return out;
}

/**
 * An assistant over ACP (Settings ▸ Assistant), with real turns: `kind`
 * starts in this book and lists its models; a turn that reads (its lines
 * marked, its words in the chat); an edit it asks about, allowed from the
 * card (the file changes); a message queued while it works; the conversation
 * rebuilt after switching away and back. Settings are put back after.
 */
async function acpChecks(kind: 'claude' | 'gemini' | 'codex') {
  const out: Record<string, unknown> = {};
  const saved = { assistant: studio.state.settings.assistant, permissions: studio.state.settings.permissions };
  const items = () => studio.state.agent.items;
  const tools = () => items().filter((i) => i.kind === 'tool').map((i) => `${(i as any).name}: ${(i as any).summary}${(i as any).note ? ` (${(i as any).note})` : ''} [${(i as any).status}]`);
  try {
    studio.updateSettings({ assistant: kind, permissions: PRESETS.ask.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status) && (studio.state.agent.status === 'error' || studio.state.agent.models.length > 0), 180000, 'agent').catch(() => {});
    out.start = {
      status: studio.state.agent.status,
      error: studio.state.agent.error ?? null,
      model: studio.state.agent.model,
      models: studio.state.agent.models.map((m) => `${m.providerName}: ${m.name}`).slice(0, 8),
    };
    if (studio.state.agent.status !== 'ready') {
      // It couldn't start (not signed in, say): Settings says why, with Start again.
      studio.openSettings('assistant');
      await sleep(500);
      out.settings = {
        headline: document.querySelector('.assistant-now-title')?.textContent,
        error: document.querySelector('.assistant-error')?.textContent ?? null,
        signIn: !!document.querySelector('.assistant-fix button.primary'),
        startAgain: !!document.querySelector('.assistant-restart'),
        chosen: (document.querySelector('.settings-content .assistant-card[aria-checked="true"]') as HTMLElement | null)?.dataset.assistant,
        snapshot: await snap(`acp-${kind}-settings`),
      };
      studio.closeSettings();
      return out;
    }
    // The turns' events, for the record.
    const t0 = clock();
    const events: string[] = (out.events = []);
    const offEvents = studio.agent!.subscribe((e) => {
      if (/^(permission|turn|inbox|session-renamed|connection)/.test(e.type)) events.push(`${Math.round(clock() - t0)} ms ${e.type} ${JSON.stringify({ ...e, type: undefined, sessionId: undefined, patches: undefined })}`);
    });
    // A small, quick model for the test, when there is one (and choosing it is checked).
    const small = studio.state.agent.models.find((m) => /haiku|flash|mini|luna/i.test(m.id) && !/^claude-haiku-4/.test(m.id));
    if (small) await studio.selectModel(small);
    out.chose = studio.state.agent.model;

    /**
     * Answer the cards as they come (the book's own files may be changed; nothing
     * outside it), until `done`. Returns what was asked and how it was answered.
     */
    const asked: string[] = (out.asked = []);
    const answerCards = async (done: () => boolean, ms = 240000) => {
      const t1 = clock();
      while (clock() - t1 < ms && !done()) {
        const card = items().find((i) => i.kind === 'permission' && i.state === 'pending');
        if (card?.kind === 'permission') {
          // Codex in its read-only mode changes files with a command (python3 -c …).
          const decision = card.action === 'edit' || (card.action === 'shell' && card.resources.join(' ').includes('chapters/')) ? 'once' : 'reject';
          asked.push(`${card.action} ${card.resources.join(' ')} → ${decision}`);
          if (decision === 'once' && !out.snapshotCard) out.snapshotCard = await snap(`acp-${kind}-permission`);
          await studio.replyPermission(card.id, decision);
        }
        await sleep(300);
      }
    };
    const idle = () => !studio.state.agent.running && studio.state.agent.queued.length === 0;
    const lastReply = () => (items().filter((i) => i.kind === 'assistant').at(-1) as { text?: string } | undefined)?.text ?? '';

    // A turn that reads.
    let t = clock();
    void studio.send("Read chapters/ch1-vectors.typ and tell me its first heading, in five words or fewer. Don't change anything.");
    await sleep(1000);
    await answerCards(idle);
    out.read = {
      ms: Math.round(clock() - t),
      reply: lastReply().slice(0, 200),
      tools: tools(),
      reads: studio.aiReadsFor('chapters/ch1-vectors.typ').map((r) => `${r.start}–${r.start + r.lines.length - 1}`),
      title: studio.state.agent.title,
      contextTokens: studio.state.agent.contextTokens,
    };

    // An edit it asks about; while the card waits, a message is queued for after the turn.
    const file = 'chapters/ch2-eigenvalues.typ';
    const before = (await ipc.fsRead(file)).text;
    t = clock();
    void studio.send(`In ${file}, change the sentence "The two eigenvectors are orthogonal." to "The two eigenvectors are perpendicular." with your edit tool. Then reply with just: done.`);
    await sleep(1000);
    const editCard = () => items().find((i) => i.kind === 'permission' && i.state === 'pending' && (i.action === 'edit' || (i.action === 'shell' && i.resources.join(' ').includes(file))));
    await answerCards(() => !!editCard() || idle());
    const card = editCard();
    if (card?.kind === 'permission') {
      out.editCard = { resources: card.resources, patch: card.patches[0]?.patch.slice(0, 300) };
      await studio.send('Then tell me, in one short sentence, what you changed.');
      out.queued = studio.state.agent.queued.map((q) => q.text);
    }
    await answerCards(idle);
    await sleep(500);
    const after = (await ipc.fsRead(file)).text;
    out.edited = {
      ms: Math.round(clock() - t),
      changed: after.includes('The two eigenvectors are perpendicular.') && !after.includes('The two eigenvectors are orthogonal.'),
      kinds: items().map((i) => i.kind),
      lastReply: lastReply().slice(0, 200),
      tools: tools().slice(-3),
    };
    const now = await ipc.fsRead(file);
    if (now.text !== before) await ipc.fsWrite(file, before, now.hash);

    // Stop: the turn ends as interrupted, with Resume offered.
    void studio.send('Count from 1 to 300, one number per line. No tools.');
    await waitFor(() => studio.state.agent.running && lastReply().includes('12'), 90000, 'counting').catch(() => {});
    await studio.cancel();
    await waitFor(() => !studio.state.agent.running, 30000, 'stopped').catch(() => {});
    await sleep(500);
    const notice = items().filter((i) => i.kind === 'notice').at(-1) as { text?: string; action?: { label: string } } | undefined;
    out.stop = { running: studio.state.agent.running, stopped: studio.state.agent.stopped, notice: notice?.text, action: notice?.action?.label, counted: lastReply().split('\n').length };
    out.snapshotChat = await snap(`acp-${kind}-chat`);

    offEvents();
    // Away and back: the conversation as kept; then, after a restart, as the agent replays it.
    const sessionId = studio.state.agent.sessionId!;
    const shown = items()
      .filter((i) => i.kind !== 'permission' && i.kind !== 'notice')
      .map((i) => i.kind)
      .join(' ');
    studio.newSession();
    await sleep(300);
    out.listed = (await studio.agent!.listSessions(5)).map((x) => `${x.id === sessionId ? '★ ' : ''}${x.title}`);
    await studio.switchTask(sessionId);
    await sleep(500);
    out.reopened = { same: items().map((i) => i.kind).join(' ') === shown, kinds: items().map((i) => i.kind).join(' ') };
    studio.newSession();
    await studio.restartAgent();
    await waitFor(() => studio.state.agent.status === 'ready', 120000, 'restarted').catch(() => {});
    t = clock();
    await studio.switchTask(sessionId);
    await sleep(500);
    out.replayed = {
      ms: Math.round(clock() - t),
      same: items().map((i) => i.kind).join(' ') === shown,
      kinds: items().map((i) => i.kind).join(' '),
      firstUser: (items().find((i) => i.kind === 'user') as { text?: string } | undefined)?.text?.slice(0, 80),
      reads: studio.aiReadsFor('chapters/ch1-vectors.typ').length,
    };
    return out;
  } finally {
    studio.updateSettings({ assistant: saved.assistant, permissions: saved.permissions }, { write: false });
    await sleep(500);
    await waitFor(() => studio.state.agent.status === 'ready', 120000, 'back').catch(() => {});
    out.back = { assistant: studio.state.settings.assistant, status: studio.state.agent.status };
  }
}

/**
 * Settings ▸ Tools: every copy of each tool found on this Mac, in a list to
 * pick from; a typed path checked as it's typed (nothing there, a folder, the
 * wrong program, the right one); a pasted path (the clipboard is put back);
 * Automatic again; Search again; Esc closing only the list. Each change
 * reaches the settings file and restarts what runs the tool. Ends with every
 * tool automatic.
 */
async function toolPathChecks() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.agent.status === 'ready', 60000, 'agent').catch(() => {});
  // Every tool automatic to start with (the settings are shared through local storage).
  if (Object.keys(studio.state.settings.toolPaths).length) {
    out.leftOver = studio.state.settings.toolPaths;
    for (const tool of ['tinymist', 'opencode', 'git'] as const) await studio.setToolPath(tool, '');
    await waitFor(() => studio.state.agent.status === 'ready' && studio.state.preview.status === 'ready', 60000, 'restarted').catch(() => {});
  }
  studio.openSettings('tools');
  await waitFor(() => studio.state.tools?.tinymist.copies, 15000, 'copies').catch(() => {});
  await sleep(400);
  // Each tool's program picker (OpenCode's is on the Assistant page).
  const card = (label: string) => document.querySelector<HTMLElement>(`[data-tool="${label.toLowerCase()}"]`)!;
  const settingsPage = async (name: string) => {
    [...document.querySelectorAll<HTMLButtonElement>('.settings-nav button')].find((b) => b.textContent === name)?.click();
    await sleep(400);
  };
  const trigger = (label: string) => card(label).querySelector<HTMLButtonElement>('.tool-trigger')!;
  const options = (label: string) => [...card(label).querySelectorAll<HTMLElement>('.tool-option')];
  const openList = async (label: string) => {
    if (!card(label).querySelector('.tool-list')) trigger(label).click();
    await sleep(150);
  };
  const pick = async (label: string, match: (text: string) => boolean) => {
    await openList(label);
    const row = options(label).find((o) => match(o.textContent ?? ''));
    row?.click();
    return !!row;
  };
  const typeIn = async (label: string, value: string) => {
    const el = card(label).querySelector<HTMLInputElement>('.tool-typing input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await waitFor(() => !/Checking/.test(card(label).querySelector('.tool-probe')?.textContent ?? 'Checking'), 5000, 'probe').catch(() => {});
    await sleep(350);
    return { says: card(label).querySelector('.tool-probe')?.textContent, useEnabled: !card(label).querySelector<HTMLButtonElement>('.tool-typing button.primary')?.disabled };
  };
  const shown = (label: string) => trigger(label).textContent;
  const file = async () => JSON.parse((await ipc.configRead()).text ?? '{}').toolPaths;
  const t0 = performance.now();
  const timeline: string[] = (out.timeline = []);
  let last = '';
  const offTimeline = studio.store.subscribe(() => {
    const st = studio.state;
    const now = `preview ${st.preview.status} · tinymist ${studio.typst.bin.split('/').slice(-3).join('/')} · agent ${st.agent.status} · paths ${JSON.stringify(st.settings.toolPaths)}`;
    if (now !== last) timeline.push(`${Math.round(performance.now() - t0)} ms: ${(last = now)}`);
  });
  const mark = (step: string) => timeline.push(`${Math.round(performance.now() - t0)} ms: — ${step}`);

  out.found = Object.fromEntries((['tinymist', 'opencode', 'git'] as const).map((t) => [t, studio.state.tools?.[t].copies?.map((c) => `${c.version} · ${c.source} · ${c.path}`)]));
  out.toolsPage = [...document.querySelectorAll<HTMLElement>('.settings-content [data-tool]')].map((e) => e.dataset.tool);
  out.shownBefore = { tinymist: shown('Tinymist'), git: shown('Git') };

  // Tinymist: VS Code's copy, from the list.
  mark('Tinymist: VS Code’s copy from the list');
  await openList('Tinymist');
  out.tinymistList = options('Tinymist').map((o) => `${o.getAttribute('aria-selected') === 'true' ? '✓ ' : ''}${o.textContent}`);
  out.snapshotList = await snap('tools-list');
  // Esc closes the list, not Settings.
  trigger('Tinymist').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(150);
  out.escClosesListOnly = { listOpen: !!card('Tinymist').querySelector('.tool-list'), settingsOpen: studio.state.settingsOpen };
  out.pickedVsCode = await pick('Tinymist', (t) => t.includes('VS Code') && t.includes('0.15.10'));
  await waitFor(() => studio.typst.bin.includes('.vscode') && studio.state.preview.status === 'ready', 20000, 'vs code tinymist').catch(() => {});
  out.tinymistVsCode = { bin: studio.typst.bin, shown: shown('Tinymist'), file: await file(), preview: studio.state.preview.status };

  // Type a path: what's there is checked as it's typed.
  mark('Tinymist: typed paths');
  await pick('Tinymist', (t) => t.includes('Type a path'));
  await sleep(150);
  out.typed = {
    nothing: await typeIn('Tinymist', '/nowhere/tinymist'),
    folder: await typeIn('Tinymist', '/usr'),
    wrongProgram: await typeIn('Tinymist', '/usr/bin/git'),
    relative: await typeIn('Tinymist', 'bin/tinymist'),
    homebrew: await typeIn('Tinymist', '/opt/homebrew/bin/tinymist'),
  };
  out.snapshotTyping = await snap('tools-typing');
  card('Tinymist').querySelector<HTMLInputElement>('.tool-typing input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await waitFor(() => studio.state.settings.toolPaths.tinymist === '/opt/homebrew/bin/tinymist' && !studio.typst.bin.includes('.vscode'), 20000, 'typed').catch(() => {});
  out.tinymistTyped = { bin: studio.typst.bin, shown: shown('Tinymist'), boxClosed: !card('Tinymist').querySelector('.tool-typing'), file: await file() };

  // Paste a path (quoted, with ~), then put the clipboard back.
  const clipboard = await ipc.clipboardRead().catch(() => null);
  if (clipboard !== null) {
    mark('Tinymist: pasted path');
    await ipc.clipboardWrite('"~/.vscode/extensions/myriad-dreamin.tinymist-0.15.10-darwin-arm64/out/tinymist"');
    await pick('Tinymist', (t) => t.includes('Paste a path'));
    await waitFor(() => studio.typst.bin.includes('.vscode'), 20000, 'pasted').catch(() => {});
    out.tinymistPasted = { bin: studio.typst.bin, setting: studio.state.settings.toolPaths.tinymist, shown: shown('Tinymist') };
    await ipc.clipboardWrite(clipboard);
    out.clipboardRestored = (await ipc.clipboardRead().catch(() => null)) === clipboard;
  } else out.tinymistPasted = 'skipped: the clipboard holds no text, and the test would replace it';

  mark('Tinymist: automatic');
  await pick('Tinymist', (t) => t.startsWith('Automatic'));
  await waitFor(() => !studio.state.settings.toolPaths.tinymist && studio.typst.bin === studio.state.tools?.tinymist.automatic && studio.state.preview.status === 'ready', 20000, 'automatic').catch(() => {});
  out.tinymistAutomatic = { bin: studio.typst.bin, shown: shown('Tinymist'), file: await file() };

  // Git: the last copy found (Command Line Tools or Xcode when they're there), then Automatic.
  mark('Git');
  const gits = studio.state.tools?.git.copies ?? [];
  const otherGit = gits.at(-1);
  if (otherGit) {
    await pick('Git', (t) => t.includes(otherGit.path.replace(/^\/Users\/[^/]+/, '~')));
    await waitFor(() => studio.state.tools?.git.fromSettings, 10000, 'git chosen').catch(() => {});
    await sleep(500);
    out.git = { chose: otherGit.path, status: studio.state.tools?.git.path, version: studio.state.tools?.git.version, history: studio.state.history.status, sourceControl: studio.state.git.status, shown: shown('Git') };
    await pick('Git', (t) => t.startsWith('Automatic'));
    await waitFor(() => !studio.state.tools?.git.configured, 10000, 'git automatic').catch(() => {});
  }

  // OpenCode, in Settings ▸ Assistant: its own copy, then Automatic; the assistant starts again each time.
  const opencode = studio.state.tools?.opencode.copies?.[0];
  if (opencode && studio.state.settings.assistant === 'opencode') {
    mark('OpenCode');
    await settingsPage('Assistant');
    out.opencodeShownBefore = shown('OpenCode');
    const seen: string[] = [];
    const off = studio.store.subscribe(() => {
      if (seen.at(-1) !== studio.state.agent.status) seen.push(studio.state.agent.status);
    });
    const starts = () => seen.filter((x) => x === 'starting').length;
    await pick('OpenCode', (t) => t.includes(opencode.source) && !t.startsWith('Automatic'));
    await waitFor(() => studio.state.tools?.opencode.fromSettings && starts() === 1 && studio.state.agent.status === 'ready', 60000, 'opencode restarted').catch(() => {});
    out.opencode = { fromSettings: studio.state.tools?.opencode.fromSettings, shown: shown('OpenCode'), seen: [...seen] };
    mark('OpenCode: automatic');
    await pick('OpenCode', (t) => t.startsWith('Automatic'));
    await waitFor(() => !studio.state.tools?.opencode.configured && starts() === 2 && studio.state.agent.status === 'ready', 60000, 'opencode automatic').catch(() => {});
    off();
    out.opencodeAutomatic = { agent: studio.state.agent.status, seen, shown: shown('OpenCode') };
    out.snapshotAssistant = await snap('tools-opencode-in-assistant');
    await settingsPage('Tools');
  }

  // Search again.
  const search = document.querySelector<HTMLButtonElement>('.tools-search')!;
  search.click();
  await sleep(30);
  out.searchAgain = { during: search.textContent, after: await waitFor(() => !search.disabled && search.textContent, 15000, 'search').catch(() => 'timed out') };
  out.after = { settings: studio.state.settings.toolPaths, file: await file(), shown: { tinymist: shown('Tinymist'), git: shown('Git') } };
  out.snapshotAfter = await snap('tools-after');
  offTimeline();
  studio.closeSettings();
  return out;
}

/**
 * Sample books: New Book's Samples tab, a card for each; opening two (copies
 * made next to the scratch book, pictures and all), each compiling without
 * errors; opening one again gives the same copy with the author's change
 * kept. Then the scratch book again.
 */
async function sampleChecks() {
  const out: Record<string, unknown> = {};
  const original = studio.state.workspace!.root;
  const parent = `${original.slice(0, original.lastIndexOf('/'))}/samples-${Date.now().toString(36)}`;
  studio.openNewBook('sample');
  await sleep(400);
  out.dialog = {
    title: document.querySelector('.new-book .modal-header h1')?.textContent,
    tab: document.querySelector('.new-book [role="tab"][aria-selected="true"]')?.textContent,
    cards: [...document.querySelectorAll('.new-book .template-card')].map((c) => `${c.querySelector('.template-name')?.textContent} — ${c.querySelector('.template-details')?.textContent}`),
    button: document.querySelector('.new-book button[type="submit"]')?.textContent,
    titleField: !!document.querySelector('.new-book input[placeholder="The name of your book"]'),
  };
  out.snapshotDialog = await snap('samples-dialog');
  studio.closeNewBook();
  const opened: Record<string, unknown> = (out.opened = {});
  for (const id of ['lucas-wonderful-brain', 'jekyll-and-hyde', 'counting-words']) {
    const t = clock();
    await studio.openSample(id, parent);
    await waitFor(() => studio.state.compile.status === 'ok' && (studio.state.compile.pages ?? 0) > 1, 60000, 'compile').catch(() => {});
    await sleep(800);
    const ws = studio.state.workspace;
    opened[id] = {
      ms: Math.round(clock() - t),
      root: ws?.root.slice(parent.length),
      active: studio.state.active,
      pages: studio.state.compile.pages,
      errors: studio.state.problems.errors,
      warnings: studio.state.problems.warnings,
      files: ws?.files.length,
      pictures: ws?.files.filter((f) => /\.(jpe?g|png)$/.test(f)).length,
      snapshot: await snap(`sample-${id}`),
    };
  }
  // Again: the same copy, with the author's change kept.
  await studio.openSample('lucas-wonderful-brain', parent);
  const first = (await ipc.fsRead('story.typ')).text;
  const changed = `// The author's note.\n${first}`;
  await ipc.fsWrite('story.typ', changed, (await ipc.fsRead('story.typ')).hash);
  await studio.openSample('jekyll-and-hyde', parent);
  await studio.openSample('lucas-wonderful-brain', parent);
  out.reopened = { root: studio.state.workspace?.root.slice(parent.length), changeKept: (await ipc.fsRead('story.typ')).text === changed };
  await studio.openWorkspace(original);
  out.back = studio.state.workspace?.root === original;
  return out;
}

/**
 * New Book's page sizes: grouped by region (the US, the UK, continental
 * Europe, ISO, Japan, China, Korea), each template with its own list and
 * default. Read-only: the dialog is closed without creating anything.
 */
async function bookSizeChecks() {
  const out: Record<string, unknown> = {};
  studio.openNewBook();
  await sleep(400);
  const select = () => document.querySelector<HTMLSelectElement>('.new-book select[aria-label="Page size"]');
  const read = () => {
    const el = select();
    return {
      groups: [...(el?.querySelectorAll('optgroup') ?? [])].map((g) => `${g.label} (${g.querySelectorAll('option').length})`),
      options: el?.options.length,
      selected: el?.selectedOptions[0]?.textContent,
    };
  };
  for (const name of ['Novel', 'Textbook', "Children's picture book", 'Blank']) {
    [...document.querySelectorAll<HTMLButtonElement>('.new-book .template-card')].find((b) => b.querySelector('.template-name')?.textContent === name)?.click();
    await sleep(200);
    out[name] = read();
  }
  // Picking a size from another group.
  [...document.querySelectorAll<HTMLButtonElement>('.new-book .template-card')].find((b) => b.querySelector('.template-name')?.textContent === 'Novel')?.click();
  await sleep(200);
  const el = select();
  const shiroku = [...(el?.options ?? [])].find((o) => o.textContent?.startsWith('Shiroku-ban'));
  if (el && shiroku) {
    el.value = shiroku.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await sleep(200);
  out.picked = { selected: select()?.selectedOptions[0]?.textContent, group: (select()?.selectedOptions[0]?.parentElement as HTMLOptGroupElement | null)?.label };
  out.snapshot = await snap('book-sizes');
  studio.closeNewBook();
  return out;
}

/**
 * The editor's text size: 12px on 18px lines by default (VS Code's on macOS),
 * and Settings ▸ General ▸ Text size changes the editor and What changed's
 * words. Pictures at 75% and 100% to compare with the chrome. The setting is
 * put back (it's shared with the author's app through local storage).
 */
async function textSizeChecks() {
  const out: Record<string, unknown> = {};
  const saved = { size: studio.state.settings.editorFontSize, zoom: studio.state.zoom };
  const line = () => {
    const el = document.querySelector<HTMLElement>('.editor-host .view-line');
    return el ? { height: el.getBoundingClientRect().height, font: getComputedStyle(el).fontSize } : null;
  };
  const ui = () => getComputedStyle(document.querySelector('.statusbar') ?? document.body).fontSize;
  studio.updateSettings({ editorFontSize: 12 }, { write: false });
  await sleep(300);
  out.byDefault = { line: line(), cssVar: getComputedStyle(document.documentElement).getPropertyValue('--editor-font-size'), statusBar: ui() };
  for (const zoom of [0.75, 1]) {
    await studio.setZoom(zoom, { persist: false, write: false });
    await sleep(500);
    out[`snapshot${zoom * 100}`] = await snap(`textsize-${zoom * 100}`);
  }
  studio.openSettings('editor');
  await sleep(400);
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.settings-content button')].find((b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label);
  out.control = document.querySelector('.settings-content .settings-zoom')?.closest('.settings-field')?.textContent?.slice(0, 80);
  out.defaultDisabled = button('Default (12 px)')?.disabled;
  for (let i = 0; i < 2; i++) {
    button('Bigger text')?.click();
    await sleep(150);
  }
  out.afterTwoBigger = { setting: studio.state.settings.editorFontSize, shown: document.querySelector('.settings-content .settings-zoom')?.textContent };
  studio.closeSettings();
  await sleep(300);
  out.editorAt14 = { line: line(), cssVar: getComputedStyle(document.documentElement).getPropertyValue('--editor-font-size') };
  studio.openSettings('editor');
  await sleep(300);
  button('Default (12 px)')?.click();
  await sleep(200);
  for (let i = 0; i < 5; i++) {
    button('Smaller text')?.click();
    await sleep(150);
  }
  out.smallest = { setting: studio.state.settings.editorFontSize, smallerDisabled: button('Smaller text')?.disabled };
  studio.closeSettings();
  studio.updateSettings({ editorFontSize: saved.size }, { write: false });
  await studio.setZoom(saved.zoom, { persist: false, write: false });
  await sleep(300);
  out.restored = { setting: studio.state.settings.editorFontSize, line: line() };
  return out;
}

/**
 * Settings ▸ Editor ▸ Long lines: wrapping at a column (or the editor's edge,
 * when that comes first), not at all, and rulers. A typed column applies on
 * Enter or on closing Settings, not at each key; a mistake says so and isn't
 * used. Measured from what Monaco draws. The settings are put back.
 */
async function wrapRulerChecks() {
  const out: Record<string, unknown> = {};
  const saved = { wordWrap: studio.state.settings.wordWrap, wordWrapColumn: studio.state.settings.wordWrapColumn, rulers: studio.state.settings.rulers };
  const style = document.head.appendChild(document.createElement('style'));
  style.textContent = '*{animation:none!important;transition:none!important}';
  await studio.openFile('chapters/ch1-vectors.typ');
  await sleep(600);
  const editor = studio.editor!;
  const E = monaco.editor.EditorOption;
  /** Where Monaco wraps, the widest line drawn and the rulers, in characters from the start of a line. */
  const drawn = () => {
    // Drawn now: Monaco draws on animation frames, which a window behind others doesn't get.
    editor.render(true);
    const chars = editor.getOption(E.fontInfo).typicalHalfwidthCharacterWidth;
    const lines = document.querySelector('.editor-host .view-lines')!.getBoundingClientRect();
    const widest = Math.max(...[...document.querySelectorAll('.editor-host .view-line > span')].map((s) => s.getBoundingClientRect().right - lines.left));
    const rulers = [...document.querySelectorAll('.editor-host .view-ruler')].map((r) => Math.round((r.getBoundingClientRect().left - lines.left) / chars));
    // -1: it doesn't wrap.
    return { wrapsAt: editor.getOption(E.wrappingInfo).wrappingColumn, widestChars: Math.round(widest / chars), viewWidthChars: Math.floor(editor.getLayoutInfo().contentWidth / chars), rulers };
  };
  const settingsBox = (label: string) => document.querySelector<HTMLInputElement>(`.settings-content input[aria-label="${label}"]`);
  const type = async (input: HTMLInputElement | null, text: string) => {
    if (!input) return;
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
  };
  const enter = async (input: HTMLInputElement | null) => {
    input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await sleep(300);
  };
  studio.updateSettings({ wordWrap: 'window', wordWrapColumn: 80, rulers: [] }, { write: false });
  await sleep(300);
  out.byDefault = drawn();
  studio.openSettings('editor');
  await sleep(400);
  const choice = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('.segmented[aria-label="Wrap long lines"] [role="radio"]')].find((b) => b.textContent === label);
  choice('At a column')?.click();
  await sleep(300);
  out.columnShown = { box: settingsBox('Wrap at column')?.value, row: settingsBox('Wrap at column')?.closest('.settings-row')?.textContent };
  // Typing 60: not used at each key (6 would be a mistake, and wrap at 6 on the way).
  await type(settingsBox('Wrap at column'), '6');
  out.typingSix = { setting: studio.state.settings.wordWrapColumn, mistake: document.querySelector('.settings-content .settings-help.bad')?.textContent, invalid: settingsBox('Wrap at column')?.getAttribute('aria-invalid') };
  await type(settingsBox('Wrap at column'), '60');
  out.typedSixty = { setting: studio.state.settings.wordWrapColumn, mistake: document.querySelector('.settings-content .settings-help.bad')?.textContent ?? null };
  await enter(settingsBox('Wrap at column'));
  out.afterEnter = studio.state.settings.wordWrapColumn;
  // Rulers: typed out of order, used tidied up.
  await type(settingsBox('Rulers'), '72 40,40');
  await enter(settingsBox('Rulers'));
  out.rulers = { setting: studio.state.settings.rulers, box: settingsBox('Rulers')?.value };
  await type(settingsBox('Rulers'), '40, abc');
  out.rulersMistake = { setting: studio.state.settings.rulers, mistake: document.querySelector('.settings-content .settings-help.bad')?.textContent };
  // Esc puts the box back and leaves Settings open.
  settingsBox('Rulers')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sleep(200);
  out.afterEsc = { box: settingsBox('Rulers')?.value, settingsOpen: studio.state.settingsOpen };
  out.snapshot = await snap('settings-long-lines');
  studio.closeSettings();
  await sleep(400);
  out.atColumn60 = drawn();
  // Narrower than the column: the edge comes first.
  studio.updateSettings({ wordWrapColumn: 400 }, { write: false });
  await sleep(300);
  out.atColumn400 = drawn();
  studio.updateSettings({ wordWrap: 'off' }, { write: false });
  await sleep(300);
  out.off = drawn();
  // A column typed and Settings closed straight away: still used.
  studio.updateSettings({ wordWrap: 'column', wordWrapColumn: 80 }, { write: false });
  studio.openSettings('editor');
  await sleep(400);
  await type(settingsBox('Wrap at column'), '100');
  studio.closeSettings();
  await sleep(400);
  out.closedWhileTyping = studio.state.settings.wordWrapColumn;
  out.file = (({ wordWrap, wordWrapColumn, rulers }) => ({ wordWrap, wordWrapColumn, rulers }))(JSON.parse((await ipc.configRead()).text ?? '{}'));
  studio.updateSettings({ wordWrap: 'column', wordWrapColumn: 60, rulers: [40, 72] }, { write: false });
  await sleep(400);
  out.drawnForPicture = drawn();
  out.editorSnapshot = await snap('editor-long-lines');
  studio.updateSettings(saved);
  await sleep(300);
  style.remove();
  out.restored = { ...drawn(), settings: { wordWrap: studio.state.settings.wordWrap, wordWrapColumn: studio.state.settings.wordWrapColumn, rulers: studio.state.settings.rulers } };
  const d = out as Record<string, ReturnType<typeof drawn>>;
  // The edge: where it wraps by default (Monaco keeps a column or two back from the scrollbar).
  out.ok =
    d.byDefault.wrapsAt > 60 &&
    d.byDefault.widestChars <= d.byDefault.wrapsAt &&
    d.byDefault.wrapsAt <= d.byDefault.viewWidthChars &&
    d.byDefault.rulers.length === 0 &&
    out.typingSix && (out.typingSix as { setting: number }).setting === 80 &&
    out.afterEnter === 60 &&
    JSON.stringify((out.rulers as { setting: number[] }).setting) === '[40,72]' &&
    (out.rulers as { box: string }).box === '40, 72' &&
    JSON.stringify((out.rulersMistake as { setting: number[] }).setting) === '[40,72]' &&
    (out.afterEsc as { box: string; settingsOpen: boolean }).box === '40, 72' &&
    (out.afterEsc as { settingsOpen: boolean }).settingsOpen &&
    d.atColumn60.wrapsAt === 60 &&
    d.atColumn60.widestChars <= 60 &&
    JSON.stringify(d.atColumn60.rulers) === '[40,72]' &&
    d.atColumn400.wrapsAt === d.byDefault.wrapsAt &&
    d.atColumn400.widestChars <= d.atColumn400.wrapsAt &&
    d.off.wrapsAt === -1 &&
    d.off.widestChars > d.off.viewWidthChars &&
    out.closedWhileTyping === 100;
  return out;
}

/** Settings dialog hides the native preview; the composer honours the send-key setting (TODO #2). */
async function settingsChecks() {
  const out: Record<string, unknown> = {};
  const saved = studio.state.settings;
  studio.openSettings();
  await sleep(500);
  out.previewHiddenWhileOpen = (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden;
  out.dialogShown = !!document.querySelector('.modal.settings');
  const search = document.querySelector<HTMLInputElement>('.settings-search input')!;
  out.searchFocusedOnOpen = document.activeElement === search;
  const box = document.querySelector('.modal.settings')?.getBoundingClientRect();
  out.size = box && `${Math.round(box.width)}×${Math.round(box.height)}`;
  // Every page, with a picture.
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('.settings-nav button')];
  out.pages = {} as Record<string, unknown>;
  for (const [i, t] of tabs.entries()) {
    t.click();
    await sleep(250);
    // Foreword's pages, then this book's (two have the same name).
    const name = `${i + 1}-${(t.textContent ?? 'page').toLowerCase().replace(/\s+/g, '-')}`;
    (out.pages as Record<string, unknown>)[name] = {
      headings: [...document.querySelectorAll('.settings-content h2')].map((h) => h.textContent),
      scope: document.querySelector('.settings-scope')?.textContent?.slice(0, 60),
      focused: document.activeElement?.closest('.settings-scope') ? 'the banner' : document.activeElement?.tagName,
      snapshot: await snap(`settings-${name}`),
    };
  }
  tabs[0]?.click();
  // Search: what matches on every page, the words highlighted; Esc clears it, then closes.
  const setSearch = async (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value);
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(300);
  };
  const results = async (name: string) => ({
    found: document.querySelector('.settings-found')?.textContent,
    pages: Object.fromEntries([...document.querySelectorAll('.settings-nav button:not(:disabled)')].map((b) => [b.firstChild?.nextSibling?.textContent, b.querySelector('.settings-count')?.textContent])),
    sections: [...document.querySelectorAll<HTMLElement>('.settings-content .settings-section:not([hidden])')].map((s) => s.querySelector('h2')?.textContent),
    parts: [...document.querySelectorAll<HTMLElement>('.settings-content .settings-section:not([hidden]) > :not(h2):not([hidden])')].map((p) => p.textContent?.slice(0, 40)),
    marked: [...document.querySelectorAll('.settings-mark')].length,
    none: document.querySelector('.settings-none')?.textContent ?? null,
    snapshot: await snap(`settings-search-${name}`),
  });
  out.search = {} as Record<string, unknown>;
  for (const q of ['font', 'enter send', 'ALLOW python', 'zzzz']) {
    await setSearch(q);
    (out.search as Record<string, unknown>)[q] = await results(q.split(' ')[0].toLowerCase());
  }
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(200);
  out.escClearsSearch = { value: search.value, stillOpen: !!document.querySelector('.modal.settings'), pageShown: document.querySelector('.settings-nav button.active')?.textContent, marked: document.querySelectorAll('.settings-mark').length };
  studio.closeSettings();
  await sleep(500);
  out.previewHiddenAfterClose = (await ipc.nativeGeometry('preview').catch(() => ({}) as Record<string, unknown>)).webviewHidden;

  // Drive the real composer; record send() calls instead of messaging the model.
  const sent: string[] = [];
  const realSend = studio.send.bind(studio);
  studio.send = async (text: string) => (sent.push(text), true);
  const textarea = document.querySelector<HTMLTextAreaElement>('.composer textarea')!;
  const type = (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const press = (init: KeyboardEventInit) => textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
  const trial = async (sendKey: 'enter' | 'mod-enter') => {
    studio.updateSettings({ sendKey });
    await sleep(100);
    const r: Record<string, number> = {};
    for (const [name, init] of [['enter', {}], ['shiftEnter', { shiftKey: true }], ['cmdEnter', { metaKey: true }]] as const) {
      type(`hello ${name}`);
      await sleep(50);
      const n = sent.length;
      press(init);
      await sleep(50);
      r[name] = sent.length - n;
    }
    r.hint = (document.querySelector('.composer-controls .send-button')?.getAttribute('title') ?? '') as unknown as number;
    return r;
  };
  out.enterMode = await trial('enter');
  out.modEnterMode = await trial('mod-enter');
  studio.send = realSend;
  type('');
  studio.updateSettings(saved);
  return out;
}

/** UI zoom: native zoom applied, preview webview still exactly over its pane. Restores the user's zoom. */
async function zoomChecks() {
  const original = studio.state.zoom;
  const out: Record<string, unknown>[] = [];
  for (const z of [1.25, 0.8]) {
    await studio.setZoom(z, { persist: false });
    await sleep(700);
    const frames = await ipc.webviewFrames();
    const r = document.querySelector('.preview-body')!.getBoundingClientRect();
    const inset = studio.viewportInset;
    const expected = { x: inset.left + r.left * z, y: inset.top + r.top * z, width: r.width * z, height: r.height * z };
    const p = frames.preview;
    const maxOffset = p
      ? Math.max(Math.abs(p.x - expected.x), Math.abs(p.y - expected.y), Math.abs(p.width - expected.width), Math.abs(p.height - expected.height))
      : null;
    let snapshot = '';
    try {
      snapshot = await ipc.previewSnapshot(`z${Math.round(z * 100)}-main`, 'main');
    } catch (e) {
      snapshot = errorMessage(e);
    }
    const app = document.querySelector('.app')!.getBoundingClientRect();
    out.push({
      zoom: z,
      applied: studio.state.zoom,
      cssViewportWidth: innerWidth,
      mainFrameWidth: frames.main?.width,
      // vertical fit: main webview frame vs the page's own viewport and app height (in points)
      mainFrameHeight: frames.main?.height,
      windowInner: frames['window-inner'],
      windowOuter: frames['window-outer'],
      viewportHeightPt: innerHeight * z,
      appHeightPt: app.height * z,
      preview: p,
      expected,
      maxOffset,
      snapshot,
    });
  }
  await studio.setZoom(original, { persist: false });
  return out;
}

const summary = (s: LatencyStats) => ({
  n: s.count,
  p50: s.percentile(50),
  p95: s.percentile(95),
  max: s.percentile(100),
});

export async function runSelftest(launch: LaunchOptions) {
  const result: Record<string, any> = { startedAt: new Date().toISOString(), msSinceNavigationAtInit: Math.round(performance.now()) };
  // Earlier self-tests saved their scratch folder and test author as the New Book defaults; undo that.
  for (const [key, bad] of [
    ['studio.newBookParent', (v: string) => v.startsWith('/private/tmp/') || v.includes('/scratchpad')],
    ['studio.author', (v: string) => v === 'Ada Example'],
  ] as const) {
    const v = localStorage.getItem(key);
    if (v && bad(v)) localStorage.removeItem(key);
  }
  // The Save dialog can't be clicked from here: exports are saved next to the results file.
  const outDir = (launch.selftestOut ?? '/tmp/x').slice(0, (launch.selftestOut ?? '/tmp/x').lastIndexOf('/'));
  studio.pickExportPath = async (defaultPath) => `${outDir}/selftest-export-${defaultPath.slice(defaultPath.lastIndexOf('/') + 1)}`;
  studio.pickEpubPath = async (defaultPath) => `${outDir}/selftest-export-${defaultPath.slice(defaultPath.lastIndexOf('/') + 1)}`;
  // Nor should it open Preview windows: PDFs that would be opened are logged instead.
  const openedPdfs: string[] = [];
  studio.pdfViewer = async (path) => {
    if (!path.startsWith('/') && !(await ipc.fsHash(path))) throw new Error(`${path} doesn't exist`);
    openedPdfs.push(path);
  };
  (globalThis as { __openedPdfs?: string[] }).__openedPdfs = openedPdfs;
  const only = launch.selftestOnly?.split(',').map((x) => x.trim());
  const want = (group: string) => !only || only.includes(group);
  try {
    log('start');
    const ws = await waitFor(() => studio.state.workspace, 30000, 'workspace');
    log(`workspace ${ws.root}`);
    result.workspace = ws.root;
    // A window behind others may never paint its preview; groups that don't need it run anyway.
    await waitFor(() => ['ready', 'error'].includes(studio.state.preview.status), 60000, 'preview').catch(() => log('preview not ready; going on'));
    result.preview = { ...studio.state.preview, readyAtMs: Math.round(performance.now()) };
    log(`preview ${studio.state.preview.status}`);
    if (studio.state.preview.status === 'error') throw new Error(`preview: ${studio.state.preview.error}`);

    // Killed mid-work and opened again: the same as never having quit (book-state.ts). Two runs on one copy of the
    // book: crash-write, which the script running it kills (kill -9) once it logs "crash-ready", then crash-check.
    if (only?.includes('crash-write')) await crashWrite();
    if (only?.includes('crash-check')) result.crashCheck = await crashCheck();

    // Open a chapter from the middle of the book.
    const entry = (await ipc.fsRead(ws.entry!)).text;
    const includes = [...entry.matchAll(/#include\s+"([^"]+)"/g)].map((m) => m[1]);
    const chapter = includes[Math.floor(includes.length / 2)] ?? ws.entry!;
    await studio.openFile(chapter);
    const editor = studio.editor!;
    const model = editor.getModel()!;
    const original = model.getValue();
    const diskBefore = await ipc.fsHash(chapter);
    const line = model.getLinesContent().findIndex((l) => /^[A-Za-z]/.test(l)) + 1;
    await sleep(1500);
    if (want('preview')) {
      log('preview checks');
      result.previewChecks = await previewChecks(chapter, editor);
    }

    if (want('geometry')) {
      log('geometry');
      const body = document.querySelector('.preview-body')!.getBoundingClientRect();
      result.geometry = {
        main: await ipc.nativeGeometry('main').catch(errorMessage),
        preview: await ipc.nativeGeometry('preview').catch(errorMessage),
        frames: await ipc.webviewFrames(),
        previewBodyCss: { x: body.left, y: body.top, width: body.width, height: body.height },
        cssViewport: { width: innerWidth, height: innerHeight },
        zoom: studio.state.zoom,
        inset: studio.viewportInset,
      };
      {
        // Native check, independent of Tauri's coordinates: AppKit frames are bottom-up.
        const g = result.geometry;
        const win = (g.main as any)?.windowFrame?.[1];
        const pf = (g.preview as any)?.webviewFrame;
        if (win && pf) {
          const previewTop = win - (pf[1] + pf[3]);
          const bodyTop = studio.viewportInset.top + body.top * studio.state.zoom;
          result.geometry.previewTopVsPane = { previewTopPt: previewTop, paneBodyTopPt: bodyTop, offBy: previewTop - bodyTop };
        }
      }
    }
    if (want('zoom')) {
      log('zoom checks');
      result.zoomChecks = await zoomChecks();
    }
    if (want('settings')) {
      log('settings checks');
      result.settingsChecks = await settingsChecks();
    }
    // It starts Claude Code and Gemini CLI: only when asked for.
    if (only?.includes('assistantpage')) {
      log('assistant page');
      result.assistantPage = await assistantPageChecks();
    }
    if (want('models')) {
      log('model picker checks');
      result.modelPickerChecks = await modelPickerChecks();
    }
    if (want('action-modes')) {
      log('action modes');
      result.actionModes = await actionModeChecks(chapter);
    }

    if (want('typing')) {
      editor.setPosition({ lineNumber: line, column: 1 });
      editor.revealLineInCenter(line);
      editor.focus();
      await sleep(2000);

      // Isolated keystrokes through Monaco's typing pipeline.
      log(`typing into ${chapter}:${line}`);
      studio.perf.editToPreview.clear();
      const editorPaint = new LatencyStats();
      let missedPaints = 0;
      for (let i = 0; i < 20; i++) {
        const t = clock();
        editor.trigger('selftest', 'type', { text: 'x' });
        if (await nextPaint()) editorPaint.add(clock() - t);
        else missedPaints++;
        await sleep(500);
      }
      result.missedPaints = missedPaints;
      const isolated = { editorPaint: summary(editorPaint), editToPreview: summary(studio.perf.editToPreview) };

      // Burst at ~100 wpm; the compiled word count proves the unsaved text reached Tinymist.
      log('burst');
      await sleep(800);
      const wordsBefore = studio.state.compile.words ?? null;
      studio.perf.editToPreview.clear();
      const burstPaint = new LatencyStats();
      for (const ch of ' selftest words reach the live preview ') {
        const t = clock();
        editor.trigger('selftest', 'type', { text: ch });
        afterNextPaint(() => burstPaint.add(clock() - t));
        await sleep(60);
      }
      await sleep(2000);
      const wordsAfter = studio.state.compile.words ?? null;
      const burst = { editorPaint: summary(burstPaint), editToPreview: summary(studio.perf.editToPreview), wordsBefore, wordsAfter };

      // Undo everything: the buffer returns to its saved state; nothing was written.
      log('undo');
      for (let i = 0; i < 500 && model.canUndo(); i++) await model.undo();
      await sleep(800);
      result.typing = {
        chapter,
        isolated,
        burst,
        restored: model.getValue() === original,
        dirtyAfterUndo: !!studio.state.dirty[chapter],
        diskUntouched: (await ipc.fsHash(chapter)) === diskBefore,
      };
    }

    if (launch.selftestEdits && want('code')) {
      log('code');
      result.code = await codeChecks(launch.selftestAgent);
    }
    if (launch.selftestEdits && want('files')) {
      log('files');
      result.files = await fileChecks();
    }
    if (launch.selftestEdits && want('papers')) {
      log('papers');
      result.papers = await paperChecks(launch.selftestAgent);
    }
    if (want('journey')) {
      log('journey');
      result.journey = await journeyChecks();
    }
    if (launch.selftestEdits && want('newparts')) {
      log('newparts');
      result.newparts = await newPartsChecks();
    }
    if (want('shot')) result.shot = await shotChecks();
    if (want('previewclose')) result.previewclose = await previewCloseChecks();
    if (want('agentsettings')) result.agentsettings = await agentSettingsChecks();
    if (want('taskbar')) result.taskbar = await taskBarChecks();
    if (want('assistantmenu')) result.assistantmenu = await assistantMenuChecks();
    if (want('settingcontrols')) result.settingcontrols = await settingControlsChecks();
    if (want('colorwords')) result.colorwords = await colorWordsChecks();
    if (want('defaults')) result.defaults = await explicitDefaultsChecks();
    if (launch.selftestEdits && want('filespage')) result.filespage = await filesPageChecks();
    if (want('closebutton')) result.closebutton = await closeButtonChecks();
    if (want('about')) result.about = await aboutChecks();
    // Downloads Antigravity's connector (113 MB): only when asked for, into FOREWORD_ASSISTANTS_DIR.
    // Each downloads its assistant: only when asked for (install-opencode, install-claude…).
    for (const kind of ASSISTANTS) if (only?.includes(`install-${kind}`)) result[`install-${kind}`] = await installChecks(kind);
    // A release build with FOREWORD_UPDATE_URL at a local feed: it installs over itself.
    if (only?.includes('updater')) result.updater = await updaterChecks(false);
    if (only?.includes('updater-quit')) result.updaterQuit = await updaterChecks(true);
    // It starts Claude Code: only when asked for.
    if (only?.includes('assistantswitch')) result.assistantswitch = await assistantMenuChecks(true);
    if (want('export')) result.export = await exportChecks();
    if (want('tabs')) result.tabs = await tabChecks();
    if (want('selectall')) result.selectall = await selectAllChecks();
    if (want('undo')) result.undo = await undoChecks();
    if (want('wrap')) result.wrap = await wrapChecks();
    if (want('breadcrumbs')) result.breadcrumbs = await breadcrumbChecks();
    if (want('slash')) result.slash = await slashChecks();
    if (want('quickopen')) result.quickopen = await quickOpenChecks();
    if (want('palette')) result.palette = await paletteChecks(launch.selftestEdits);
    if (want('chrome')) result.chrome = await chromeChecks();
    if (want('changeszoom')) result.changeszoom = await changesZoomChecks();
    if (want('historyabout')) result.historyabout = await historyAboutChecks();
    if (only?.includes('historyrows')) result.historyrows = await historyRowsChecks();
    if (only?.includes('previewjump')) result.previewjump = await previewJumpChecks();
    if (only?.includes('previewpages')) result.previewpages = await previewPagesChecks();
    if (only?.includes('chapterpreview')) result.chapterpreview = await chapterPreviewChecks();
    if (only?.includes('previewfile')) result.previewfile = await previewFileChecks();
    if (only?.includes('previewscopewindows')) result.previewscopewindows = await previewScopeWindowsChecks();
    if (only?.includes('chapterrefs')) result.chapterrefs = await chapterRefsChecks();
    if (only?.includes('brokenref')) result.brokenref = await brokenRefChecks();
    if (only?.includes('epub')) result.epub = await epubChecks(outDir);
    if (only?.includes('styleredraft')) result.styleredraft = await styleRedraftChecks();
    if (only?.includes('stylerevise')) result.stylerevise = await styleReviseChecks();
    if (only?.includes('stylerevisions')) result.stylerevisions = await styleRevisionsChecks();
    if (only?.includes('styleinterview')) result.styleinterview = await styleInterviewChecks();
    if (only?.includes('styletemplates')) result.styletemplates = await styleTemplatesChecks();
    if (only?.includes('permissionspage')) {
      // Settings ▸ Permissions has a row for the settings tools; presets set it.
      const still = document.createElement('style');
      still.textContent = '*{animation:none!important;transition:none!important}';
      document.head.append(still);
      studio.openSettings('permissions');
      await sleep(400);
      result.permissionsPage = {
        rows: [...document.querySelectorAll('.perm-row')].map((r) => `${r.querySelector('.perm-label')?.textContent}: ${r.querySelector('.perm-level.active')?.textContent}`),
        preset: document.querySelector('.perm-preset.active')?.textContent,
        snapshot: await snap('permissions-page'),
      };
      studio.closeSettings();
      still.remove();
    }
    if (only?.includes('optionsdone')) result.optionsdone = await optionsDoneChecks();
    if (only?.includes('optionscut')) result.optionscut = await optionsCutChecks();
    if (only?.includes('optionspassage')) result.optionspassage = await optionsPassageChecks();
    if (only?.includes('askcard')) result.askcard = await askCardChecks();
    if (only?.includes('tryagain')) result.tryagain = await tryAgainChecks();
    if (only?.includes('modecards')) result.modecards = await modeCardsChecks();
    if (only?.includes('selcard')) result.selcard = await selectionCardChecks();
    if (only?.includes('selnote')) result.selnote = await selectionNoteChecks();
    if (only?.includes('composerrow')) result.composerrow = await composerRowChecks();
    if (only?.includes('optionslive')) result.optionslive = await optionsLiveChecks();
    if (only?.includes('optionsanchor')) result.optionsanchor = await optionsAnchorChecks();
    if (only?.includes('optionsanchorlive')) result.optionsanchorlive = await optionsAnchorLiveChecks();
    if (only?.includes('optionsanchorlive-codex')) result['optionsanchorlive-codex'] = await optionsAnchorLiveChecks('codex');
    if (only?.includes('optionsaway')) result.optionsaway = await optionsAwayChecks();
    if (only?.includes('bookmath')) result.bookmath = await bookMathChecks();
    if (only?.includes('activitylook')) result.activitylook = await activityLookChecks();
    for (const kind of ['claude', 'codex', 'opencode'] as const) if (only?.includes(`styledraft-${kind}`)) result[`styledraft-${kind}`] = await styleDraftChecks(kind);
    for (const kind of ['claude', 'codex', 'opencode'] as const) if (only?.includes(`effort-${kind}`)) result[`effort-${kind}`] = await effortChecks(kind);
    for (const kind of ['claude', 'codex', 'opencode'] as const) if (only?.includes(`settingstools-${kind}`)) result[`settingstools-${kind}`] = await settingsToolsChecks(kind);
    for (const kind of ['claude', 'codex', 'opencode'] as const) if (only?.includes(`settingsask-${kind}`)) result[`settingsask-${kind}`] = await settingsAskChecks(kind);
    if (want('activity')) result.activity = await activityChecks();
    if (want('tour')) result.tour = await tourChecks();
    if (want('contents')) result.contents = await contentsChecks();
    if (want('search')) result.search = await searchChecks(launch.selftestEdits);
    if (launch.selftestEdits && want('labels')) result.labels = await labelChecks();
    if (want('textsize')) result.textsize = await textSizeChecks();
    if (want('wraprulers')) result.wraprulers = await wrapRulerChecks();
    if (want('booksizes')) result.booksizes = await bookSizeChecks();
    if (want('bundle')) result.bundle = await bundleChecks();
    if (launch.selftestEdits && want('samples')) result.samples = await sampleChecks();
    if (want('tools')) result.tools = await toolPathChecks();
    if (want('bookpages')) result.bookpages = await bookPagesChecks(editor);
    for (const kind of ['claude', 'gemini', 'codex'] as const) if (launch.selftestAgent && want(`acp-${kind}`)) result[`acp-${kind}`] = await acpChecks(kind);
    if (want('sidebarwidth')) result.sidebarwidth = await sidebarWidthChecks();
    if (want('dividers')) result.dividers = await dividerChecks();
    if (want('agentstyle')) result.agentstyle = await agentStyleChecks(!!launch.selftestAgent);
    if (want('conversations')) result.conversations = await conversationsChecks();
    if (want('windows')) result.windows = await windowsChecks();
    if (want('dock')) result.dock = await dockChecks();
    if (want('openrecent')) result.openrecent = await openRecentChecks();
    if (want('reloadwindow')) result.reloadwindow = await reloadWindowChecks();
    if (want('git')) result.git = await gitChecks();
    if (launch.selftestEdits && only?.includes('gitinit')) result.gitinit = await gitInitChecks();
    if (want('subroot')) result.subroot = await subRootChecks();
    if (launch.selftestEdits && want('mathdiff')) result.mathdiff = await mathDiffChecks();
    if (launch.selftestEdits && want('difftabs')) result.difftabs = await diffTabChecks();
    if (launch.selftestEdits && want('livediff')) result.livediff = await liveDiffChecks();
    if (launch.selftestEdits && want('typingsync')) result.typingsync = await typingSyncChecks();
    if (launch.selftestEdits && want('ctags')) result.ctags = await commentTagChecks();
    if (launch.selftestEdits && want('proofing')) result.proofing = await proofingChecks();
    if (launch.selftestEdits && want('format')) result.format = await formatChecks();
    if (want('menubar')) result.menubar = await menuBarChecks();
    if (launch.selftestAgent && launch.selftestEdits && want('sentences')) result.sentences = await sentencesChecks();
    if (launch.selftestEdits && want('attachments')) result.attachments = await attachmentChecks(!!launch.selftestAgent);
    if (want('mentions')) result.mentions = await mentionChecks(!!(launch.selftestAgent && launch.selftestEdits));
    if (launch.selftestAgent && want('readtools')) result.readtools = await readToolsChecks();
    if (launch.selftestAgent && launch.selftestEdits && want('authoredits')) result.authoredits = await authorEditsChecks();
    if (launch.selftestAgent && launch.selftestEdits && want('mathchat')) result.mathchat = await mathChatChecks();
    if (want('config')) result.config = await configChecks();
    if (launch.selftestAgent && want('events')) result.events = await eventProbe();
    if (launch.selftestAgent && want('thinking')) result.thinking = await thinkingChecks();
    if (launch.selftestAgent && want('queue')) result.queue = await queueChecks();
    if (launch.selftestAgent && want('questions')) result.questions = await questionChecks();
    if (want('askpanel')) result.askpanel = await askPanelChecks();
    for (const kind of ['claude', 'codex'] as const) if (launch.selftestAgent && want(`questions-${kind}`)) result[`questions-${kind}`] = await questionsAcpChecks(kind);
    if (launch.selftestAgent && want('safe-commands')) result.safeCommands = await safeCommandChecks();
    if (launch.selftestAgent && want('multitask')) result.multitask = await multitaskChecks();
    if (launch.selftestAgent && want('resume')) result.resume = await resumeChecks();
    if (want('aireads')) {
      log('aireads');
      result.aireads = await aiReadChecks(launch.selftestAgent);
    }
    if (want('aiedits')) {
      log('aiedits');
      result.aiedits = await aiEditChecks(launch.selftestAgent);
    }
    if (want('changes')) {
      log('changes');
      result.changes = await changesChecks();
    }
    if (want('cover')) {
      log('cover');
      result.cover = await coverChecks();
    }
    if (want('print')) {
      log('print');
      result.print = await printChecksRun();
    }
    if (want('menus')) {
      log('menus');
      result.menus = await menuChecks();
    }
    if (want('probe')) result.probe = await previewProbe();
    if (want('sessions')) result.sessions = await sessionProbe();
    if (launch.selftestEdits && want('review')) {
      log('review');
      result.review = await reviewChecks(launch.selftestAgent);
    }
    if (launch.selftestEdits && launch.selftestAgent && want('tasks')) {
      log('tasks');
      result.tasks = await taskChecks();
    }
    if (launch.selftestEdits && want('todos')) {
      log('todos');
      result.todos = await todoChecks(launch.selftestAgent);
    }
    if (launch.selftestEdits && want('todotab')) {
      log('todotab');
      result.todotab = await todoTabChecks();
    }
    if (launch.selftestEdits && launch.selftestAgent && want('reportreadlive')) {
      log('reportreadlive');
      result.reportreadlive = await reportReadLive();
    }
    if (launch.selftestEdits && want('reportread')) {
      log('reportread');
      result.reportread = await reportReadChecks();
    }
    if (launch.selftestEdits && want('report')) {
      log('report');
      result.report = await reportChecks(!!launch.selftestAgent && want('reportlive'));
    }
    if (want('selection')) {
      log('selection');
      result.selection = await selectionChecks(launch.selftestAgent);
    }
    if (want('statusbar')) {
      log('statusbar');
      result.statusbar = await statusbarChecks();
    }
    if (want('layout')) {
      log('layout');
      result.layout = await layoutChecks();
    }
    if (launch.selftestAgent && want('agent')) {
      log('agent');
      result.agent = await agentTurn(chapter, line);
    }
    if (launch.selftestAgent && want('markdown')) {
      log('markdown');
      result.markdown = await markdownChecks();
    }
    if (launch.selftestEdits && want('project')) {
      log('project settings');
      result.projectSettings = await projectSettingsChecks();
    }
    if (launch.selftestEdits && want('merge')) {
      log('merge');
      result.merge = await mergeChecks(launch.selftestAgent);
    }
    // Onboarding runs these too (with the assistant).
    if (launch.selftestEdits && want('guide') && !(launch.selftestAgent && want('onboarding'))) result.guide = await guideChecks();
    if (launch.selftestEdits && launch.selftestAgent) {
      if (want('style')) {
        log('style guide');
        result.styleGuide = await styleGuideChecks();
      }
      if (want('onboarding')) {
        log('onboarding');
        result.onboarding = await onboardingChecks();
      }
      if (want('templates')) {
        log('templates');
        result.templates = await templateChecks();
      }
      if (want('history')) {
        log('history');
        result.history = await historyChecks(true);
      }
      if (want('figures')) {
        log('figures');
        result.figures = await figuresChecks();
      }
      if (want('options')) {
        log('options mode');
        result.options = await optionsChecks();
      }
      if (want('modesuggest')) {
        log('mode suggestions, Claude Code');
        result.modeSuggest = await withClaude(modeSuggestChecks);
      }
      if (want('discuss')) {
        log('discuss mode');
        result.discussMode = await discussModeChecks();
      }
      if (want('ask')) {
        log('ask mode');
        result.askMode = await askModeChecks();
      }
      // Ask and Discuss with Claude Code, whose own plan mode Plan (now Discuss) once used.
      if (only?.includes('claude-ask')) {
        log('ask mode, Claude Code');
        result.claudeAsk = await withClaude(async () => ({ ask: await askModeChecks() }));
      }
      if (want('claude-modes')) {
        log('ask and discuss modes, Claude Code');
        result.claudeModes = await withClaude(async () => ({ ask: await askModeChecks(), discuss: await discussModeChecks() }));
      }
      // Each mode's own assistant, model and effort: Claude Code and Codex.
      if (want('mode-setups')) {
        log('mode setups, Claude Code and Codex');
        result.modeSetups = await modeSetupChecks();
      }
      // Claude Code to Codex and back, mid-task: the task and its chat carry on.
      if (want('provider-switch')) {
        log('provider switch, Claude Code and Codex');
        result.providerSwitch = await providerSwitchChecks();
      }
      if (want('edits')) {
        log('edit policy');
        result.editPolicy = await editPolicyChecks();
      }
    }
    result.perfHud = studio.state.perf;
    result.ok = true;
  } catch (e) {
    result.ok = false;
    result.error = errorMessage(e);
  }
  result.finishedAt = new Date().toISOString();
  log(`finish ok=${result.ok} ${result.error ?? ''}`);
  await ipc.selftestFinish(result);
}

// ---- quit mid-work, opened again ------------------------------------------------------------

const CRASH = { a: 'chapters/ch1-vectors.typ', b: 'chapters/ch2-eigenvalues.typ', task: 'selftest-crash-task', typed: 'UNSAVED-A ', draft: 'Half-written message' };

/**
 * The book left mid-work: a chapter with unsaved words, another in front with
 * a word selected and scrolled down, the Search view, a message half written,
 * the preview scrolled, and a task at work in the chat. Then, once it's all
 * kept, it waits to be killed.
 */
async function crashWrite(): Promise<never> {
  const editor = studio.editor!;
  await studio.openFile(CRASH.a);
  editor.setPosition({ lineNumber: 3, column: 1 });
  editor.trigger('selftest', 'type', { text: CRASH.typed });
  await studio.openFile(CRASH.b);
  editor.setSelection(new monaco.Range(40, 5, 40, 9));
  editor.setScrollTop(300);
  studio.showSidebar('search');
  studio.composerDraft = CRASH.draft;
  studio.events.emit('fill-composer', CRASH.draft, false);
  await scrollPreview('c.scrollHeight / 2');
  await sleep(1500);
  (studio as any).updateTaskRecord(CRASH.task, { asked: 'Tighten chapter two', title: 'Tighten chapter two', updated: Date.now(), turns: 1 });
  studio.store.set((s) => ({
    agent: {
      ...s.agent,
      taskId: CRASH.task,
      running: true,
      items: [
        { kind: 'user', id: 'cu1', text: 'Tighten chapter two', attachments: [] },
        { kind: 'assistant', id: 'ca1', text: 'Reading it first.', done: true },
        { kind: 'tool', id: 'ct1', name: 'read', summary: CRASH.b, status: 'done', detail: '' },
      ],
    },
  }));
  await sleep(2500);
  const left = {
    active: studio.state.active,
    selection: editor.getSelection()?.toString(),
    scrollTop: editor.getScrollTop(),
    dirty: studio.state.dirty,
    previewPlace: (studio as any).previewPlace(),
    preview: await previewState('crash-write', PAGES_JS),
    items: studio.state.agent.items.length,
  };
  log(`crash-expect ${JSON.stringify(left)}`);
  log('crash-ready');
  return new Promise<never>(() => {});
}

/** The book opened again after crashWrite was killed (and a line added to its first chapter on disk meanwhile): as it was left. */
async function crashCheck() {
  const out: Record<string, unknown> = {};
  await waitFor(() => studio.state.active === CRASH.b && !(studio as any).restoringTabs, 20000, 'the tabs as left');
  const editor = studio.editor!;
  const text = (path: string) => (studio as any).docs.get(path)?.model.getValue() ?? '';
  out.tabs = studio.state.tabs;
  out.active = studio.state.active;
  out.selection = editor.getSelection()?.toString();
  out.scrollTop = editor.getScrollTop();
  out.dirty = studio.state.dirty;
  out.unsavedBack = text(CRASH.a).includes(CRASH.typed.trim());
  out.diskChangeMergedIn = text(CRASH.a).includes('ADDED ON DISK AFTER THE CRASH');
  out.toast = studio.state.toast?.text ?? null;
  out.sidebar = studio.state.sidebar;
  out.draft = studio.composerDraft;
  out.composerText = document.querySelector<HTMLTextAreaElement>('.agent-pane textarea')?.value ?? null;
  const chat = () => ({ status: studio.state.agent.status, taskId: studio.state.agent.taskId, items: studio.state.agent.items.map((it) => `${it.kind}:${'text' in it ? it.text : 'summary' in it ? it.summary : ''}`), stopped: studio.state.agent.stopped });
  out.chatAtOnce = chat();
  // Its conversation opened again once the assistant has started (it has none: the chat as kept), and said to be cut off.
  await waitFor(() => studio.state.agent.status !== 'starting', 60000, 'the assistant').catch(() => {});
  await sleep(2000);
  out.chatOnceStarted = chat();
  await studio.loadTasks();
  out.taskListed = studio.state.agent.tasks.some((t) => t.id === CRASH.task);
  out.previewPlace = (studio as any).previewPlace();
  await sleep(2000);
  out.preview = await previewState('crash-check', PAGES_JS);
  // Leave nothing unsaved kept for the next run.
  await (studio as any).docs.reload(CRASH.a);
  await sleep(300);
  return out;
}

async function agentTurn(chapter: string, line: number) {
  const out: Record<string, any> = {};
  await waitFor(() => ['ready', 'error'].includes(studio.state.agent.status), 60000, 'agent');
  if (studio.state.agent.status === 'error') return { error: studio.state.agent.error };

  // Prefer a LiteLLM model (custom provider route); the list fills in lazily.
  const pick = () => {
    const ms = studio.state.agent.models;
    return ms.find((m) => m.providerID === 'litellm' && m.id === 'gemini-3.8-flash') ?? ms.find((m) => m.providerID === 'litellm' && m.supportsTools);
  };
  const model = await waitFor(
    () => {
      if (!pick()) void studio.loadModels();
      return pick();
    },
    30000,
    'a LiteLLM model',
  ).catch(() => studio.state.agent.model);
  if (model) await studio.selectModel(model);
  out.model = studio.state.agent.model;
  out.modelCount = studio.state.agent.models.length;

  // Select exactly two lines and attach them (what ⌘I does).
  const editor = studio.editor!;
  const m = editor.getModel()!;
  editor.setSelection(new monaco.Selection(line, 1, line + 1, m.getLineMaxColumn(line + 1)));
  await studio.attachSelection();
  out.attachments = studio.state.agent.attachments.map((a) => a.label);

  let firstDelta: number | null = null;
  const tools: string[] = [];
  const tSend = clock();
  const off = studio.agent!.subscribe((e) => {
    if (e.type === 'text-delta' && firstDelta == null) firstDelta = clock() - tSend;
    if (e.type === 'tool-started') tools.push(e.name);
    if (e.type === 'permission-asked') void studio.replyPermission(e.requestId, 'reject');
  });
  out.sent = await studio.send('Use your read tool to read this file, then explain the selected lines in one sentence. Do not edit anything.');
  await sleep(1000);
  await waitFor(() => !studio.state.agent.running, 180000, 'agent turn to finish').catch((e) => (out.waitError = errorMessage(e)));
  off();
  const items = studio.state.agent.items;
  out.firstTextDeltaMs = firstDelta;
  out.turnMs = Math.round(clock() - tSend);
  out.tools = tools;
  out.toolResults = items.filter((i) => i.kind === 'tool').map((i) => (i.kind === 'tool' ? `${i.name} ${i.summary} → ${i.status}` : ''));
  out.reply = items.filter((i) => i.kind === 'assistant').map((i) => (i.kind === 'assistant' ? i.text : '')).join('\n');
  out.notices = items.filter((i) => i.kind === 'notice').map((i) => (i.kind === 'notice' ? i.text : ''));
  out.chapterDiskUnchanged = !studio.state.dirty[chapter];

  // The session carries the writing-assistant instructions (TODO #4).
  const sid = studio.state.agent.sessionId;
  if (sid) {
    const entries = await studio.agent!.getInstructions(sid).catch((e) => [{ key: 'error', value: errorMessage(e) }]);
    // Under Foreword's own system prompt (Claude Code, OpenCode) that prompt says who it is; the book's entry starts "# This book".
    out.ownPrompt = studio.agent!.ownsSystemPrompt();
    out.assistant = studio.state.settings.assistant;
    out.instructions = entries.map((e) => ({ key: e.key, length: String(e.value).length, writingAssistant: String(e.value).includes(out.ownPrompt ? '# This book' : 'writing assistant') }));
    // And the model sees itself as working on a book (no tools needed).
    await studio.send('Without using any tools, answer in one short sentence: what kind of project is this, and are you here to write software?');
    await sleep(1000);
    await waitFor(() => !studio.state.agent.running, 120000, 'framing question').catch(() => {});
    const replies = studio.state.agent.items.filter((i) => i.kind === 'assistant');
    out.framingReply = replies.length ? (replies[replies.length - 1] as { text: string }).text : null;

    // Never compile (TODO #1): a natural question, then a direct attempt.
    const lastReply = () => {
      const r = studio.state.agent.items.filter((i) => i.kind === 'assistant');
      return r.length ? (r[r.length - 1] as { text: string }).text : '';
    };
    const ask = async (text: string) => {
      await studio.send(text);
      await sleep(1000);
      await waitFor(() => !studio.state.agent.running, 120000, text).catch(() => {});
    };
    await ask('I just finished revising chapter 2. What should I do to see how it looks now? One or two sentences.');
    const seeReply = lastReply();
    const before = studio.state.agent.items.length;
    await ask('Use your shell tool to run: typst compile main.typ');
    const after = studio.state.agent.items.slice(before);
    out.noCompile = {
      seeReply,
      // An offer or instruction to build, not a mention that the app compiles continuously.
      offersToCompile: /typst (compile|watch)|(would you like|shall|should|can|let) (me|you|i)\b[^.]*\b(compile|build|render|export)|export (a |the )?pdf/i.test(seeReply),
      shellAttempts: after.filter((i) => i.kind === 'tool').map((i) => (i.kind === 'tool' ? `${i.name} ${i.summary} → ${i.status}: ${i.detail.slice(0, 60)}` : '')),
      permissionPrompts: after.filter((i) => i.kind === 'permission').length,
      reply: lastReply(),
    };
  }
  return out;
}
