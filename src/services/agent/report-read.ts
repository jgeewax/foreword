// The whole book read chapter by chapter, for a report (Report mode; the
// author's choice, 2026-11-29: a whole-book report reads every chapter). A
// book is more than an assistant reads at once, so Foreword has each chapter
// read in a conversation of its own, by the same assistant and model, read
// only, a few at a time, and sends their notes with the author's message: the
// report is written from them and Foreword's counts. Any assistant can do it,
// since Foreword runs the conversations. Pure; studio.ts runs them.
import { REMINDER_START } from './message-context';
import type { ModelInfo, ModelRef } from './types';

export const NOTES_INSTRUCTIONS = `# Reading one chapter for a report

Foreword is putting together a report on the author's whole book and has given you one of its chapters to read. In this conversation you must not edit, create, or delete files, or run commands that change anything. Read the chapter whole, with the files it includes, then reply with a notes block and nothing else. The report's writer reads every chapter's notes, not the chapters, so make them exact:

\`\`\`notes
holds: PCA from variance to eigenvectors, taught mostly through NumPy listings and their output.
opens: #chaptergoals, then a 50-feature customer dataset as the problem (line 16).
ends: Summary (line 523), then 11 exercises (line 538).
shape: 11 sections: motivation, variance, covariance, the components, their importance, reduction, geometry, limits, eigendecomposition, summary, exercises.
working: One 2D dataset runs through every step | chapters/ch18_pca.typ:40
not: "The scree plot" describes a plot that is never drawn | chapters/ch18_pca.typ:319
note: Its tone is breezier than the chapters around it ("truly elegant", line 26).
\`\`\`

- \`holds\`, \`opens\`, \`ends\`, \`shape\`: one line each, plainly, with line numbers where they help.
- \`working:\` and \`not:\` (up to four each): what works and what doesn't in this chapter, for the author's question, each ending \`| file:line\` with a line you read.
- \`note:\` (optional, up to three): anything else that bears on the question.

Notes only: no verdict on the whole book, no changes, nothing before or after the block.`;

/** The message that has one chapter read. */
export function notesMessage(question: string, c: { path: string; number: number | null; title: string }): string {
  const which = c.number !== null ? `chapter ${c.number}, “${c.title}”` : `“${c.title}”`;
  return `The author's question, for the whole book: ${question.trim()}\n\nRead ${which} (${c.path}) whole, with what it includes, and write its notes.`;
}

