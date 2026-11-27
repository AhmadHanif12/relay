import { useQuery } from '@tanstack/react-query';

export type Session = {
  id: string; cwd: string; title: string; model: string; permission_mode: string;
  status: 'idle' | 'running' | 'error'; created_at: number; updated_at: number; live: boolean;
  effort: string | null; compact_window: string | null;
};
export type Settings = Partial<Pick<Session, 'model' | 'permission_mode' | 'effort' | 'compact_window'>>;
export type Command = { name: string; description: string; argumentHint: string; builtin: boolean };
export type Model = { value: string; displayName: string; description: string; efforts: string[] };
export type Context = { totalTokens: number; maxTokens: number; percentage: number; model: string; categories: { name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' }[] };
export type Dir = { path: string; parent: string | null; dirs: string[] };

async function req<T>(path: string, body?: unknown, method = 'POST'): Promise<T> {
  const r = await fetch(path, body === undefined ? undefined : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error ?? r.statusText), { status: r.status });
  return j as T;
}

export const api = {
  sessions: () => req<Session[]>('/api/sessions'),
  session: (id: string) => req<Session>(`/api/sessions/${id}`),
  fs: (path?: string) => req<Dir>(`/api/fs${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  recentFolders: () => req<string[]>('/api/recent-folders'),
  create: (b: { cwd: string; model: string; permission_mode: string; prompt: string } & Settings) => req<Session>('/api/sessions', b),
  patch: (id: string, b: Settings) => req<Session>(`/api/sessions/${id}`, b, 'PATCH'),
  context: (id: string) => req<Context>(`/api/sessions/${id}/context`),
  commands: (cwd: string) => req<Command[]>(`/api/commands?cwd=${encodeURIComponent(cwd)}`),
  models: () => req<Model[]>('/api/models'),
  prompt: (id: string, text: string) => req(`/api/sessions/${id}/prompt`, { text }),
  interrupt: (id: string) => req(`/api/sessions/${id}/interrupt`, {}),
  archive: (id: string) => req(`/api/sessions/${id}/archive`, {}),
};

/** $HOME, for showing paths as ~/… */
export const useHome = () => useQuery({ queryKey: ['fs', ''], queryFn: () => api.fs(), staleTime: Infinity }).data?.path;

const FALLBACK_MODELS: Model[] = [
  { value: 'opus', displayName: 'Opus', description: 'Most capable, for hard multi-step work', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'sonnet', displayName: 'Sonnet', description: 'Fast and strong for everyday coding', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'haiku', displayName: 'Haiku', description: 'Quickest, for small tasks', efforts: [] },
];
const modelsQ = { queryKey: ['models'], queryFn: api.models, staleTime: Infinity };
export const useModels = () => {
  const { data } = useQuery(modelsQ);
  return data?.length ? data : FALLBACK_MODELS; // ponytail: fallback doubles as the loading placeholder
};
export const modelLabel = (models: Model[], k: string) => {
  const n = models.find((m) => m.value === k)?.displayName ?? k;
  return n.replace(/ \(.*\)$/, ''); // "Default (recommended)" -> "Default"
};
export const useCommands = (cwd?: string | null) =>
  useQuery({ queryKey: ['commands', cwd], queryFn: () => api.commands(cwd!), enabled: !!cwd, staleTime: 5 * 60_000 }).data ?? [];

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const effortLabel = (e: string | null) => (e ? e[0].toUpperCase() + e.slice(1) : 'Model default');
export const WINDOWS = [
  { key: 'auto', label: 'Auto', desc: 'Compact near the model\'s limit' },
  { key: '200000', label: '200K', desc: 'Compact at 200K tokens' },
  { key: '500000', label: '500K', desc: 'Compact at 500K tokens' },
  { key: '1000000', label: '1M', desc: 'Compact at 1M tokens' },
];
export const windowLabel = (w: string | null) => WINDOWS.find((o) => o.key === (w ?? 'auto'))?.label ?? `${Math.round(+w! / 1000)}K`;
/** 30412 -> "30.4k", 200000 -> "200k", 1e6 -> "1m" (the CLI's own style). */
export const kTokens = (n: number) =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(1)}m` : n >= 1e5 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : `${n}`;
export const MODES = [
  { key: 'acceptEdits', label: 'Auto edits', desc: 'Edits apply without asking' },
  { key: 'plan', label: 'Plan', desc: 'Read-only, proposes a plan' },
  { key: 'default', label: 'Ask', desc: 'Unapproved tools are denied until approvals ship' },
];
export const modeLabel = (k: string) => MODES.find((m) => m.key === k)?.label ?? k;
