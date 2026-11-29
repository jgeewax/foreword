// The command palette (⇧⌘P, or ">" typed in Go to File), as VS Code's:
// everything the app does, found by name. Each command is filed under its
// menu in the menu bar (File, Edit, View, Book…), or under the pane it comes
// from when it isn't in one (Source Control, Preview, Code). It shows its
// shortcut, and it's listed only when it applies: Save with a file in front,
// Stop while the assistant works, Push with something to push.
import { getCurrentWindow } from '@tauri-apps/api/window';
import { errorMessage, ipc } from '../lib/ipc';
import { wordMatch } from '../lib/fuzzy';
import { baseName, tildePath } from '../lib/paths';
import { CHAT_MODES, menuEntry, modeConfig } from '../services/agent/modes';
import { COVER_PREVIEW } from '../cover';
import { effectiveBookColor, randomBookColor } from './book-color';
import { partTitle } from './new-parts';
import { uncommitted, unstaged } from './source-control';
import type { Studio } from './studio';

export type Command = {
  /** Stable (recently used commands are remembered by it): the menu bar item's id, when it has one. */
  id: string;
  /** Its menu in the menu bar, else the pane it's from. */
  category: string;
  title: string;
  /** Shown after the title, quieter: the folder of a recent book, what a mode does. */
  detail?: string;
  /** Its shortcut, as the menus write it (a chord's keys apart: "⌘K ⌘W"). */
  keys?: string;
  /** Other words it's found by: "reload" finds Revert File. */
  keywords?: string[];
  /** Whether it applies now; it isn't listed otherwise. */
  when?: () => boolean;
  run: () => unknown;
};

/** "File: Save": what the palette shows and matches. */
export const commandLabel = (c: Pick<Command, 'category' | 'title'>) => `${c.category}: ${c.title}`;

/** A recent book's command: this, then the book's folder ("Open Recent: " and its name). ⌃R types the title's start. */
const RECENT_BOOK_ID = 'open-recent:';
export const RECENT_BOOKS_QUERY = 'Open Recent: ';

type Spec = Omit<Command, 'category'> & {
  /** It works without a book open (the welcome screen). */
  anywhere?: boolean;
};

