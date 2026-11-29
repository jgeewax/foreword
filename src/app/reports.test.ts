import { describe, expect, it } from 'vitest';
import { profileBook } from './book-profile';
import { aboutChapters, findingMessage, isReportFile, parseReportFile, reportEntry, reportMarkdown, reportNumbers, reportPath, withTodoAt, writtenStamp, type SavedReport } from './reports';

const FILES: Record<string, string> = {
  'main.typ': '#part("One")\n#include "ch/a.typ"\n#include "ch/b.typ"\n#part("Two")\n#include "ch/c d.typ"\n',
  'ch/a.typ': '= Alpha\n\n== One\n\n#exercise[x]\n\n```\ncode\n```\n',
  'ch/b.typ': '= Beta | Two\n\n== One\n== Two\n\n#exercise[x]\n#exercise[y]\n',
  'ch/c d.typ': '= Gamma\n\nWords and more words.\n',
};
const profile = profileBook(
  FILES['main.typ'],
  'main.typ',
  ['ch/a.typ', 'ch/b.typ', 'ch/c d.typ'].map((path) => ({ path, numbered: true })),
  (p) => FILES[p] ?? null,
);

const REPORT: SavedReport = {
  path: '.foreword/reports/2026-11-29-how-consistent-are-my-chapters.md',
  title: 'How consistent are my chapters?',
  about: 'ch/a.typ, ch/b.typ',
  written: '2026-11-29T09:15',
  by: 'Claude Code · Sonnet 4.6',
  verdict: 'Alike in frame, not in what fills it.',
  summary: 'Two paragraphs.\n\nThe second one.',
  findings: [
    { kind: 'working', title: 'Same frame', why: 'Both open the same way.', at: [{ place: 'ch/a.typ:1', label: 'Alpha opens' }], next: [] },
    {
      kind: 'not',
      title: 'Exercises drift',
      why: 'One has one, the other two.\nAnd a second line.',
      at: [
        { place: 'ch/b.typ:5-6', label: '' },
        { place: 'ch/a.typ:5', label: 'The one' },
      ],
      next: [
        { text: 'Add one to Alpha', to: 'write' },
        { text: 'Add an exercise here', to: 'todo' },
      ],
    },
    { kind: 'change', title: 'Even them out', why: 'Give each two.', at: [], next: [{ text: 'Should they match?', to: 'discuss' }] },
    { kind: 'change', title: 'Then check C', why: '', at: [], next: [] },
  ],
  read: 'Counted all three; read A and B whole.',
  numbers: reportNumbers(profile, 'ch/a.typ, ch/b.typ'),
};

describe('the report file', () => {
  it('reads back as it was written', () => {
    const text = reportMarkdown(REPORT);
    expect(parseReportFile(REPORT.path, text)).toEqual(REPORT);
  });

  it('says where the chapters’ notes are, when the whole book was read', () => {
    const withNotes = { ...REPORT, notes: '.foreword/reports/2026-11-29-how-consistent-are-my-chapters.notes.md' };
    const text = reportMarkdown(withNotes);
    expect(text).toContain('by: Claude Code · Sonnet 4.6\nnotes: .foreword/reports/2026-11-29-how-consistent-are-my-chapters.notes.md\n---');
    expect(parseReportFile(REPORT.path, text)).toEqual(withNotes);
  });

  it('is Markdown a person can read: front matter, the verdict, the findings, the numbers', () => {
    const text = reportMarkdown(REPORT);
    expect(text.startsWith('---\ntitle: How consistent are my chapters?\nabout: ch/a.typ, ch/b.typ\nwritten: 2026-11-29T09:15\nby: Claude Code · Sonnet 4.6\n---\n\n# How consistent are my chapters?\n\n**Alike in frame')).toBe(true);
    expect(text).toContain('## What’s working\n\n### Same frame\n\nBoth open the same way.\n\n- `ch/a.typ:1` Alpha opens');
    expect(text).toContain('## What I’d change\n\n### 1. Even them out');
    expect(text).toContain('### 2. Then check C');
    expect(text).toContain('Next, in Write: Add one to Alpha\nNext, as a TODO: Add an exercise here');
    expect(text).toContain('| Ch | Chapter | Part | Words | Sections | Code blocks | #exercise |');
    expect(text).toContain('| 1 | **[Alpha](../../ch/a.typ)** | One |');
    expect(text).toContain('| 3 | [Gamma](../../ch/c%20d.typ) | Two |');
    expect(text).toContain('[Beta \\| Two]');
    expect(text).toContain('|  | Median of 3 chapters |');
    expect(text.trimEnd().endsWith('## How it got here\n\nCounted all three; read A and B whole.')).toBe(true);
  });

  it('reads a file someone edited, as far as it can', () => {
    const r = parseReportFile('x.md', '# My notes\n\nNo verdict here.\n\n## What isn’t working\n\n### It drags\n\n* `a.typ:3` - the middle\nNext, in figures: Draw it\n');
    expect(r).toMatchObject({ title: 'My notes', verdict: '', summary: 'No verdict here.', about: 'book', numbers: null });
    expect(r.findings).toEqual([{ kind: 'not', title: 'It drags', why: '', at: [{ place: 'a.typ:3', label: 'the middle' }], next: [{ text: 'Draw it', to: 'figures' }] }]);
  });

  it('lists by its front matter, or its first heading and file name', () => {
    expect(reportEntry(REPORT.path, reportMarkdown(REPORT))).toEqual({ path: REPORT.path, title: 'How consistent are my chapters?', written: '2026-11-29T09:15' });
    expect(reportEntry('.foreword/reports/2026-01-02-x.md', '# Old one\n')).toEqual({ path: '.foreword/reports/2026-01-02-x.md', title: 'Old one', written: '2026-01-02' });
  });
});

