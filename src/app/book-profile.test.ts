import { describe, expect, it } from 'vitest';
import { chaptersNamed, fileCounts, median, metricsFor, metricValue, partsIn, profileBook, profileText, ranges } from './book-profile';

const MAIN = `#import "template/lib.typ": *
// #part("Commented out")
#{
  set heading(numbering: none)
  include "front/preface.typ"
}
#part("Vectors")
#book-chapter(include "chapters/one.typ")
#book-chapter(include "chapters/two.typ")
#part[Matrices]
#include "chapters/three.typ"
`;

const FILES: Record<string, string> = {
  'main.typ': MAIN,
  'front/preface.typ': '= Preface\n\nWhy this book.\n',
  'chapters/one.typ': `= What is a vector? <ch:one>

#chaptergoals[
  - Arrows
]

== Arrows

Some words here. #index[arrow]An arrow.

#index[vector]
#definitionbox(title: "Vector")[An arrow with a length.]

#listing(caption: [Code])[\`\`\`python
print("hi")
\`\`\`]

\`\`\`
hi
\`\`\`

#figure(image("a.png"), caption: [An arrow]) <fig:arrow>

=== Length

// TODO: say why
#exercise(title: "One")[
  Add them.
]
#exercise(title: "Two")[Scale it.] // the easy one

== Exercises

#include "one-more.typ"
`,
  'chapters/one-more.typ': `=== More

#exercise[Three.]
#figure(table(columns: 2)[a][b], caption: [Two])
`,
  'chapters/two.typ': `= Adding

#chaptergoals[Add.]

== Sums

Text with #definitionbox[inline, not on its own line] in it.

#exercise[Four.]
`,
  'chapters/three.typ': `= Matrices

== Grids

#waitwhat[Really?]
`,
};

const read = (p: string) => FILES[p] ?? null;
const CHAPTERS = [
  { path: 'front/preface.typ', numbered: false },
  { path: 'chapters/one.typ', numbered: true },
  { path: 'chapters/two.typ', numbered: true },
  { path: 'chapters/three.typ', numbered: true },
];

describe('fileCounts', () => {
  it('counts code blocks however they open, figures and tables inside other calls, and TODOs', () => {
    const c = fileCounts(FILES['chapters/one.typ'], 'chapters/one.typ');
    expect(c.code).toBe(2);
    expect(c.figures).toBe(1);
    expect(c.images).toBe(1);
    expect(c.todos).toBe(1);
    expect(fileCounts(FILES['chapters/one-more.typ'], 'x.typ')).toMatchObject({ figures: 1, tables: 1 });
  });

  it('counts the book’s own elements: calls on a line of their own, not inline ones, index entries or Typst’s own', () => {
    expect(fileCounts(FILES['chapters/one.typ'], 'chapters/one.typ').elements).toEqual({ chaptergoals: 1, definitionbox: 1, listing: 1, exercise: 2 });
    expect(fileCounts(FILES['chapters/two.typ'], 'chapters/two.typ').elements).toEqual({ chaptergoals: 1, exercise: 1 });
  });

  it('leaves out what’s commented out or raw', () => {
    const c = fileCounts('/* #exercise[Old.]\n#figure(x) */\n```\n#exercise[In code]\n```\n// #exercise[Gone]\n', 'x.typ');
    expect(c.elements).toEqual({});
    expect(c.figures).toBe(0);
    expect(c.code).toBe(1);
  });
});

describe('partsIn', () => {
  it('finds part calls and the main file’s own headings, not commented ones', () => {
    expect(partsIn(MAIN).map((p) => p.title)).toEqual(['Vectors', 'Matrices']);
    expect(partsIn('= Part One\n#include "a.typ"\n#book-part(title: "Two")\n').map((p) => p.title)).toEqual(['Part One', 'Two']);
  });
});

describe('profileBook', () => {
  const profile = profileBook(MAIN, 'main.typ', CHAPTERS, read);

  it('numbers the chapters the book numbers, and compares only those', () => {
    expect(profile.all.map((c) => [c.title, c.number])).toEqual([
      ['Preface', null],
      ['What is a vector?', 1],
      ['Adding', 2],
      ['Matrices', 3],
    ]);
    expect(profile.chapters.map((c) => c.path)).toEqual(['chapters/one.typ', 'chapters/two.typ', 'chapters/three.typ']);
  });

  it('puts each chapter in its part', () => {
    expect(profile.parts).toEqual(['Vectors', 'Matrices']);
    expect(profile.all.map((c) => c.part)).toEqual([null, 'Vectors', 'Vectors', 'Matrices']);
  });

  it('counts a chapter with what it includes, its sections under its title, and its headings in reading order', () => {
    const one = profile.chapters[0];
    expect(one.files).toEqual(['chapters/one.typ', 'chapters/one-more.typ']);
    expect(one.lines).toEqual({ 'chapters/one.typ': 35, 'chapters/one-more.typ': 5 });
    expect(one).toMatchObject({ sections: 2, subsections: 2, figures: 2, tables: 1, code: 2, todos: 1 });
    expect(one.elements.exercise).toBe(3);
    expect(one.headings.map((h) => `${h.level} ${h.title} ${h.path}:${h.line}`)).toEqual([
      '1 What is a vector? chapters/one.typ:1',
      '2 Arrows chapters/one.typ:7',
      '3 Length chapters/one.typ:24',
      '2 Exercises chapters/one.typ:32',
      '3 More chapters/one-more.typ:1',
    ]);
  });

  it('keeps the elements used in two chapters or more, the most used first', () => {
    expect(profile.elements).toEqual(['exercise', 'chaptergoals']);
  });

  it('compares every chapter when the book numbers none', () => {
    const p = profileBook(MAIN, 'main.typ', CHAPTERS.map((c) => ({ ...c, numbered: false })), read);
    expect(p.chapters).toHaveLength(4);
    expect(p.chapters.every((c) => c.number === null)).toBe(true);
  });
});