/** Every command the palette knows, whether or not it applies now (see `available`). */
export function paletteCommands(studio: Studio): Command[] {
  const s = () => studio.state;
  const book = () => !!s().workspace;
  /** The file in front (not a tab that isn't a file). */
  const front = () => (s().viewTab ? null : s().active);
  const file = () => !!front();
  const typ = () => !!front()?.endsWith('.typ');
  const selection = () => file() && !(studio.editor?.getSelection()?.isEmpty() ?? true);
  const agentReady = () => s().agent.status === 'ready';
  const idle = () => agentReady() && !s().agent.running;
  const repo = () => s().git.repo;
  const gitIdle = () => !!repo() && !s().git.busy;
  const errors = () => s().problems.errors > 0;
  const hasCode = () => s().code.cells.length > 0 || s().code.setUp;

  /** A menu bar item: it does what the menu does. */
  const menu = (id: string, title: string, more: Omit<Spec, 'id' | 'title' | 'run'> = {}): Spec => ({ id, title, ...more, run: () => studio.menuCommand(id) });
  /** One of the editor's own actions (Monaco's), on the file in front. */
  const editor = (id: string, title: string, keys?: string, keywords?: string[]): Spec => ({ id, title, keys, keywords, when: file, run: () => studio.editorAction(id) });

  const groups: [string, Spec[]][] = [
    [
      'File',
      [
        menu('new-book', 'New Book…', { keys: '⇧⌘N', anywhere: true }),
        { id: 'open-sample', title: 'Open a Sample Book…', keywords: ['example', 'demo'], anywhere: true, run: () => studio.openNewBook('sample') },
        // A paper's are sections; then a section in each heading the cursor is under, as the Files pane's + has them.
        menu('new-chapter', `New ${partTitle(1, studio.bookKind())}…`, { keys: '⌥⌘N', keywords: ['add chapter', 'section'] }),
        ...studio.partPlaces().map(
          (p): Spec => ({
            id: `new-part:${p.heading.level + 1}`,
            title: `New ${partTitle(p.heading.level + 1, studio.bookKind())} in “${p.heading.title}”…`,
            keywords: ['add section', 'subsection', 'include'],
            run: () => studio.newPart(p),
          }),
        ),
        { id: 'move-to-file', title: 'Move Selection to a New File…', keywords: ['extract', 'split', 'include', 'own file'], when: () => typ() && selection(), run: () => studio.moveSelectionToFile() },
        menu('new-file', 'New File…', { keys: '⌘N' }),
        { id: 'new-folder', title: 'New Folder…', run: () => studio.newFolder() },
        { id: 'new-window', title: 'New Window', keys: '⌥⇧⌘N', anywhere: true, run: () => ipc.windowNew() },
        menu('open-book', 'Open Book…', { keys: '⌘O', keywords: ['open folder', 'project'], anywhere: true }),
        ...s()
          .recent.filter((r) => r !== s().workspace?.root)
          .map(
            // Found by the book's folder name; its whole path would match almost anything.
            (r): Spec => ({ id: `${RECENT_BOOK_ID}${r}`, title: `${RECENT_BOOKS_QUERY}${baseName(r)}`, detail: tildePath(r), anywhere: true, run: () => studio.openWorkspace(r) }),
          ),
        menu('go-to-file', 'Go to File…', { keys: '⌘P', keywords: ['quick open', 'chapter'] }),
        menu('save', 'Save', { keys: '⌘S', when: file }),
        menu('save-all', 'Save All', { keys: '⌥⌘S', when: () => Object.values(s().dirty).some(Boolean) }),
        { id: 'save-without-formatting', title: 'Save Without Formatting', when: typ, run: () => studio.save(front(), { format: false }) },
        {
          id: 'revert-file',
          title: 'Revert File',
          keywords: ['reload from disk', 'discard changes', 'revert to saved'],
          when: () => !!front() && (!!s().dirty[front()!] || !!s().conflicts[front()!]),
          run: () => studio.revertFile(),
        },
        menu('close-tab', 'Close Tab', { keys: '⌘W', when: () => s().tabs.length > 0 }),
        menu('reopen-tab', 'Reopen Closed Tab', { keys: '⇧⌘T' }),
        { id: 'close-other-tabs', title: 'Close Other Tabs', keys: '⌥⌘T', when: () => s().tabs.length > 1, run: () => studio.closeOtherTabs() },
        { id: 'close-saved-tabs', title: 'Close Saved Tabs', keys: '⌘K U', when: () => s().tabs.some((t) => !s().dirty[t]), run: () => studio.closeSavedTabs() },
        { id: 'close-all-tabs', title: 'Close All Tabs', keys: '⌘K W', when: () => s().tabs.length > 0, run: () => studio.closeAllTabs() },
        { id: 'copy-path', title: 'Copy Path', keys: '⌘K P', when: file, run: () => studio.copy(studio.absolutePath(front()!), 'Path copied') },
        { id: 'copy-relative-path', title: 'Copy Relative Path', when: file, run: () => studio.copy(front()!, 'Path copied') },
        { id: 'reveal-in-finder', title: 'Reveal in Finder', keys: '⌘K R', when: file, run: () => studio.reveal(front()!) },
        { id: 'reveal-book', title: 'Reveal Book Folder in Finder', run: () => studio.reveal('') },
        { id: 'rename-file', title: 'Rename File…', when: file, run: () => studio.renamePath(front()!) },
        { id: 'duplicate-file', title: 'Duplicate File', when: file, run: () => studio.duplicate(front()!) },
        { id: 'trash-file', title: 'Move File to Trash…', keywords: ['delete'], when: file, run: () => studio.trashPath(front()!) },
        { id: 'use-as-main', title: 'Use as Main File', keywords: ['entry point'], when: () => typ() && front() !== s().workspace?.entry, run: () => studio.setEntryPoint(front()!) },
        { id: 'file-history', title: 'History of This File', when: file, run: () => studio.showFileHistory(front()!) },
        { id: 'refresh-files', title: 'Refresh Files', run: () => studio.refreshFiles() },
      ],
    ],
    [
      'Edit',
      [
        menu('find', 'Find', { keys: '⌘F', when: file }),
        menu('replace', 'Find and Replace', { keys: '⌥⌘F', when: file }),
        menu('find-in-book', 'Find in Book…', { keys: '⇧⌘F', keywords: ['search', 'replace all', 'everywhere', 'all chapters'] }),
        menu('format-document', 'Format Document', { keys: '⌥⇧F', keywords: ['typstyle', 'tidy'], when: typ }),
        menu('next-spelling', 'Next Spelling or Grammar Mistake', { keys: '⌘;', keywords: ['spell check', 'typo', 'proofread'], when: file }),
        menu('prev-spelling', 'Previous Spelling or Grammar Mistake', { keywords: ['spell check', 'typo', 'proofread'], when: file }),
        menu('show-spelling', 'Show Spelling and Grammar', { keys: '⇧⌘;', keywords: ['spell check', 'typos', 'proofread', 'dictionary', 'whole book'] }),
        menu('add-comment', 'Add Comment…', { keys: '⌥⌘M', keywords: ['review'], when: selection }),
        editor('editor.action.gotoLine', 'Go to Line…', '⌃G'),
        { ...editor('editor.action.rename', 'Rename Label…', 'F2', ['rename symbol', 'refactor', 'references', 'cross-reference']), when: typ },
        { ...editor('editor.action.referenceSearch.trigger', 'Find All References', '⇧F12', ['go to references', 'peek references', 'usages', 'where cited', 'label']), when: typ },
        { id: 'next-error', title: 'Go to Next Error', keywords: ['problem'], when: errors, run: () => studio.nextProblem() },
        { id: 'fix-error', title: 'Fix Next Error with the Assistant', keywords: ['problem'], when: () => errors() && idle(), run: () => studio.fixProblem() },
        editor('editor.action.commentLine', 'Toggle Line Comment', '⌘/'),
        editor('editor.action.blockComment', 'Toggle Block Comment', '⌥⇧A'),
        editor('editor.foldAll', 'Fold All', '⌘K ⌘0', ['collapse']),
        editor('editor.unfoldAll', 'Unfold All', '⌘K ⌘J', ['expand']),
        editor('editor.action.trimTrailingWhitespace', 'Trim Trailing Whitespace', '⌘K ⌘X'),
        editor('editor.action.transformToUppercase', 'Transform to Uppercase'),
        editor('editor.action.transformToLowercase', 'Transform to Lowercase'),
        editor('editor.action.transformToTitlecase', 'Transform to Title Case'),
        editor('editor.action.sortLinesAscending', 'Sort Lines Ascending'),
        editor('editor.action.sortLinesDescending', 'Sort Lines Descending'),
        editor('editor.action.joinLines', 'Join Lines', '⌃J'),
        editor('editor.action.deleteLines', 'Delete Line', '⇧⌘K'),
        editor('editor.action.copyLinesDownAction', 'Copy Line Down', '⌥⇧↓', ['duplicate line']),
        editor('editor.action.moveLinesUpAction', 'Move Line Up', '⌥↑'),
        editor('editor.action.moveLinesDownAction', 'Move Line Down', '⌥↓'),
        editor('editor.action.selectHighlights', 'Select All Occurrences', '⇧⌘L', ['multiple cursors']),
        editor('editor.action.insertCursorAtEndOfEachLineSelected', 'Add Cursors to Line Ends', '⌥⇧I', ['multiple cursors']),
        editor('editor.action.smartSelect.expand', 'Expand Selection', '⌃⇧⌘→'),
        editor('editor.action.smartSelect.shrink', 'Shrink Selection', '⌃⇧⌘←'),
      ],
    ],
    [
      'View',
      [
        menu('toggle-sidebar', 'Toggle Sidebar', { keys: '⌘B' }),
        menu('toggle-preview', 'Toggle Preview', { keys: '⌥⌘P' }),
        menu('toggle-assistant', 'Toggle Assistant', { keys: '⌥⌘B', keywords: ['chat'] }),
        menu('show-files', 'Show Files', { keywords: ['explorer', 'sidebar'] }),
        menu('show-contents', 'Show Contents', { keywords: ['outline', 'chapters', 'table of contents', 'toc', 'word count'] }),
        menu('show-review', 'Show Review', { keywords: ['comments'] }),
        menu('show-history', 'Show History', { keywords: ['versions'] }),
        menu('show-tasks', 'Show Tasks', { keywords: ['assistant tasks', 'conversations', 'chats'] }),
        menu('show-git', 'Show Source Control', { keywords: ['git'] }),
        { id: 'show-code', title: 'Show Code Examples', when: hasCode, run: () => studio.revealSidebar('code') },
        menu('show-todo-tab', 'Open To Do in a Tab', { keywords: ['todos', 'todo', 'fixme', 'chapter'] }),
        menu('show-reports', 'Open Reports', { keywords: ['report', 'reports', 'by the numbers', 'counts', 'chapters', 'consistency', 'statistics', 'stats'] }),
        { id: 'show-todos', title: 'Show To Do in the Sidebar', keywords: ['to do', 'todos', 'fixme'], when: () => s().todos.length > 0, run: () => studio.revealSidebar('todos') },
        { id: 'next-todo', title: 'Next TODO in This Chapter', keywords: ['to do', 'fixme', 'go to'], when: () => s().todos.length > 0, run: () => studio.nextTodo() },
        { id: 'prev-todo', title: 'Previous TODO in This Chapter', keywords: ['to do', 'fixme', 'go to'], when: () => s().todos.length > 0, run: () => studio.nextTodo(true) },
        menu('show-in-preview', 'Show in Preview', { keywords: ['sync', 'jump'], when: typ }),
        menu('zoom-in', 'Zoom In', { keys: '⌘=', keywords: ['bigger', 'larger'], anywhere: true }),
        menu('zoom-out', 'Zoom Out', { keys: '⌘-', keywords: ['smaller'], anywhere: true }),
        menu('zoom-reset', 'Actual Size', { keys: '⌘0', keywords: ['reset zoom', '100%'], anywhere: true }),
        {
          id: 'full-screen',
          title: 'Toggle Full Screen',
          keys: '⌃⌘F',
          anywhere: true,
          run: async () => {
            const w = getCurrentWindow();
            await w.setFullscreen(!(await w.isFullscreen()));
          },
        },
      ],
    ],
    [
      'Book',
      [
        menu('export-pdf', 'Export PDF…', { keys: '⇧⌘E' }),
        menu('export-epub', 'Export EPUB…', { keywords: ['ebook', 'kindle', 'apple books', 'kobo', 'mobi'] }),
        menu('open-pdf', 'Open Exported PDF', { keys: '⌥⌘E' }),
        menu('print-mixam', 'Print with Mixam…', { keywords: ['printer'] }),
        menu('design-cover', 'Design Cover…'),
        menu('style-guide', 'Writing Style Guide'),
        { id: 'revise-style-guide', title: 'Revise Writing Style Guide…', keywords: ['style guide', 'change', 'edit', 'add a rule', 'modify'], when: () => s().styleGuide.exists && idle(), run: () => studio.reviseStyleGuide() },
        { id: 'redraft-style-guide', title: 'Redraft Writing Style Guide…', keywords: ['style guide', 're-run', 'again'], when: () => s().styleGuide.exists && idle(), run: () => studio.redraftStyleGuide() },
        { id: 'style-guide-templates', title: 'Writing Style Guide Templates…', keywords: ['style guide', 'template'], when: () => !!s().workspace, run: () => studio.openStyleTemplates() },
        { id: 'interview-style-guide', title: 'Write Style Guide by Interview…', keywords: ['style guide', 'questions', 'interview me'], when: () => idle(), run: () => studio.interviewStyleGuide() },
        menu('name-version', 'Name This Version…', { keywords: ['history', 'milestone'], when: () => s().history.status === 'ready' }),
        menu('setup-code', 'Runnable Code Examples…'),
        menu('add-makefile', 'Add a Makefile…'),
        menu('book-settings', 'Book Settings…', { keywords: ['page size', 'fonts'] }),
        { id: 'book-color', title: 'Choose a Colour for This Book…', keywords: ['peacock', 'window colour', 'color', 'theme', 'tint'], run: () => studio.openSettings('book-color') },
        { id: 'book-color-surprise', title: 'Surprise Me with a Colour', keywords: ['peacock', 'random colour', 'color'], run: () => studio.setBookColor(randomBookColor()) },
        { id: 'book-color-none', title: 'Remove This Book’s Colour', keywords: ['peacock', 'color'], when: () => !!effectiveBookColor(s().project.settings.color, s().peacockColor), run: () => studio.setBookColor(s().peacockColor ? 'none' : null) },
      ],
    ],
    [
      'Preview',
      [
        { id: 'restart-preview', title: 'Restart Preview', keywords: ['reload preview', 'refresh', 'tinymist'], run: () => studio.restartTypst() },
        { id: 'preview-cover', title: 'Show the Cover', when: () => studio.hasCover() && s().previewFile !== COVER_PREVIEW, run: () => studio.showCover() },
        { id: 'preview-book', title: 'Show the Book', keywords: ['main file'], when: () => !!s().previewFile, run: () => studio.showBook() },
        {
          id: 'preview-chapter',
          title: 'Show Only This Chapter',
          keywords: ['chapter preview', 'one chapter', 'faster preview', 'slow preview', 'long book'],
          when: () => s().names.chapters.length > 1 && !(!s().previewFile && s().previewScope === 'chapter'),
          run: () => studio.showInPreview('chapter'),
        },
        {
          id: 'preview-whole-book',
          title: 'Show the Whole Book',
          keywords: ['book preview', 'every chapter', 'all chapters'],
          when: () => !s().previewFile && s().previewScope === 'chapter',
          run: () => studio.showInPreview('book'),
        },
        // Any Typst file on its own: the one in front, and those outside the book (a cover, a scratch file).
        {
          id: 'preview-this-file',
          title: 'Show This File in the Preview',
          keywords: ['preview file', 'on its own', 'alone', 'scratch'],
          when: () => studio.canShowInPreview(s().active),
          run: () => studio.showFileInPreview(s().active!),
        },
        ...studio.filesToPreview().map((file) => ({
          id: `preview-file:${file}`,
          title: `Show in the Preview: ${file}`,
          keywords: ['preview file', 'on its own', 'alone'],
          when: () => s().previewFile !== file && file !== s().active,
          run: () => studio.showFileInPreview(file),
        })),
        { id: 'update-cover', title: 'Update Cover from Book', keywords: ['spine'], when: () => studio.hasCover() && studio.hasCoverSpec(), run: () => studio.updateCoverFromBook() },
        { id: 'export-cover', title: 'Export Cover', when: () => studio.hasCover() && !s().exporting, run: () => studio.exportCover() },
        {
          id: 'export-preview-file',
          title: 'Export the Previewed File to PDF',
          keywords: ['export file', 'pdf'],
          when: () => !!s().previewFile && !studio.showsCover() && !s().exporting,
          run: () => studio.exportPreviewFile(),
        },
      ],
    ],
    [
      'Assistant',
      [
        menu('new-task', 'New Task', { keys: '⌘T', keywords: ['new conversation', 'chat'] }),
        menu('task-done', 'Task Done', { keys: '⇧⌘D', when: () => !!s().agent.sessionId && !s().agent.running }),
        menu('ask-selection', 'Add Selection to Chat', { keys: '⌘I', keywords: ['ask', 'attach'], when: file }),
        { id: 'ask-about-selection', title: 'Ask About the Selection…', keywords: ['explain', 'question'], when: () => selection() && agentReady(), run: () => studio.events.emit('selection-card', 'ask') },
        { id: 'revise-selection', title: 'Revise the Selection…', keywords: ['rewrite', 'tighten', 'proofread'], when: () => selection() && agentReady(), run: () => studio.events.emit('selection-card', 'revise') },
        { id: 'review-selection', title: 'Review the Selection…', keywords: ['check', 'proofread', 'critique', 'suggest'], when: () => selection() && agentReady(), run: () => studio.events.emit('selection-card', 'review') },
        { id: 'options-for-selection', title: 'Options for the Selection…', keywords: ['versions', 'rewrite'], when: () => selection() && agentReady(), run: () => studio.events.emit('selection-card', 'options') },
        menu('fix-comments', 'Fix Review Comments', { when: () => idle() && s().review.comments.some((c) => c.status === 'open') }),
        menu('stop', 'Stop', { when: () => s().agent.running }),
        { id: 'resume', title: 'Resume', keywords: ['continue'], when: () => s().agent.stopped && !s().agent.running && !!s().agent.sessionId, run: () => studio.resume() },
        { id: 'compact', title: 'Compact the Conversation', keywords: ['summarize', 'context'], when: () => idle() && !!s().agent.sessionId, run: () => studio.compactTask() },
        ...CHAT_MODES.map(
          (mode): Spec => ({
            id: `mode-${mode}`,
            title: mode === 'auto' ? 'Switch to Auto' : `Switch to ${modeConfig(mode).label} Mode`,
            detail: menuEntry(mode).description,
            when: () => agentReady() && (s().agent.auto ? 'auto' : s().agent.mode) !== mode,
            run: () => studio.setMode(mode),
          }),
        ),
        {
          id: 'focus-composer',
          title: 'Write to the Assistant',
          keywords: ['message box', 'focus chat'],
          run: () => {
            studio.events.emit('show-agent-pane');
            studio.events.emit('focus-composer');
          },
        },
        { id: 'restart-assistant', title: 'Start the Assistant Again', keywords: ['opencode', 'reconnect'], when: () => s().agent.status === 'error', run: () => studio.startAgent() },
        menu('permissions', 'Permissions…'),
      ],
    ],
    ['Review', [{ id: 'clear-resolved', title: 'Clear Resolved Comments', when: () => s().review.comments.some((c) => c.status === 'resolved'), run: () => studio.clearResolved() }]],
    [
      'Source Control',
      [
        {
          id: 'git-init',
          title: 'Initialize Repository',
          keywords: ['git init', 'start', 'new repository'],
          when: () => s().git.status === 'ready' && !repo() && !s().git.busy,
          run: () => {
            studio.revealSidebar('git');
            return studio.git.init();
          },
        },
        {
          id: 'git-commit',
          title: 'Commit…',
          keywords: ['git'],
          when: () => gitIdle() && uncommitted(repo()) > 0,
          // The message box's words, as VS Code's Git: Commit; asked for when it's empty.
          run: () => studio.git.commitAsking(),
        },
        { id: 'git-commit-amend', title: 'Commit (Amend)', keywords: ['git', 'amend'], when: () => gitIdle() && s().git.log.some((c) => c.head), run: () => studio.git.commitAsking({ amend: true }) },
        { id: 'git-undo-commit', title: 'Undo Last Commit', keywords: ['git', 'reset'], when: () => gitIdle() && s().git.log.some((c) => c.head), run: () => studio.git.undoLastCommit() },
        { id: 'git-stage-all', title: 'Stage All Changes', keywords: ['git add'], when: () => gitIdle() && (repo()?.files.length ?? 0) > 0, run: () => studio.git.stage(['.']) },
        { id: 'git-unstage-all', title: 'Unstage All Changes', when: () => gitIdle() && (repo()?.staged.length ?? 0) > 0, run: () => studio.git.unstage(['.']) },
        { id: 'git-discard-all', title: 'Discard All Changes', keywords: ['git', 'revert', 'clean'], when: () => gitIdle() && unstaged(repo()!).length > 0, run: () => studio.git.discard(unstaged(repo()!), true) },
        { id: 'git-changes', title: 'What Changed', keywords: ['diff', 'git'], when: () => (repo()?.files.length ?? 0) > 0, run: () => studio.git.showWorking() },
        { id: 'git-pull', title: 'Pull', keywords: ['git'], when: () => gitIdle() && !!repo()?.upstream, run: () => studio.git.pull() },
        { id: 'git-push', title: 'Push', keywords: ['git'], when: () => gitIdle() && (!repo()!.upstream || repo()!.ahead > 0), run: () => studio.git.push() },
        { id: 'git-sync', title: 'Sync', keywords: ['git', 'pull', 'push'], when: () => gitIdle() && !!repo()!.branch, run: () => studio.git.sync() },
        { id: 'git-fetch', title: 'Fetch', keywords: ['git'], when: () => gitIdle() && !!repo()!.upstream, run: () => studio.git.fetch() },
        { id: 'git-checkout', title: 'Checkout to…', keywords: ['git', 'branch', 'switch'], when: () => gitIdle(), run: () => studio.git.pickBranch() },
        { id: 'git-create-branch', title: 'Create Branch…', keywords: ['git', 'branch', 'new'], when: () => gitIdle(), run: () => studio.git.createBranch() },
        { id: 'git-publish', title: 'Publish Branch', keywords: ['git', 'push'], when: () => gitIdle() && !!repo()!.branch && !repo()!.upstream, run: () => studio.git.publish() },
        { id: 'git-refresh', title: 'Refresh', keywords: ['git status'], when: () => !!repo(), run: () => studio.git.refresh() },
        { id: 'git-copy-branch', title: 'Copy Branch Name', when: () => !!repo()?.branch, run: () => studio.copy(repo()!.branch!, 'Branch name copied') },
      ],
    ],
    [
      'Code',
      [
        { id: 'code-run-all', title: 'Run All Code Examples', when: () => s().code.cells.length > 0, run: () => studio.code.runAll() },
        { id: 'code-run-stale', title: 'Run Code Examples Not Up to Date', when: () => s().code.cells.length > 0, run: () => studio.code.runAll({ onlyStale: true }) },
      ],
    ],
    [
      'Settings',
      [
        menu('settings', 'Open Settings', { keys: '⌘,', keywords: ['preferences'], anywhere: true }),
        { id: 'settings-editor', title: 'Editor Settings', keywords: ['text size', 'font', 'word wrap', 'rulers', 'column', 'marks', 'colour', 'color', 'preferences'], anywhere: true, run: () => studio.openSettings('editor') },
        { id: 'about', title: 'About Foreword', keywords: ['version', 'credits'], anywhere: true, run: () => studio.openAbout() },
        { id: 'check-updates', title: 'Check for Updates', keywords: ['update', 'upgrade', 'new version'], anywhere: true, run: () => void studio.checkForUpdates({ dialog: true }) },
        { id: 'settings-assistant', title: 'Assistant Settings', keywords: ['claude', 'codex', 'gemini', 'antigravity', 'opencode', 'sign in', 'preferences'], anywhere: true, run: () => studio.openSettings('assistant') },
        { id: 'settings-tools', title: 'Tools (Tinymist, Git)', keywords: ['preferences'], anywhere: true, run: () => studio.openSettings('tools') },
        { id: 'settings-file', title: 'Open the Settings File', keywords: ['json', 'config'], anywhere: true, run: () => studio.openConfigFile() },
        // As VS Code's Preferences: Color Theme, without a list: the two others than the one in use.
        ...(['light', 'dark', 'system'] as const).map((theme) => ({
          id: `theme-${theme}`,
          title: theme === 'system' ? 'Light or Dark as the Mac Is' : `Use the ${theme === 'light' ? 'Light' : 'Dark'} Theme`,
          keywords: ['theme', 'color theme', 'colour', 'appearance', 'light mode', 'dark mode', theme],
          anywhere: true,
          when: () => s().settings.theme !== theme,
          run: () => studio.updateSettings({ theme }),
        })),
        {
          id: 'toggle-spelling',
          title: `Turn Spelling Check ${s().settings.checkSpelling ? 'Off' : 'On'}`,
          keywords: ['spell check', 'squiggles', 'red underline', 'proofread'],
          anywhere: true,
          run: () => studio.updateSettings({ checkSpelling: !s().settings.checkSpelling }),
        },
        {
          id: 'toggle-grammar',
          title: `Turn Grammar Check ${s().settings.checkGrammar ? 'Off' : 'On'}`,
          keywords: ['grammar check', 'squiggles', 'blue underline', 'proofread'],
          anywhere: true,
          run: () => studio.updateSettings({ checkGrammar: !s().settings.checkGrammar }),
        },
        {
          id: 'toggle-format-on-save',
          title: `Turn Format on Save ${s().settings.formatOnSave ? 'Off' : 'On'}`,
          keywords: ['typstyle'],
          anywhere: true,
          run: () => {
            const on = !s().settings.formatOnSave;
            studio.updateSettings({ formatOnSave: on });
            studio.toast(on ? 'Typst files are formatted when saved.' : 'Typst files are saved as written.');
          },
        },
      ],
    ],
    ['Help', [menu('typst-guide', 'Typst Basics', { keywords: ['help', 'syntax', 'markup', 'guide'], anywhere: true }), menu('take-tour', 'Take the Tour', { keywords: ['tutorial', 'welcome', 'getting started', 'help', 'introduction'] })]],
    [
      'Window',
      [
        menu('prev-tab', 'Show Previous Tab', { keys: '⌃⇧⇥', when: () => s().tabs.length > 1 }),
        menu('next-tab', 'Show Next Tab', { keys: '⌃⇥', when: () => s().tabs.length > 1 }),
        { id: 'reload-window', title: 'Reload Window', keywords: ['refresh', 'restart'], anywhere: true, run: () => studio.reloadWindow() },
        { id: 'close-window', title: 'Close Window', keys: '⇧⌘W', anywhere: true, run: () => getCurrentWindow().close() },
      ],
    ],
  ];
  return groups.flatMap(([category, specs]) =>
    specs.map(({ anywhere, when, ...c }): Command => ({ ...c, category, when: anywhere ? when : () => book() && (when?.() ?? true) })),
  );
}

