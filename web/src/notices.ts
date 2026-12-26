import { useMachines, type Machine } from './machines';

// Browser notifications from each machine's /ws/notices. ponytail: no service worker, so these only fire while a tab is open.
const socks = new Map<string, WebSocket>(); // by machine url
const shown = new Map<string, Notification>(); // by tag (approvalId / sessionId)

const onScreen = (m: Machine, sid: string) => {
  const r = location.hash.match(/^#\/(?:m\/([\w-]+)\/)?s\/([\w-]+)/);
  return !!r && r[2] === sid && (r[1] ?? useMachines.getState().machines[0]?.id) === m.id;
};

function notify(m: Machine, sid: string, tag: string, title: string, body: string) {
  if (Notification.permission !== 'granted') return;
  shown.get(tag)?.close();
  const n = new Notification(title || 'Relay', { body, tag });
  n.onclick = () => { focus(); location.hash = `#/m/${m.id}/s/${sid}`; n.close(); };
  n.onclose = () => { if (shown.get(tag) === n) shown.delete(tag); };
  shown.set(tag, n);
}

function open(m: Machine, delay = 2000) {
  const u = new URL(m.url);
  const ws = new WebSocket(`${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}/ws/notices`);
  socks.set(m.url, ws);
  ws.onmessage = (e) => {
    const n = JSON.parse(e.data);
    if (n.kind === 'approval' && !shown.has(n.approvalId) && (document.hidden || !onScreen(m, n.sessionId))) notify(m, n.sessionId, n.approvalId, n.title, n.summary);
    else if (n.kind === 'approval_done') shown.get(n.approvalId)?.close();
    else if (n.kind === 'done' && n.checks && (document.hidden || !onScreen(m, n.sessionId))) notify(m, n.sessionId, `${n.sessionId}/checks`, n.title, n.preview);
    else if (n.kind === 'done' && !n.checks && document.hidden) notify(m, n.sessionId, n.sessionId, n.title, n.error ? 'Stopped with an error' : n.preview || 'Finished');
  };
  ws.onopen = () => { delay = 1000; }; // next retry after a drop waits 2s
  ws.onclose = () => {
    if (socks.get(m.url) !== ws) return; // removed or replaced
    setTimeout(() => { if (socks.get(m.url) === ws) open(m, Math.min(delay * 2, 60_000)); }, delay);
  };
}

function sync(ms: Machine[]) {
  for (const [url, ws] of socks) if (!ms.some((m) => m.url === url)) { socks.delete(url); ws.close(); }
  for (const m of ms) if (!socks.has(m.url)) open(m);
}

export const canNotify = typeof Notification !== 'undefined';

let started = false;
export function startNotices() {
  if (started || !canNotify) return;
  started = true;
  sync(useMachines.getState().machines);
  useMachines.subscribe((s) => sync(s.machines));
}