/** A chapter's notes from its reply: the ```notes block's lines, or the reply itself (trimmed) if it wrote none. */
export function notesOf(text: string): string {
  const m = /(?:^|\n)[ \t]*(`{3,}|~{3,})[ \t]*notes[ \t]*\n([\s\S]*?)\n[ \t]*\1[ \t]*(?:\n|$)/i.exec(text);
  const body = (m ? m[2] : text).trim();
  return body.length > 4000 ? `${body.slice(0, 3999)}…` : body;
}

/**
 * A chapter in the read, and how far it's got: its words and lines (what the
 * estimate and its progress go by), when its reading started and ended, how
 * many of its lines its reader has read, and whether it's writing its notes.
 */
export type ChapterRead = {
  path: string;
  number: number | null;
  title: string;
  state: 'waiting' | 'reading' | 'done' | 'failed';
  notes?: string;
  words?: number;
  lines?: number;
  started?: number;
  ended?: number;
  seen?: number;
  writing?: boolean;
};

/**
 * The chapter-by-chapter read in progress: its chapters, whether it's running,
 * done, or was cut short, and what it runs on (`reader`: the model and effort
 * reading the chapters, as the author reads them; `writer`: the effort the
 * report is written at, null for the conversation's own).
 */
export type BookRead = {
  question: string;
  chapters: ChapterRead[];
  state: 'reading' | 'done' | 'skimmed' | 'stopped';
  started: number;
  reader?: { model: string; effort: string | null };
  writer?: string | null;
  /** Reading speed from an earlier read on the same model and effort (words a second, each reader), for an estimate before this one's first chapter is done. */
  rate?: number;
};

/** How many chapters are read at once. */
export const READ_LANES = 3;

/** Names of the smaller, quicker models assistants offer, the likelier first. */
const FAST = [/\bhaiku\b/i, /\bflash\b(?!.*thinking)/i, /\bmini\b|-mini\b/i, /\bluna\b/i, /\blite\b/i, /\bnano\b/i, /\bsmall\b/i];

/** The assistant's faster, cheaper model for reading chapters (Haiku, Flash, Mini…), if it has one other than `current`. */
export function fastModel(models: readonly ModelInfo[], current: ModelRef | null): ModelInfo | null {
  const usable = models.filter((m) => m.supportsTools);
  for (const re of FAST) {
    const m = usable.find((x) => re.test(x.id) || re.test(x.name));
    if (m) return current && m.id === current.id && m.providerID === current.providerID ? null : m;
  }
  return null;
}

/** Each reader's speed so far, in words a second, from the chapters done (null: none yet). */
export function readRate(read: Pick<BookRead, 'chapters'>): number | null {
  const done = read.chapters.filter((c) => c.state === 'done' && c.words && c.started && c.ended && c.ended > c.started);
  if (!done.length) return null;
  const words = done.reduce((t, c) => t + c.words!, 0);
  const secs = done.reduce((t, c) => t + (c.ended! - c.started!) / 1000, 0);
  return words / secs;
}

/**
 * About how many seconds of reading are left, the readers working
 * `READ_LANES` at a time: each chapter at the speed measured so far (or an
 * earlier read's, `read.rate`), less what its reader has been at it. Null
 * until there's a speed to go by.
 */
export function readSecondsLeft(read: Pick<BookRead, 'chapters' | 'rate'>, now: number): number | null {
  const rate = readRate(read) ?? read.rate ?? null;
  if (!rate) return null;
  const takes = (c: ChapterRead) => (c.words ?? 0) / rate;
  const lanes = read.chapters.filter((c) => c.state === 'reading').map((c) => Math.max(3, takes(c) - (now - (c.started ?? now)) / 1000));
  while (lanes.length < READ_LANES) lanes.push(0);
  for (const c of read.chapters.filter((x) => x.state === 'waiting')) {
    const i = lanes.indexOf(Math.min(...lanes));
    lanes[i] += takes(c);
  }
  return Math.max(0, ...lanes);
}

/** How far the read has got, 0 to 1, by words: each chapter done counts whole, one being read as far as its reader has read (most of it, at most). */
export function readFraction(read: Pick<BookRead, 'chapters' | 'rate'>, now: number): number {
  const total = read.chapters.reduce((t, c) => t + (c.words ?? 1), 0);
  const rate = readRate(read) ?? read.rate ?? null;
  let got = 0;
  for (const c of read.chapters) {
    const words = c.words ?? 1;
    if (c.state === 'done' || c.state === 'failed') got += words;
    else if (c.state === 'reading') {
      const bySeen = c.lines && c.seen ? c.seen / c.lines : 0;
      const byTime = rate && c.started ? (now - c.started) / 1000 / (words / rate) : 0;
      got += words * Math.min(0.9, Math.max(bySeen * 0.8, byTime));
    }
  }
  return total ? Math.min(1, got / total) : 0;
}

/** "about 4 min", "under a minute": a time left, as the card says it. */
export function aboutTime(seconds: number): string {
  if (seconds < 50) return 'under a minute';
  const min = Math.round(seconds / 60);
  return min <= 1 ? 'about a minute' : `about ${min} min`;
}

const label = (c: ChapterRead) => (c.number !== null ? `chapter ${c.number}, “${c.title}”` : `“${c.title}”`);

/**
 * What goes with the author's message once the read is over: every chapter's
 * notes, as a note from Foreword (it starts as a mode's reminder does, so the
 * chat shows the author's words without it).
 */
export function readReminder(read: Pick<BookRead, 'chapters' | 'state'>): string {
  const done = read.chapters.filter((c) => c.state === 'done' && c.notes);
  const missing = read.chapters.filter((c) => !(c.state === 'done' && c.notes));
  const head = [
    `${REMINDER_START}the chapter-by-chapter read: Foreword had ${done.length === read.chapters.length ? `each of the book's ${read.chapters.length} chapters` : `${done.length} of the book's ${read.chapters.length} chapters`} read on its own for this question, by an assistant like you, read-only. Its notes follow, chapter by chapter. Write the report from them, from book_profile's counts, and from what you read yourself to check a finding; don't read every chapter again.`,
    missing.length ? `No notes for ${missing.map(label).join('; ')}${read.state === 'skimmed' ? ': the author had the read cut short, so skim those' : ': read those yourself if a finding needs them'}.` : '',
    'Say in `read:` that Foreword read every chapter for you, and what you read yourself.)',
  ]
    .filter(Boolean)
    .join(' ');
  const notes = done.map((c) => `<chapter-notes path="${c.path}"${c.number !== null ? ` chapter="${c.number}"` : ''} title="${c.title.replace(/"/g, "'")}">\n${c.notes}\n</chapter-notes>`);
  return [head, ...notes].join('\n\n');
}

/** A chapter named or pointed to: "chapter 3", "ch 12", "this chapter" (not "each chapter", "the chapter layout"). */
const NAMES_A_CHAPTER = /\b(?:chapter|ch\.?) ?\d+\b|\b(?:this|that|the|my|one|current) chapter\b(?! (?:layout|structure|order|lengths?|titles?|list|by chapter))/i;
/** The book as a whole: its chapters, parts, contents, structure, how consistent it is. */
const WHOLE_BOOK = /\b(?:chapters|parts|(?:the|my|this) (?:whole |entire )?(?:book|manuscript)|contents|toc|consisten(?:t|cy)|structure|layout|across)\b/i;

/** Whether a Report question covers the whole book (and so wants it read chapter by chapter), not a chapter or two. */
export function wantsWholeBookRead(text: string): boolean {
  const words = text.replace(/\s+/g, ' ');
  return WHOLE_BOOK.test(words) && !NAMES_A_CHAPTER.test(words);
}

/** The read's notes as a file beside the report (`<report>.notes.md`), for the author to see what each chapter's reader found. */
export function notesMarkdown(title: string, read: Pick<BookRead, 'chapters'>): string {
  const out = [`# Chapter notes: ${title}`, '', 'What each chapter’s reader noted, for the report beside this file. Foreword had every chapter read on its own.', ''];
  for (const c of read.chapters) {
    out.push(`## ${c.number !== null ? `${c.number}. ` : ''}${c.title}`, '', `\`${c.path}\``, '');
    out.push(c.state === 'done' && c.notes ? c.notes : '_Not read._', '');
  }
  return out.join('\n');
}