/** The commands that apply now. */
export const available = (commands: Command[]) => commands.filter((c) => c.when?.() ?? true);

export type CommandRow = {
  command: Command;
  /** commandLabel(command), and where the query matched in it (none for a keyword match). */
  label: string;
  positions: number[];
  /** One of the recently used commands. */
  recent: boolean;
};

/**
 * The palette's list. With nothing typed: the recently used commands (newest
 * first), then the rest by name. Otherwise those that match (the starts of
 * words, see `wordMatch`), best first, matched as "File: Save", as "Save"
 * alone, or by a keyword (which ranks a little lower); recently used ones a
 * little higher. "Open Recent:" alone (⌃R): the recent books, newest first.
 */
export function rankCommands(commands: Command[], query: string, recent: string[]): CommandRow[] {
  const q = query.trim();
  const isRecent = new Set(recent);
  const row = (command: Command, positions: number[] = []): CommandRow => ({ command, label: commandLabel(command), positions, recent: isRecent.has(command.id) });
  if (q.toLowerCase() === RECENT_BOOKS_QUERY.trim().toLowerCase()) {
    // By score, the shortest names would come first.
    return commands.filter((c) => c.id.startsWith(RECENT_BOOK_ID)).map((c) => row(c, wordMatch(q, commandLabel(c))?.positions));
  }
  if (!q) {
    const byId = new Map(commands.map((c) => [c.id, c]));
    const first = recent.map((id) => byId.get(id)).filter((c): c is Command => !!c);
    const rest = commands.filter((c) => !isRecent.has(c.id)).sort((a, b) => commandLabel(a).localeCompare(commandLabel(b)));
    return [...first, ...rest].map((c) => row(c));
  }
  const out: { row: CommandRow; score: number }[] = [];
  for (const c of commands) {
    const prefix = c.category.length + 2;
    const candidates = [
      wordMatch(q, commandLabel(c)),
      ((m) => m && { score: m.score, positions: m.positions.map((p) => p + prefix) })(wordMatch(q, c.title)),
      ...(c.keywords ?? []).map((k) => ((m) => m && { score: m.score - 4, positions: [] })(wordMatch(q, k))),
    ].filter((m) => !!m);
    if (!candidates.length) continue;
    const best = candidates.reduce((a, b) => (b.score > a.score ? b : a));
    out.push({ row: row(c, best.positions), score: best.score + (isRecent.has(c.id) ? 3 : 0) });
  }
  return out.sort((a, b) => b.score - a.score).map((x) => x.row);
}

const RECENT_KEY = 'studio.recentCommands';
const RECENT_MAX = 8;

/** The recently used commands' ids, newest first (this machine's, like VS Code's). */
export function recentCommands(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export const withRecent = (recent: string[], id: string) => [id, ...recent.filter((x) => x !== id)].slice(0, RECENT_MAX);

/** Run a command from the palette: the palette closes first, and a failure is shown, not thrown. */
export function runCommand(studio: Studio, command: Command) {
  studio.closeQuickOpen();
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(withRecent(recentCommands(), command.id)));
  } catch {}
  void (async () => {
    try {
      await command.run();
    } catch (e) {
      studio.toast(errorMessage(e), 'error');
    }
  })();
}
