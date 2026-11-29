// Foreword's own tools (src/app/studio-tools.ts) as the assistants name
// them: Claude Code "mcp__foreword__set_model", OpenCode
// "foreword_set_model", others "foreword.set_model". The chat
// describes them, and the permission rules let them run without asking: they
// change only what the author asked for, and never what the assistant may do.

/** The MCP server's name. */
export const STUDIO_TOOLS = 'foreword';

/** The permission rules' action for them (ACP's asks are mapped to it). */
export const STUDIO_TOOL_ACTION = STUDIO_TOOLS;

/** The tools (studio-tools.ts has them). OpenCode asks about each by its own action, "foreword_set_model". */
export const STUDIO_TOOL_NAMES = [
  'get_settings',
  'change_settings',
  'list_models',
  'set_model',
  'switch_assistant',
  'set_mode',
  'open_settings',
  'view_pages',
  'book_outline',
  'book_problems',
  'review_comments',
  'book_profile',
] as const;

/** Those that change nothing (opening Settings is for the author to act): never asked about. The others follow the settings permission. */
export const STUDIO_LOOK_TOOLS: readonly string[] = ['get_settings', 'list_models', 'open_settings', 'view_pages', 'book_outline', 'book_problems', 'review_comments', 'book_profile'];

/** The tool's own name ("set_model") from the name an assistant gives it, or null if it isn't one of ours. */
export function studioToolName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const m = /^(?:mcp__)?foreword(?:__|[_./:])([a-z_]+)$/i.exec(name.trim());
  return m ? m[1].toLowerCase() : null;
}
