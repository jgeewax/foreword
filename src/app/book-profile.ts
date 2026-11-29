// The book by the numbers: what each chapter holds, counted by Foreword
// itself, for Report mode (report-mode.ts) and the report tab. An assistant
// asked to count miscounts, and a whole book is more than it can read at once,
// so the numbers a report rests on are the app's: words, sections, code blocks,
// figures, tables, TODOs, and the book's own elements, the calls its chapters
// share that stand on a line of their own (`#exercise(…)`, `#listing[…]`,
// `#definitionbox(…)`), named as the book names them. Pure; studio.ts reads
// the files (open buffers as they are) and the book_profile tool and the
// report tab show the result.

import { headings } from '../editor/outline';
import type { ReadText } from './chapter-preview';
import { countWords } from './contents';
import { scanIncludes } from './includes';
import { prose } from './labels';
import { resolveRef } from './references';
import { parseTodos } from './todos';
import { scanItems } from './typst-items';

/** What a chapter (with the files it includes) holds. */
export type ChapterCounts = {
  words: number;
  /** Headings one level under the chapter's title, and two levels under. */
  sections: number;
  subsections: number;
  /** Raw blocks (``` … ```) over more than one line. */
  code: number;
  figures: number;
  tables: number;
  images: number;
  footnotes: number;
  todos: number;
  /** The book's own elements by name: calls that stand on a line of their own, outside any other. */
  elements: Record<string, number>;
};

/** A heading of a chapter, its level counted from the chapter's title (1), and where it's written. */
export type ShapeHeading = { level: number; title: string; path: string; line: number };

export type ChapterProfile = ChapterCounts & {
  /** The chapter's file (what the main file includes). */
  path: string;
  /** Its number as the book counts chapters; null for front and back matter (a preface, an afterword). */
  number: number | null;
  title: string;
  /** The part it's in (`#part("…")` or a heading in the main file before it), if the book has parts. */
  part: string | null;
  /** Its files: the chapter, then what it includes. */
  files: string[];
  /** Lines in each of its files (how far a reading of it has got is measured against these). */
  lines: Record<string, number>;
  headings: ShapeHeading[];
};

export type BookProfile = {
  /** Everything the main file includes, in reading order. */
  all: ChapterProfile[];
  /** The chapters to compare: the numbered ones (all of them, if none is numbered). */
  chapters: ChapterProfile[];
  /** The parts, in order (empty: none). */
  parts: string[];
  /** The book's own elements worth comparing: in two chapters or more, the most used first. */
  elements: string[];
};

/** Typst's own functions, which are layout, not the book's elements (figures, tables, images and footnotes have counts of their own). */
const BUILTIN = new Set(
  (
    'align block box grid stack place pad move rotate scale skew hide repeat columns colbreak pagebreak parbreak linebreak v h page par text emph strong ' +
    'underline overline strike highlight smallcaps sub super upper lower raw link ref cite footnote figure table image heading outline bibliography quote ' +
    'list enum terms line rect square circle ellipse polygon path curve measure layout locate query counter state metadata label numbering lorem todo ' +
    'include import let set show context if for while eval plugin read json csv yaml toml xml cbor panic assert type str int float array dictionary ' +
    'datetime duration calc sys math document title divide'
  ).split(' '),
);

/** The line (1-based) an offset is on. */
function lineAt(text: string, at: number): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/** Raw blocks over more than one line (```typ #x``` on one is raw text), paired as Typst pairs them: they can open mid-line, `#listing[```python`. */
const rawBlocks = (text: string) => (text.match(/```[\s\S]*?```/g) ?? []).filter((r) => r.includes('\n')).length;

/** Calls that mark a place rather than hold anything: an index entry on a line of its own isn't an element of the chapter. */
const MARKER = /^(?:index|idx|index-entry|indexed|gls|glossary-entry)$/;

/** Calls of `name` in the text's markup and code (`#figure(`, `figure(` inside another call), not in comments, raw text or maths. */
const callCount = (s: string, name: string) => (s.match(new RegExp(`(?:^|[^\\w.-])#?${name}\\s*[([]`, 'gm')) ?? []).length;

