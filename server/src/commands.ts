import { query, type Query, type SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { HOME } from './fsguard.js';
import { CLAUDE } from './runner.js';

// Built-ins that only make sense in a terminal or are covered elsewhere in the app.
const HIDE = new Set(['clear', 'color', 'config', 'focus', 'heapdump', 'mcp', 'agents', 'list-agents', 'model', 'effort', 'fast',
  'output-style', 'rename', 'import', 'reload-plugins', 'reload-skills', 'design-consent', 'design-revoke', 'team-onboarding',
  'auto-mode-setup', 'extra-usage', 'usage-credits', 'ultrareview', 'autocomplete', 'autocompact', 'doctor', 'workflow-launch-exec']);

export type Command = { name: string; description: string; argumentHint: string; builtin: boolean };

const cache = new Map<string, { at: number; list: Promise<Command[]>; skills?: Set<string> }>();
const TTL = 10 * 60_000;
const MAX_CACHED = 50;
const MAX_PROBES = 3; // Claude Code processes started just to list commands/models, at once
let probes = 0;
const queue: (() => void)[] = [];

/** Skills and slash commands available in `cwd` (user + project + plugins). Cached per folder for 10 minutes. */
export function commandsFor(cwd: string): Promise<Command[]> {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < TTL) return hit.list;
  const list = probe(cwd).catch((e) => { cache.delete(cwd); throw e; });
  cache.delete(cwd);
  const entry: { at: number; list: Promise<Command[]>; skills?: Set<string> } = { at: Date.now(), list };
  list.then((l) => { entry.skills = new Set(l.filter((c) => !c.builtin).map((c) => c.name)); }, () => {});
  cache.set(cwd, entry);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!); // Map keeps insertion order: drop the oldest
  return list;
}

/** Skill names in `cwd` if they've been looked up already (the app does when the / picker opens), else null. */
export const knownSkills = (cwd: string): Set<string> | null => cache.get(cwd)?.skills ?? null;

export type Model = { value: string; displayName: string; description: string; efforts: string[] };
let models: Promise<Model[]> | undefined;
/** Models this account can use, with their effort levels. Cached for the life of the server. */
export function modelList(): Promise<Model[]> {
  models ??= withProbe(HOME, async (q) => (await q.supportedModels()).map((m) => ({
    value: m.value, displayName: m.displayName, description: m.description, efforts: m.supportedEffortLevels ?? [],
  }))).catch((e) => { models = undefined; throw e; });
  return models;
}

const probe = (cwd: string) => withProbe(cwd, async (q): Promise<Command[]> => {
    const all: SlashCommand[] = await q.supportedCommands();
    const seen = new Set<string>();
    return all
      .filter((c) => !c.name.startsWith('__') && !(c.builtin && HIDE.has(c.name)) && !seen.has(c.name) && seen.add(c.name))
      .map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint ?? '', builtin: !!c.builtin }))
      .sort((a, b) => Number(a.builtin) - Number(b.builtin) || a.name.localeCompare(b.name));
});

async function withProbe<T>(cwd: string, fn: (q: Query) => Promise<T>): Promise<T> {
  if (probes >= MAX_PROBES) await new Promise<void>((r) => queue.push(r));
  probes++;
  try { return await probeOnce(cwd, fn); } finally { probes--; queue.shift()?.(); }
}

async function probeOnce<T>(cwd: string, fn: (q: Query) => Promise<T>): Promise<T> {
  // An idle streaming query: starts the CLI, answers the control request, never sends a prompt.
  const q = query({
    prompt: { async *[Symbol.asyncIterator]() { await new Promise(() => {}); } },
    options: { cwd, pathToClaudeCodeExecutable: CLAUDE, settingSources: ['user', 'project'] },
  });
  try {
    return await fn(q);
  } finally {
    q.close();
  }
}
