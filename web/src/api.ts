import { useQuery } from '@tanstack/react-query';

export type Session = {
  id: string; cwd: string; title: string; model: string; permission_mode: string;
  status: 'idle' | 'running' | 'error'; created_at: number; updated_at: number; live: boolean;
};
export type Dir = { path: string; parent: string | null; dirs: string[] };

async function req<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j as T;
}

export const api = {
  sessions: () => req<Session[]>('/api/sessions'),
  session: (id: string) => req<Session>(`/api/sessions/${id}`),
  fs: (path?: string) => req<Dir>(`/api/fs${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  recentFolders: () => req<string[]>('/api/recent-folders'),
  create: (b: { cwd: string; model: string; permission_mode: string; prompt: string }) => req<Session>('/api/sessions', b),
  prompt: (id: string, text: string) => req(`/api/sessions/${id}/prompt`, { text }),
  interrupt: (id: string) => req(`/api/sessions/${id}/interrupt`, {}),
  archive: (id: string) => req(`/api/sessions/${id}/archive`, {}),
};

/** $HOME, for showing paths as ~/… */
export const useHome = () => useQuery({ queryKey: ['fs', ''], queryFn: () => api.fs(), staleTime: Infinity }).data?.path;

export const MODELS = [
  { key: 'opus', label: 'Opus' }, { key: 'sonnet', label: 'Sonnet' }, { key: 'haiku', label: 'Haiku' },
];
export const MODES = [
  { key: 'acceptEdits', label: 'Auto edits', desc: 'Edits apply without asking' },
  { key: 'plan', label: 'Plan', desc: 'Read-only, proposes a plan' },
  { key: 'default', label: 'Ask', desc: 'Unapproved tools are denied until approvals ship' },
];
export const modelLabel = (k: string) => MODELS.find((m) => m.key === k)?.label ?? k;
export const modeLabel = (k: string) => MODES.find((m) => m.key === k)?.label ?? k;