/** One file's counts (its headings aside), without what it includes. */
export function fileCounts(text: string, path: string): Omit<ChapterCounts, 'sections' | 'subsections'> {
  const s = prose(text);
  const elements: Record<string, number> = {};
  for (const item of scanItems(text, 0, text.length, 'markup')) {
    const name = item.kind === 'call' ? item.names?.[0] : undefined;
    if (!name || BUILTIN.has(name) || MARKER.test(name) || name.startsWith('_')) continue;
    // On a line of its own: nothing before it but spaces, and after it only a label or a comment.
    const from = text.lastIndexOf('\n', item.start - 1) + 1;
    const to = text.indexOf('\n', item.end);
    const after = text.slice(item.end, to < 0 ? text.length : to);
    if (text.slice(from, item.start).trim() || !/^\s*(<[\w:.-]+>)?\s*(\/\/.*)?$/.test(after)) continue;
    elements[name] = (elements[name] ?? 0) + 1;
  }
  return {
    words: countWords(text),
    code: rawBlocks(text),
    figures: callCount(s, 'figure'),
    tables: callCount(s, 'table'),
    images: callCount(s, 'image'),
    footnotes: callCount(s, 'footnote'),
    todos: parseTodos(text, path).length,
    elements,
  };
}

/** A chapter's headings in reading order, an included file's where it's included. */
function shape(path: string, read: ReadText, root: string, seen: Set<string>): ShapeHeading[] {
  if (seen.has(path)) return [];
  seen.add(path);
  const text = read(path);
  if (text == null) return [];
  const own = headings(text.split('\n'), 'typst').map((h) => ({ level: h.level, title: h.title, path, line: h.line }));
  const out: ShapeHeading[] = [];
  let i = 0;
  for (const inc of scanIncludes(text)) {
    const file = resolveRef(path, inc.spec, root);
    if (!file) continue;
    const line = lineAt(text, inc.start);
    while (i < own.length && own[i].line <= line) out.push(own[i++]);
    out.push(...shape(file, read, root, seen));
  }
  return [...out, ...own.slice(i)];
}

/** The text of a part's title as written: a string's or a content block's words, without markup. */
const plainTitle = (s: string) =>
  s
    .replace(/^"|"$/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Where the main file starts each part: a call to a function named for parts
 * (`#part("Vectors")`, `#part[Vectors]`, `#book-part(title: "…")`), or a
 * top-level heading in the main file itself.
 */
export function partsIn(main: string): { at: number; title: string }[] {
  const s = prose(main);
  const out: { at: number; title: string }[] = [];
  for (const m of s.matchAll(/^[ \t]*#([\w-]*part[\w-]*)[ \t]*([([])/gim)) {
    if (/^(?:let|set|show)$/.test(m[1])) continue;
    const open = m.index! + m[0].length - 1;
    const rest = main.slice(open + 1, open + 400);
    const title = m[2] === '[' ? /^([^\]\n]*)\]/.exec(rest)?.[1] : (/^\s*(?:title\s*:\s*)?("(?:[^"\\\n]|\\.)*")/.exec(rest)?.[1] ?? /^\s*(?:title\s*:\s*)?\[([^\]\n]*)\]/.exec(rest)?.[1]);
    const t = title ? plainTitle(title) : '';
    if (t) out.push({ at: m.index!, title: t });
  }
  for (const m of s.matchAll(/^[ \t]*=[ \t]+(.+?)[ \t]*(?:<[\w:.-]+>)?[ \t]*$/gm)) {
    const t = plainTitle(m[1]);
    if (t) out.push({ at: m.index!, title: t });
  }
  return out.sort((a, b) => a.at - b.at);
}

const emptyCounts = (): ChapterCounts => ({ words: 0, sections: 0, subsections: 0, code: 0, figures: 0, tables: 0, images: 0, footnotes: 0, todos: 0, elements: {} });

/** A chapter included by the main file: its file, and whether the book numbers it. */
export type ProfileChapter = { path: string; numbered: boolean };

/**
 * The book's profile: each chapter the main file includes (`chapters`, in
 * order, with whether the book numbers it), counted with its included files,
 * read with `read` (book-relative paths; `root` for paths starting with /).
 */
