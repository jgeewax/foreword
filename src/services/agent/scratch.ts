// The assistant's working files (a list it makes, a script's output, pictures
// to look at): in .foreword/tmp in the book's folder, which git ignores
// (scratch.rs makes it), rather than /tmp, where every look and write is
// "outside the book" and asks the author. Writing there never asks, where the
// assistant may change files at all; running something kept there still does,
// as any command.

import { hideQuotedArrows, tokens, withoutHeredocs } from './shell-words';

export const SCRATCH_DIR = '.foreword/tmp';

const escape = (s: string) => s.replace(/[.+*?^${}()|[\]\\/-]/g, '\\$&');

/** A plain path in the scratch folder: no "..", and nothing a shell expands. */
function inScratch(path: string, root: string | undefined, relative: boolean): boolean {
  const bare = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : relative ? path.replace(/^\.\//, '') : '';
  return (bare === SCRATCH_DIR || bare.startsWith(`${SCRATCH_DIR}/`)) && /^[\w.+@%=,/ -]+$/.test(bare) && !bare.split('/').includes('..');
}

/**
 * One command without what it writes into the scratch folder: redirections
 * there go, and a mkdir of only folders there is `true`. `line` is the whole
 * line it's from: after a cd, only full paths are surely there. `root` is the
 * book's folder.
 */
export function withoutScratchWrites(command: string, line: string, root?: string): string {
  const relative = !/\b(cd|pushd|popd|chdir)\b/.test(withoutHeredocs(line));
  // A root the shell could read as something else can only be written in a way this doesn't try to follow.
  const base = root && !/["'`$\\\n!]/.test(root) ? root : undefined;
  const target = `(?:${base ? `${escape(base)}\\/|` : ''}\\.\\/)?${escape(SCRATCH_DIR)}\\/`;
  const plain = /^[\w./+@%=,-]+$/;
  const out = hideQuotedArrows(command).replace(new RegExp(`(^|\\s)[12&]?>>?[ \\t]*(?:"(${target}[^"]*)"|'(${target}[^']*)'|(${target}[^\\s"']*))(?=\\s|$)`, 'g'), (all, before: string, dq?: string, sq?: string, bare?: string) => {
    const path = dq ?? sq ?? bare ?? '';
    if (bare !== undefined && !plain.test(bare)) return all;
    return inScratch(path, base, relative) ? before : all;
  }).trim();
  if (!out) return 'true';
  const words = tokens(out);
  if (words[0]?.value !== 'mkdir') return out;
  const args = words.slice(1).filter((w) => w.value !== '-p');
  const made = args.length > 0 && args.every((w) => (plain.test(w.raw) || /^(["'])[^"'`$\\]*\1$/.test(w.raw)) && inScratch(w.value, base, relative));
  return made ? 'true' : out;
}
