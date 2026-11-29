import { describe, expect, it } from 'vitest';
import { REMINDER_START } from './message-context';
import { notesMarkdown, notesMessage, notesOf, readReminder, wantsWholeBookRead, type ChapterRead } from './report-read';

const CHAPTERS: ChapterRead[] = [
  { path: 'ch/a.typ', number: 1, title: 'Alpha', state: 'done', notes: 'holds: vectors\nnot: thin | ch/a.typ:4' },
  { path: 'ch/b.typ', number: 2, title: 'Beta "B"', state: 'failed' },
  { path: 'ch/c.typ', number: 3, title: 'Gamma', state: 'done', notes: 'holds: matrices' },
];

describe('the read', () => {
  it('asks for one chapter, with the question', () => {
    expect(notesMessage(' How consistent are my chapters? ', { path: 'ch/a.typ', number: 1, title: 'Alpha' })).toBe(
      "The author's question, for the whole book: How consistent are my chapters?\n\nRead chapter 1, “Alpha” (ch/a.typ) whole, with what it includes, and write its notes.",
    );
    expect(notesMessage('Q', { path: 'pre.typ', number: null, title: 'Preface' })).toContain('Read “Preface” (pre.typ)');
  });

  it('takes the notes block, or the reply when it wrote none', () => {
    expect(notesOf('Here:\n\n```notes\nholds: x\nworking: y | a.typ:3\n```\nDone.')).toBe('holds: x\nworking: y | a.typ:3');
    expect(notesOf('  holds: just prose  ')).toBe('holds: just prose');
    expect(notesOf('x'.repeat(5000))).toHaveLength(4000);
  });

  it('sends every chapter’s notes with the message, as a note the chat leaves out', () => {
    const r = readReminder({ chapters: CHAPTERS, state: 'done' });
    expect(r.startsWith(REMINDER_START)).toBe(true);
    expect(r).toContain("Foreword had 2 of the book's 3 chapters read on its own");
    expect(r).toContain('No notes for chapter 2, “Beta "B"”: read those yourself if a finding needs them.');
    expect(r).toContain('<chapter-notes path="ch/a.typ" chapter="1" title="Alpha">\nholds: vectors\nnot: thin | ch/a.typ:4\n</chapter-notes>');
    expect(r).not.toContain('path="ch/b.typ"');
    expect(readReminder({ chapters: CHAPTERS, state: 'skimmed' })).toContain('the author had the read cut short, so skim those');
    expect(readReminder({ chapters: [CHAPTERS[0]], state: 'done' })).toContain("each of the book's 1 chapters");
  });

  it('keeps the notes beside the report', () => {
    const md = notesMarkdown('How consistent?', { chapters: CHAPTERS });
    expect(md).toContain('# Chapter notes: How consistent?');
    expect(md).toContain('## 1. Alpha\n\n`ch/a.typ`\n\nholds: vectors');
    expect(md).toContain('## 2. Beta "B"\n\n`ch/b.typ`\n\n_Not read._');
  });
});

describe('a whole-book question', () => {
  it.each([
    ['How consistent are my chapters?', true],
    ['write me a report on my chapters and how consistent they are? do they use similar numbers of code blocks?', true],
    ['look through my table of contents and chapter layout. whats good? whats working?', true],
    ['What are the strengths and weaknesses of the book?', true],
    ['Does each chapter end on something built?', false],
    ['How consistent are my chapters? (Again, as the book is now: a new report.)', true],
    ['review this chapter. whats working, whats not?', false],
    ['compare the structure and layout of this chapter to chapter 3', false],
    ['How does chapter 3 compare with chapter 22?', false],
    ['Is ch 18 working?', false],
    ['why do you say that?', false],
  ])('“%s”: %s', (text, whole) => {
    expect(wantsWholeBookRead(text)).toBe(whole);
  });
});