describe('a finding’s steps', () => {
  it('a message that stands on its own: the step, then the finding and where', () => {
    const f = REPORT.findings[1];
    expect(findingMessage(REPORT, f, f.next[0])).toBe(
      'Add one to Alpha\n\nFrom the report “How consistent are my chapters?” (.foreword/reports/2026-11-29-how-consistent-are-my-chapters.md), what isn’t working: “Exercises drift”. One has one, the other two. And a second line. Where: ch/b.typ:5-6, ch/a.typ:5 (The one).',
    );
    expect(findingMessage(REPORT, REPORT.findings[3], null)).toBe(
      'Let’s talk about this: Then check C.\n\nFrom the report “How consistent are my chapters?” (.foreword/reports/2026-11-29-how-consistent-are-my-chapters.md), a change it suggests: “Then check C”.',
    );
  });

  it('a TODO before the line, indented as it is', () => {
    expect(withTodoAt('a\n  b\nc', 2, 'Draw   it')).toBe('a\n  // TODO: Draw it\n  b\nc');
    expect(withTodoAt('a', 1, 'x')).toBe('// TODO: x\na');
    expect(withTodoAt('a', 3, 'x')).toBe('a');
  });
});

describe('reportPath', () => {
  it('is the day and the question, numbered when taken', () => {
    const d = new Date(2026, 10, 29, 9, 5);
    expect(reportPath('How consistent are my chapters?', d, [])).toBe('.foreword/reports/2026-11-29-how-consistent-are-my-chapters.md');
    expect(reportPath('How consistent are my chapters?', d, ['.foreword/reports/2026-11-29-how-consistent-are-my-chapters.md'])).toBe('.foreword/reports/2026-11-29-how-consistent-are-my-chapters-2.md');
    expect(reportPath('???', d, [])).toBe('.foreword/reports/2026-11-29-report.md');
    expect(writtenStamp(d)).toBe('2026-11-29T09:05');
    expect(isReportFile('.foreword/reports/a.md')).toBe(true);
    expect(isReportFile('.foreword/review.json')).toBe(false);
    expect(isReportFile('.foreword/reports/a.notes.md')).toBe(false);
  });
});

describe('what a report is about', () => {
  it('names chapters by file, number or title; none for the book or its contents', () => {
    expect(aboutChapters('ch/b.typ, 1', profile).map((c) => c.title)).toEqual(['Alpha', 'Beta | Two']);
    expect(aboutChapters('chapter 3', profile).map((c) => c.title)).toEqual(['Gamma']);
    expect(aboutChapters('c d.typ:4', profile).map((c) => c.title)).toEqual(['Gamma']);
    expect(aboutChapters('book', profile)).toEqual([]);
    expect(aboutChapters('contents', profile)).toEqual([]);
  });

  it('keeps every chapter’s counts, the ones it’s about marked', () => {
    const n = reportNumbers(profile, 'ch/b.typ')!;
    expect(n.columns.map((c) => c.key)).toEqual(['words', 'sections', 'code', 'el:exercise']);
    expect(n.rows.map((r) => [r.title, r.about, r.values[3]])).toEqual([
      ['Alpha', false, 1],
      ['Beta | Two', true, 2],
      ['Gamma', false, 0],
    ]);
  });
});
