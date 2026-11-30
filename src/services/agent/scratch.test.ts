import { describe, expect, it } from 'vitest';
import { decide, permissionAsk } from './acp-events';
import { commandPermissionRules } from './command-rules';
import { buildInstructions } from './instructions';
import { PRESETS, sessionRules } from './permissions';

const ROOT = '/Users/ada/Books/Linear-Algebra';
const ask = sessionRules(PRESETS.ask.permissions);
const edit = sessionRules(PRESETS.edit.permissions);
const run = (line: string, rules = ask, root = ROOT) => decide('shell', [line], rules, root);
const tool = (kind: string, path: string, rules = ask) => {
  const a = permissionAsk({ toolCallId: 't', kind, locations: [{ path }] } as any, ROOT);
  return decide(a.action, a.resources, rules, ROOT);
};

describe('the scratch folder', () => {
  it('is written to without asking, unless files may not change', () => {
    expect(tool('edit', `${ROOT}/.foreword/tmp/list.json`)).toBe('allow');
    expect(tool('read', `${ROOT}/.foreword/tmp/out/a.png`)).toBe('allow');
    expect(tool('edit', `${ROOT}/main.typ`)).toBe('ask');
    expect(tool('edit', `${ROOT}/.foreword/review.json`)).toBe('ask');
    expect(tool('edit', `${ROOT}/.foreword/tmp/../../main.typ`)).toBe('ask');
    expect(tool('edit', `${ROOT}/.foreword/tmp/.claude/settings.json`)).toBe('ask');
    expect(tool('edit', `${ROOT}/.foreword/tmp/a`, sessionRules(PRESETS.readonly.permissions))).toBe('deny');
    expect(tool('edit', `${ROOT}/.foreword/tmp/a`, sessionRules(PRESETS.edit.permissions, true))).toBe('deny');
  });

  it('takes what commands write there', () => {
    for (const c of [
      'echo hi > .foreword/tmp/a.txt',
      'ls chapters >> ./.foreword/tmp/a.txt 2>&1',
      "mkdir -p .foreword/tmp/gen && cat > .foreword/tmp/gen/a.tsv <<'EOF'\none\ttwo > three; rm x\nEOF\nwc -l .foreword/tmp/gen/a.tsv",
      `grep -n x main.typ > "${ROOT}/.foreword/tmp/a.txt"`,
      `cd chapters && ls > ${ROOT}/.foreword/tmp/a.txt`,
      `mkdir -p ${ROOT}/.foreword/tmp/out`,
    ])
      expect(run(c), c).toBe('allow');
    expect(run('ls > "/Users/ada/My Book/.foreword/tmp/a"', ask, '/Users/ada/My Book')).toBe('allow');
  });

  it('and nothing else', () => {
    for (const c of [
      'echo hi > main.typ',
      'echo hi > .foreword/tmp/../../main.typ',
      'echo hi > .foreword/tmp/a > main.typ',
      'echo hi > .foreword/tmp/$X',
      'echo hi > .foreword/tmp/a"/../../../main.typ"',
      'echo hi > .foreword/tmpx/a',
      'cd ~ && echo hi > .foreword/tmp/a',
      'mkdir -p .foreword/tmp/a figures',
      'mkdir -p .foreword/tmp/../../x',
      'mkdir .foreword/tmp/{a,../../b}',
      'echo $(rm x) > .foreword/tmp/a',
      'echo "x > .foreword/tmp/a" > main.typ',
      'python3 .foreword/tmp/gen.py',
      'python3 gen.py > .foreword/tmp/a',
      'rm -rf .foreword/tmp/a',
      'ls > /tmp/a',
    ])
      expect(run(c), c).toBe('ask');
    expect(run('ls > /Users/ada/My Book/.foreword/tmp/a', ask, '/Users/ada/My Book')).toBe('ask');
    // Read-only, and commands the author never allows.
    expect(run('ls > .foreword/tmp/a', sessionRules(PRESETS.edit.permissions, true))).toBe('deny');
    expect(run('ls > .foreword/tmp/a', sessionRules(PRESETS.readonly.permissions))).toBe('deny');
    const never = sessionRules(PRESETS.edit.permissions, false, commandPermissionRules([{ pattern: 'mkdir *', effect: 'deny', scope: 'all' }]));
    expect(run('mkdir -p .foreword/tmp/a', never)).toBe('deny');
    expect(run('typst compile main.typ > .foreword/tmp/a', edit)).toBe('deny');
  });

  it('lets a command the author allows write its output there', () => {
    const rules = sessionRules(PRESETS.edit.permissions, false, commandPermissionRules([{ pattern: 'python3 -I *', effect: 'allow', scope: 'book' }]));
    expect(run('python3 -I .foreword/tmp/gen.py > .foreword/tmp/log.txt 2>&1', rules)).toBe('allow');
    expect(run('python3 -I .foreword/tmp/gen.py > main.typ', rules)).toBe('ask');
  });

  it('is named in the instructions', () => {
    expect(buildInstructions({ projectName: 'B', entry: 'main.typ', typFiles: [] })).toContain('`.foreword/tmp/`');
  });
});

describe('Claude Code’s output for the book', () => {
  it('is read without asking; another book’s isn’t, and changes there ask', () => {
    const own = '/private/tmp/claude-501/-Users-ada-Books-Linear-Algebra';
    expect(tool('read', `${own}/s1/tasks/b1.output`)).toBe('allow');
    expect(tool('edit', `${own}/s1/tasks/b1.output`)).toBe('ask');
    expect(tool('read', `${own}-2/s1/tasks/b1.output`)).toBe('ask');
    expect(tool('read', `${own}/../x`)).toBe('ask');
    expect(tool('read', '/tmp/notes.txt')).toBe('ask');
  });
});
