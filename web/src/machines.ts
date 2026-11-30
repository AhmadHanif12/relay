import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useQuery } from '@tanstack/react-query';

export type Machine = { id: string; name: string; url: string; accent: string };
export type MachineInfo = { name: string; host: string; home: string; version: number };

export const ACCENTS = ['#D97757', '#5B8DB8', '#6A9A5B', '#A57BC4', '#C9A13B', '#4FA3A0'];
export const INSTALL = 'curl -fsSL https://github.com/AhmadHanif12/relay/releases/latest/download/install.sh | bash';

// ponytail: localStorage via zustand persist; the seed is the machine serving this page.
export const useMachines = create<{ machines: Machine[] }>()(persist(
  () => ({ machines: [{ id: 'local', name: '', url: location.origin, accent: ACCENTS[0] }] }),
  { name: 'relay.machines' },
));
export const setMachines = (f: (m: Machine[]) => Machine[]) => useMachines.setState((s) => ({ machines: f(s.machines) }));

/** First machine is the default (old #/s/<id> routes, new-session preselect). */
export const useMachine = (id?: string) => {
  const ms = useMachines((s) => s.machines);
  return ms.find((m) => m.id === id) ?? (id ? undefined : ms[0]);
};

/** "box" | "box.tail.ts.net" | "https://box.tail.ts.net/" -> "https://box.tail.ts.net" */
export function normalizeUrl(input: string, known: Machine[]): string {
  let s = input.trim().replace(/\/+$/, '');
  if (!s) throw new Error('Enter a host name or URL');
  if (!/^https?:\/\//.test(s)) {
    if (!s.includes('.')) {
      // Bare host: borrow the tailnet suffix from this page or any known machine.
      const suffix = [location.host, ...known.map((m) => new URL(m.url).host)].map((h) => h.match(/^[^.]+(\.[^.]+\.ts\.net)$/)?.[1]).find(Boolean);
      if (!suffix) throw new Error('Use the full name, like box.your-tailnet.ts.net');
      s += suffix;
    }
    s = `https://${s}`;
  }
  try { return new URL(s).origin; } catch { throw new Error('That doesn\'t look like a URL'); }
}

export const fetchInfo = async (url: string) => {
  const r = await fetch(`${url}/api/machine`, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return (await r.json()) as MachineInfo;
};

/** Online probe: every 10s while mounted and the tab is visible. Fills in the name of a freshly seeded machine. */
export const useInfo = (m: Machine) => useQuery({
  queryKey: ['machine', m.url],
  queryFn: async () => {
    const info = await fetchInfo(m.url);
    if (!m.name) setMachines((ms) => ms.map((x) => (x.id === m.id && !x.name ? { ...x, name: info.name } : x)));
    return info;
  },
  refetchInterval: 10_000, retry: false,
});

export const machineName = (m?: Machine) => m?.name || (m ? new URL(m.url).hostname.split('.')[0] : 'machine');
