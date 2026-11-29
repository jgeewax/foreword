// The whole book read chapter by chapter, for a report (Report mode; the
// author's choice, 2026-11-29: a whole-book report reads every chapter). A
// book is more than an assistant reads at once, so Foreword has each chapter
// read in a conversation of its own, by the same assistant and model, read
// only, a few at a time, and sends their notes with the author's message: the
// report is written from them and Foreword's counts. Any assistant can do it,
// since Foreword runs the conversations. Pure; studio.ts runs them.
import { REMINDER_START } from './message-context';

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

/** A chapter in the read, and how far it's got. */
export type ChapterRead = { path: string; number: number | null; title: string; state: 'waiting' | 'reading' | 'done' | 'failed'; notes?: string };

/** The chapter-by-chapter read in progress: its chapters, and whether it's running, done, or was cut short. */
export type BookRead = { question: string; chapters: ChapterRead[]; state: 'reading' | 'done' | 'skimmed' | 'stopped'; started: number };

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
