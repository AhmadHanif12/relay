import { query, type SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { CLAUDE } from './runner.js';

// Built-ins that only make sense in a terminal or are covered elsewhere in the app.
const HIDE = new Set(['clear', 'color', 'config', 'focus', 'heapdump', 'mcp', 'agents', 'list-agents', 'model', 'effort', 'fast',
  'output-style', 'rename', 'import', 'reload-plugins', 'reload-skills', 'design-consent', 'design-revoke', 'team-onboarding',
  'auto-mode-setup', 'extra-usage', 'usage-credits', 'ultrareview', 'autocomplete', 'autocompact', 'doctor', 'workflow-launch-exec']);

export type Command = { name: string; description: string; argumentHint: string; builtin: boolean };

const cache = new Map<string, { at: number; list: Promise<Command[]> }>();
const TTL = 10 * 60_000;

/** Skills and slash commands available in `cwd` (user + project + plugins). Cached per folder for 10 minutes. */
export function commandsFor(cwd: string): Promise<Command[]> {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < TTL) return hit.list;
  const list = probe(cwd).catch((e) => { cache.delete(cwd); throw e; });
  cache.set(cwd, { at: Date.now(), list });
  return list;
}

async function probe(cwd: string): Promise<Command[]> {
  // An idle streaming query: starts the CLI, answers the control request, never sends a prompt.
  const q = query({
    prompt: { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } },
    options: { cwd, pathToClaudeCodeExecutable: CLAUDE, settingSources: ['user', 'project'] },
  });
  try {
    const all: SlashCommand[] = await q.supportedCommands();
    const seen = new Set<string>();
    return all
      .filter((c) => !c.name.startsWith('__') && !(c.builtin && HIDE.has(c.name)) && !seen.has(c.name) && seen.add(c.name))
      .map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint ?? '', builtin: !!c.builtin }))
      .sort((a, b) => Number(a.builtin) - Number(b.builtin) || a.name.localeCompare(b.name));
  } finally {
    q.close();
  }
}