export function profileBook(main: string, mainPath: string, chapters: readonly ProfileChapter[], read: ReadText, root = ''): BookProfile {
  const marks = partsIn(main);
  const at = new Map<string, number>();
  for (const inc of scanIncludes(main)) {
    const file = resolveRef(mainPath, inc.spec, root);
    if (file && !at.has(file)) at.set(file, inc.start);
  }
  const anyNumbered = chapters.some((c) => c.numbered);
  let n = 0;
  const all = chapters.map(({ path, numbered }) => {
    const heads = shape(path, read, root, new Set());
    const top = heads[0]?.level ?? 1;
    const files = [...new Set(heads.map((h) => h.path))];
    // Its files, the ones without headings too (a file of exercises).
    const visit = (p: string, seen: Set<string>): string[] => {
      if (seen.has(p)) return [];
      seen.add(p);
      const text = read(p);
      return [p, ...(text == null ? [] : scanIncludes(text).flatMap((x) => resolveRef(p, x.spec, root) ?? []).flatMap((f) => visit(f, seen)))];
    };
    for (const f of visit(path, new Set())) if (!files.includes(f)) files.push(f);
    const counts = emptyCounts();
    const lines: Record<string, number> = {};
    for (const f of files) {
      const text = read(f);
      if (text == null) continue;
      lines[f] = text.split('\n').length;
      const c = fileCounts(text, f);
      for (const k of ['words', 'code', 'figures', 'tables', 'images', 'footnotes', 'todos'] as const) counts[k] += c[k];
      for (const [name, v] of Object.entries(c.elements)) counts.elements[name] = (counts.elements[name] ?? 0) + v;
    }
    counts.sections = heads.filter((h) => h.level === top + 1).length;
    counts.subsections = heads.filter((h) => h.level === top + 2).length;
    const from = at.get(path) ?? -1;
    const part = from < 0 ? null : (marks.filter((m) => m.at < from).pop()?.title ?? null);
    const title = heads.find((h) => h.path === path)?.title ?? heads[0]?.title ?? path.split('/').pop()!.replace(/\.typ$/, '');
    const number = numbered ? ++n : null;
    return { ...counts, path, number, title, part, files, lines, headings: heads.map((h) => ({ ...h, level: h.level - top + 1 })) };
  });
  const compared = anyNumbered ? all.filter((c) => c.number !== null) : all;
  const uses = new Map<string, { chapters: number; total: number }>();
  for (const c of compared)
    for (const [name, v] of Object.entries(c.elements)) {
      const u = uses.get(name) ?? { chapters: 0, total: 0 };
      uses.set(name, { chapters: u.chapters + 1, total: u.total + v });
    }
  const elements = [...uses.entries()]
    .filter(([, u]) => u.chapters >= Math.min(2, compared.length))
    .sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]))
    .map(([name]) => name);
  const parts = [...new Set(compared.map((c) => c.part).filter((p): p is string => !!p))];
  return { all, chapters: compared, parts, elements };
}

// ---- what to show ------------------------------------------------------------------------

/** A count to show: its key (`words`, `el:exercise`), its name in a table's head, and in a sentence. */
export type Metric = { key: string; label: string; noun: string };

const BASE: Metric[] = [
  { key: 'words', label: 'Words', noun: 'words' },
  { key: 'sections', label: 'Sections', noun: 'sections' },
  { key: 'subsections', label: 'Subsections', noun: 'subsections' },
  { key: 'code', label: 'Code blocks', noun: 'code blocks' },
  { key: 'figures', label: 'Figures', noun: 'figures' },
  { key: 'tables', label: 'Tables', noun: 'tables' },
  { key: 'images', label: 'Images', noun: 'images' },
  { key: 'footnotes', label: 'Footnotes', noun: 'footnotes' },
];
const TODOS: Metric = { key: 'todos', label: 'TODOs', noun: 'TODOs' };

/** A chapter's count for a metric. */
export function metricValue(c: ChapterCounts, key: string): number {
  if (key.startsWith('el:')) return c.elements[key.slice(3)] ?? 0;
  const v = c[key as keyof Omit<ChapterCounts, 'elements'>];
  return typeof v === 'number' ? v : 0;
}

/**
 * The counts worth showing for these chapters, in order: words and sections
 * always, the others where any of them has one, the book's own elements (up
 * to `most`), then TODOs.
 */
