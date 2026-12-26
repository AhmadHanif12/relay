import { query, type Query, type SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { realpathSync, statSync } from 'node:fs';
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

export type UsageWindow = { label: string; used: number; resetsAt: string | null };
export type PlanUsage = { plan: string | null; windows: UsageWindow[] };
let usage: { at: number; value: Promise<PlanUsage | null> } | undefined;
/** Claude plan limits (5-hour, weekly, per-model weekly) as % used, cached for a minute. null = not a Claude plan login, or unknown. */
export function planUsage(): Promise<PlanUsage | null> {
  if (usage && Date.now() - usage.at < 60_000) return usage.value;
  const value = withProbe(HOME, async (q) => {
    // ponytail: experimental SDK method; if it's renamed this returns null and the app shows "not available".
    const get = (q as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof get !== 'function') return null;
    const u = await get.call(q, { skipBehaviors: true });
    const r = u?.rate_limits;
    if (!u?.rate_limits_available || !r) return null;
    const w = (label: string, x?: { utilization: number | null; resets_at: string | null } | null) =>
      x && x.utilization !== null ? [{ label, used: Math.round(x.utilization), resetsAt: x.resets_at }] : [];
    const windows: UsageWindow[] = [...w('Current session (5 hours)', r.five_hour), ...w('This week', r.seven_day),
      ...w('This week (Opus)', r.seven_day_opus), ...w('This week (Sonnet)', r.seven_day_sonnet),
      ...(r.model_scoped ?? []).flatMap((m: { display_name: string; utilization: number | null; resets_at: string | null }) => w(`This week (${m.display_name})`, m))];
    return { plan: u.subscription_type ?? null, windows };
  }).catch(() => null);
  usage = { at: Date.now(), value };
  return value;
}

/** A faster speed a model offers; description says what it costs, and both apps show it as it is. */
export type Tier = { id: string; name: string; description: string };
export type Model = { value: string; displayName: string; description: string; efforts: string[]; tiers: Tier[] };
const FAST: Tier = { id: 'fast', name: 'Fast', description: "Up to 2.5x faster. Not included in your plan: billed extra to your usage credits (or API account), the chat so far too. Without credits it runs at standard speed" };
let models: { key: string; at: number; list: Promise<Model[]> } | undefined;
/** Which Claude Code is installed: an update swaps the binary the launcher points at. */
const installed = () => { try { const p = realpathSync(CLAUDE); return `${p}:${statSync(p).mtimeMs}`; } catch { return ''; } };
/** Models this account can use, with their effort levels and speeds. Asked again after a Claude Code update (a new model shows up
 *  there first), and at least hourly (the account's plan can change). */
export function modelList(): Promise<Model[]> {
  const key = installed();
  if (!models || models.key !== key || Date.now() - models.at > 3_600_000) {
    const list = withProbe(HOME, async (q) => (await q.supportedModels()).map((m) => ({
      value: m.value, displayName: m.displayName, description: m.description, efforts: m.supportedEffortLevels ?? [],
      tiers: m.supportsFastMode && !/opus-4-8/.test(m.resolvedModel ?? m.value) ? [FAST] : [], // Opus 4.8: still listed, but the API now refuses it
    }))).catch((e) => { if (models?.list === list) models = undefined; throw e; });
    models = { key, at: Date.now(), list };
  }
  return models.list;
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