describe('metrics', () => {
  const profile = profileBook(MAIN, 'main.typ', CHAPTERS, read);

  it('shows words and sections, the counts some chapter has, the book’s elements, then TODOs', () => {
    expect(metricsFor(profile).map((m) => m.key)).toEqual(['words', 'sections', 'subsections', 'code', 'figures', 'tables', 'images', 'el:exercise', 'el:chaptergoals', 'todos']);
    expect(metricsFor(profile).find((m) => m.key === 'el:exercise')?.label).toBe('#exercise');
  });

  it('reads a chapter’s value for each', () => {
    const one = profile.chapters[0];
    expect(metricValue(one, 'el:exercise')).toBe(3);
    expect(metricValue(one, 'el:nothing')).toBe(0);
    expect(metricValue(one, 'sections')).toBe(2);
  });

  it('takes the median', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

describe('profileText', () => {
  const profile = profileBook(MAIN, 'main.typ', CHAPTERS, read);

  it('gives the assistant a table, the median, the parts and what isn’t a chapter', () => {
    const text = profileText(profile);
    expect(text).toContain('| Ch | Title | Part | Words | Sections |');
    expect(text).toContain('| 1 | What is a vector? (chapters/one.typ) | 1 |');
    expect(text).toContain("Median of the book's 3 chapters");
    expect(text).toContain('Parts: 1. Vectors (chapters 1, 2); 2. Matrices (chapters 3).');
    expect(text).toContain('Also in the book, not counted as chapters: Preface (front/preface.typ');
    expect(text).not.toContain("Each chapter's headings");
  });

  it('works out each part’s average and which chapters have none, which a model reading the table gets wrong', () => {
    const text = profileText(profile);
    expect(text).toContain('Each part, as the average per chapter:\n\n| Part | Words | Sections |');
    expect(text).toMatch(/\| 1\. Vectors \| [\d.]+ \| 1\.5 \|/);
    // Only where it's the exception: most chapters have no subsections here, so that isn't news.
    expect(text).toContain('Chapters with none: #exercise, chapter 3; #chaptergoals, chapter 3.');
    expect(ranges([1, 2, 3, 7, 9, 10])).toBe('1–3, 7, 9–10');
    expect(ranges([4])).toBe('4');
  });

  it('gives the chapters asked for, with their headings and where they’re written', () => {
    const text = profileText(profile, { only: [profile.chapters[1]], withHeadings: true });
    expect(text).toContain("1 of the book's 3 chapters");
    expect(text).toContain('Chapter 2, Adding (chapters/two.typ):\n    1  = Adding\n    5    == Sums');
    expect(text).not.toContain('What is a vector? (chapters/one.typ)');
    // An included file's heading says whose it is.
    expect(profileText(profile, { only: [profile.chapters[0]], withHeadings: true })).toContain('    1      === More  [chapters/one-more.typ]');
  });

  it('gives sections only for more than a few chapters: every heading of a whole book is too much to read at once', () => {
    const big = profileBook(
      MAIN,
      'main.typ',
      CHAPTERS,
      (p) => (p === 'chapters/three.typ' ? '= Matrices\n\n== Grids\n\n=== Small grids\n' : (FILES[p] ?? null)),
    );
    const four = [...big.all];
    expect(profileText(big, { only: four, withHeadings: true })).toContain('with its sections (for subsections too, ask for a few chapters at a time)');
    expect(profileText(big, { only: four, withHeadings: true })).not.toContain('Small grids');
    expect(profileText(big, { only: four.slice(3), withHeadings: true })).toContain('=== Small grids');
  });
});

describe('chaptersNamed', () => {
  const profile = profileBook(MAIN, 'main.typ', CHAPTERS, read);
  const names = (asked: string) => {
    const r = chaptersNamed(profile, asked);
    return 'missing' in r ? `missing ${r.missing}` : r.chapters.map((c) => c.title);
  };

  it('finds chapters by number, range, file or title, in the book’s order', () => {
    expect(names('3, 1')).toEqual(['What is a vector?', 'Matrices']);
    expect(names('chapters 1-2')).toEqual(['What is a vector?', 'Adding']);
    expect(names('chapters/two.typ')).toEqual(['Adding']);
    expect(names('ch 3')).toEqual(['Matrices']);
    expect(names('one-more.typ')).toEqual(['What is a vector?']);
    expect(names('matrices and preface')).toEqual(['Preface', 'Matrices']);
    expect(names('all')).toHaveLength(3);
    expect(names('')).toHaveLength(3);
  });

  it('says what it couldn’t find', () => {
    expect(names('1, 9')).toBe('missing 9');
    expect(names('dragons')).toBe('missing dragons');
  });
});