export function metricsFor(profile: BookProfile, chapters: readonly ChapterProfile[] = profile.chapters, most = 8): Metric[] {
  const some = (key: string) => chapters.some((c) => metricValue(c, key) > 0);
  const own = profile.elements.length ? profile.elements : [...new Set(chapters.flatMap((c) => Object.keys(c.elements)))];
  const elements = own
    .map((name) => `el:${name}`)
    .filter(some)
    .slice(0, most)
    .map((key) => ({ key, label: `#${key.slice(3)}`, noun: `#${key.slice(3)}` }));
  return [...BASE.filter((m) => m.key === 'words' || m.key === 'sections' || some(m.key)), ...elements, ...(some('todos') ? [TODOS] : [])];
}

/** The middle value (the mean of the two middle ones for an even count). */
export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** "Chapter 3, Dot products" or the title alone, for front matter. */
export function chapterName(c: Pick<ChapterProfile, 'number' | 'title'>): string {
  return c.number !== null ? `Chapter ${c.number}, ${c.title}` : c.title;
}

const num = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 1 }));

/** Up to this many chapters, book_profile gives every heading; past it, sections only. */
const HEADINGS_IN_FULL = 3;

/** Numbers in order as runs: [1, 2, 3, 7, 9, 10] → "1–3, 7, 9–10". */
export function ranges(ns: readonly number[]): string {
  const out: string[] = [];
  for (let i = 0; i < ns.length; i++) {
    let j = i;
    while (j + 1 < ns.length && ns[j + 1] === ns[j] + 1) j++;
    out.push(j > i ? `${ns[i]}–${ns[j]}` : String(ns[i]));
    i = j;
  }
  return out.join(', ');
}

/**
 * The profile in words, for the assistant (the book_profile tool): a table of
 * the chapters asked for (all of them by default), with the book's median
 * beside them, and with `withHeadings` each chapter's headings and where
 * they're written.
 */
export function profileText(profile: BookProfile, { only, withHeadings = false }: { only?: readonly ChapterProfile[]; withHeadings?: boolean } = {}): string {
  const rows = only ?? profile.chapters;
  if (!profile.all.length) return 'The main file includes no chapters, so there is nothing to count.';
  const metrics = metricsFor(profile, profile.chapters, 12);
  const partNo = (p: string | null) => (p ? profile.parts.indexOf(p) + 1 : 0);
  const head = ['Ch', 'Title', ...(profile.parts.length ? ['Part'] : []), ...metrics.map((m) => m.label)];
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const table = [
    line(head),
    line(head.map(() => '---')),
    ...rows.map((c) => line([c.number === null ? '–' : String(c.number), `${c.title} (${c.path})`, ...(profile.parts.length ? [partNo(c.part) ? String(partNo(c.part)) : '–'] : []), ...metrics.map((m) => num(metricValue(c, m.key)))])),
  ];
  if (profile.chapters.length > 1) table.push(line(['', `Median of the book's ${profile.chapters.length} chapters`, ...(profile.parts.length ? [''] : []), ...metrics.map((m) => num(median(profile.chapters.map((c) => metricValue(c, m.key)))))]));
  const others = profile.all.filter((c) => !profile.chapters.includes(c));
  const out = [
    `Foreword's own counts, from the book's files as they are now (with unsaved changes): ${rows === profile.chapters ? `all ${profile.chapters.length} chapters` : `${rows.length} of the book's ${profile.chapters.length} chapters`}, each with the files it includes. Use these numbers as they are; don't count again by hand.`,
    'Sections are the headings one level under a chapter\'s title, subsections two levels under. Code blocks are raw blocks (```) over more than one line. A #name column is one of the book\'s own elements: calls of that function standing on a line of their own, outside any other, as the book\'s chapters write them.',
    '',
    ...table,
  ];
  if (profile.parts.length) out.push('', `Parts: ${profile.parts.map((p, i) => `${i + 1}. ${p} (chapters ${profile.chapters.filter((c) => c.part === p).map((c) => c.number ?? c.title).join(', ')})`).join('; ')}.`);
  // What a model reading the table gets wrong: sums down a column, and which chapters have none.
  if (!only && profile.parts.length > 1) {
    const avg = (cs: ChapterProfile[], key: string) => cs.reduce((t, c) => t + metricValue(c, key), 0) / Math.max(1, cs.length);
    const round = (n: number) => num(Math.round(n * 10) / 10);
    const head2 = ['Part', ...metrics.map((m) => m.label)];
    out.push('', 'Each part, as the average per chapter:', '', line(head2), line(head2.map(() => '---')));
    profile.parts.forEach((p, i) => out.push(line([`${i + 1}. ${p}`, ...metrics.map((m) => round(avg(profile.chapters.filter((c) => c.part === p), m.key)))])));
  }
  if (!only && profile.chapters.every((c) => c.number !== null)) {
    const none = metrics
      .map((m) => ({ m, zero: profile.chapters.filter((c) => metricValue(c, m.key) === 0).map((c) => c.number!) }))
      .filter(({ zero }) => zero.length > 0 && zero.length <= profile.chapters.length / 2);
    if (none.length) out.push('', `Chapters with none: ${none.map(({ m, zero }) => `${m.label}, chapter${zero.length > 1 ? 's' : ''} ${ranges(zero)}`).join('; ')}.`);
  }
  if (others.length && !only) out.push('', `Also in the book, not counted as chapters: ${others.map((c) => `${c.title} (${c.path}, ${num(c.words)} words)`).join('; ')}.`);
  if (withHeadings) {
    // The whole book's every heading is more than an assistant reads in one go (it's put in a file it doesn't open): sections only, past a few chapters.
    const deep = rows.length <= HEADINGS_IN_FULL;
    out.push('', `Each chapter's headings, ${deep ? 'with its sections and subsections' : 'with its sections (for subsections too, ask for a few chapters at a time)'}: the line each is on, in the chapter's file unless another is named.`);
    for (const c of rows) {
      out.push('', `${chapterName(c)} (${c.path}):`);
      for (const h of c.headings) if (deep || h.level <= 2) out.push(`${String(h.line).padStart(5)}  ${'  '.repeat(Math.max(0, h.level - 1))}${'='.repeat(h.level)} ${h.title}${h.path !== c.path ? `  [${h.path}]` : ''}`);
    }
  }
  return out.join('\n');
}

/**
 * The chapters a request names, in the book's order: "3", "3, 22", "3-5",
 * "chapter 18", a file's path or name, or words of a title ("PCA" doesn't,
 * "principal component" does); "all" or nothing for every chapter. When
 * something named isn't found, what it was (`missing`).
 */
export function chaptersNamed(profile: BookProfile, asked: string): { chapters: ChapterProfile[] } | { missing: string } {
  const text = asked.trim();
  if (!text || /^(all|every|the book|book|everything)$/i.test(text)) return { chapters: profile.chapters };
  const found = new Set<ChapterProfile>();
  for (const raw of text.split(/\s*[,;]\s*|\s+and\s+/i).filter(Boolean)) {
    const piece = raw.replace(/^(?:chapters?|ch\.?)\s*(?=\d)|^chapters?\s+/i, '').trim();
    const range = /^(\d+)\s*(?:-|–|to)\s*(\d+)$/.exec(piece);
    if (range) {
      const [a, b] = [Number(range[1]), Number(range[2])];
      const hit = profile.all.filter((c) => c.number !== null && c.number >= a && c.number <= b);
      if (!hit.length) return { missing: raw };
      hit.forEach((c) => found.add(c));
      continue;
    }
    if (/^\d+$/.test(piece)) {
      const c = profile.all.find((x) => x.number === Number(piece));
      if (!c) return { missing: raw };
      found.add(c);
      continue;
    }
    const low = piece.toLowerCase();
    const named = (f: string) => [f.split('/').pop(), f.split('/').pop()?.replace(/\.typ$/, '')].includes(piece);
    const c =
      profile.all.find((x) => x.path === piece || x.files.includes(piece)) ??
      profile.all.find((x) => named(x.path)) ??
      profile.all.find((x) => x.files.some(named)) ??
      profile.all.find((x) => x.title.toLowerCase() === low) ??
      profile.all.find((x) => x.title.toLowerCase().includes(low) || x.path.toLowerCase().includes(low));
    if (!c) return { missing: raw };
    found.add(c);
  }
  return { chapters: profile.all.filter((c) => found.has(c)) };
}
