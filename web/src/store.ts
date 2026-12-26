import { create } from 'zustand';
import { toast } from 'sonner';
import { buzz } from './motion';
import { freeWhenLoaded, uploadUrl } from './components/images';
import { relay } from './api';

export type RelayEvent = { seq: number; type: string; data: any };

type ChatState = {
  sessionId: string | null; // `${base}|${id}`: identity is (machine, session)
  events: RelayEvent[];
  lastSeq: number;
  streaming: string[]; // live text deltas of the assistant message in flight (not persisted)
  output: Record<string, string>; // tool call id -> the end of what a running command has printed (not persisted)
  pending: { id: number; text: string; images?: string[] }[]; // optimistic user bubbles awaiting their relay_prompt event
  connected: boolean;
  connects: number; // bumps on every (re)connect so the header dot can pulse
  caughtUp: boolean;
  older: number; // cursor for loadOlder (seq to page back from), 0 = nothing older on the server
  head: number;  // events prepended by loadOlder, so the screen can keep row keys stable
};

export const useChat = create<ChatState>(() => ({
  sessionId: null, events: [], lastSeq: 0, streaming: [], output: {}, pending: [], connected: false, connects: 0, caughtUp: false, older: 0, head: 0,
}));
const PAGE = 150;

export const arrived = new Map<string, number>();

let ws: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let dropped = false;
let wsUrl = '';
let apiBase = '';
let paged = false; // current socket opened with ?limit: its relay_caught_up carries the older-history cursor

function connect() {
  const { sessionId, caughtUp } = useChat.getState();
  if (!sessionId || (ws && ws.readyState <= WebSocket.OPEN)) return;
  if (!caughtUp) useChat.setState({ events: [], lastSeq: 0 }); // first page cut short: redo it (the cursor comes with relay_caught_up)
  const { lastSeq } = useChat.getState();
  paged = !lastSeq;
  const sock = new WebSocket(`${wsUrl}?after=${lastSeq}${paged ? `&limit=${PAGE}` : ''}`);
  ws = sock;
  sock.onopen = () => {
    useChat.setState((s) => ({ connected: true, connects: s.connects + 1 }));
    if (dropped) toast.success('Back online', { id: 'conn', duration: 1800 });
    dropped = false;
  };
  sock.onmessage = (m) => {
    if (ws !== sock) return;
    const e = JSON.parse(m.data);
    if (e.type === 'relay_caught_up') return useChat.setState(paged ? { caughtUp: true, older: e.before ?? 0 } : { caughtUp: true });
    if (e.type === 'partial') {
      const ev = e.data;
      if (ev.type === 'message_start') useChat.setState({ streaming: [] });
      else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta')
        useChat.setState((s) => ({ streaming: [...s.streaming, ev.delta.text] }));
      else if (ev.type === 'tool_output') useChat.setState((s) => ({ output: { ...s.output, [ev.id]: ev.text } }));
      return;
    }
    if (e.type === 'relay_prompt' && e.data.images?.length) {
      const p = useChat.getState().pending.find((x) => x.text === e.data.text && x.images?.length);
      if (p) freeWhenLoaded(p.images!, e.data.images.map((i: { id: string; media_type: string }) => uploadUrl(apiBase, i)));
    }
    useChat.setState((s) => {
      if (e.seq <= s.lastSeq) return s;
      const i = e.type === 'relay_prompt' ? s.pending.findIndex((p) => p.text === e.data.text) : -1;
      return {
        // A rewind takes back its range (from the prompt on): gone from the chat as it is from a reload.
        events: [...(e.type === 'relay_rewind' ? s.events.filter((x) => x.seq < e.data.from) : s.events), e], lastSeq: e.seq,
        pending: i < 0 ? s.pending : s.pending.filter((_, j) => j !== i),
        // A turn ended with no reply line (stopped mid-stream): its streamed text goes too.
        streaming: e.type === 'assistant' || e.type === 'result' || e.type === 'relay_partial_text' || (e.type === 'relay_status' && e.data.status === 'idle') ? [] : s.streaming,
      };
    });
    // Approvals that arrive live are pending until a session refetch newer than this says otherwise.
    if (useChat.getState().caughtUp && e.type === 'relay_approval') { arrived.set(e.data.id, Date.now()); buzz([30, 60, 30]); }
    if (useChat.getState().caughtUp && e.type === 'relay_status' && e.data.status === 'idle') buzz(25);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    if (useChat.getState().connected) { dropped = true; toast.loading('Reconnecting…', { id: 'conn' }); }
    useChat.setState({ connected: false, streaming: [], output: {} });
    clearTimeout(retry);
    retry = setTimeout(connect, 1500);
  };
}

/** Prepend the next older page of history (the chat calls this near the top). */
let loadingOlder = false;
export async function loadOlder() {
  const { sessionId, older } = useChat.getState();
  if (!sessionId || !older || loadingOlder) return;
  loadingOlder = true;
  try {
    const p = await relay(apiBase).events(sessionId.slice(sessionId.lastIndexOf('|') + 1), older, PAGE);
    useChat.setState((s) => {
      if (s.sessionId !== sessionId) return s;
      const first = s.events[0]?.seq ?? Infinity;
      const add = p.events.filter((e) => e.seq < first);
      return { events: [...add, ...s.events], older: p.before, head: s.head + add.length };
    });
  } catch { /* stays loadable; the next scroll to the top retries */ } finally { loadingOlder = false; }
}

/** Every older page, for find-in-chat. False if a page failed or the chat changed meanwhile.
 * ponytail: whole history in memory; fine for a few thousand rows, search server-side past that. */
export async function loadAll(): Promise<boolean> {
  while (loadingOlder) await new Promise((r) => setTimeout(r, 50));
  const { sessionId } = useChat.getState();
  if (!sessionId) return false;
  loadingOlder = true;
  try {
    for (;;) {
      const { older, sessionId: now } = useChat.getState();
      if (now !== sessionId) return false;
      if (!older) return true;
      const p = await relay(apiBase).events(sessionId.slice(sessionId.lastIndexOf('|') + 1), older, 500);
      useChat.setState((s) => {
        if (s.sessionId !== sessionId) return s;
        const first = s.events[0]?.seq ?? Infinity;
        const add = p.events.filter((e) => e.seq < first);
        return { events: [...add, ...s.events], older: p.before, head: s.head + add.length };
      });
    }
  } catch { return false; } finally { loadingOlder = false; }
}

let nextPending = 1;
export const addPending = (text: string, images?: string[]) => {
  const id = nextPending++;
  useChat.setState((s) => ({ pending: [...s.pending, { id, text, images }] }));
  return () => useChat.setState((s) => ({ pending: s.pending.filter((p) => p.id !== id) }));
};

// Owner count: during a screen transition the exiting chat unmounts after the entering one mounted.
let owners = 0;
export function openSession(base: string, id: string) {
  owners++;
  const key = `${base}|${id}`;
  if (useChat.getState().sessionId === key) return connect();
  teardown();
  apiBase = base;
  const u = new URL(base || location.origin);
  wsUrl = `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}/ws/sessions/${id}`;
  useChat.setState({ sessionId: key, events: [], lastSeq: 0, streaming: [], output: {}, pending: [], caughtUp: false, older: 0, head: 0 });
  connect();
}

export function closeSession() {
  if (--owners <= 0) { owners = 0; teardown(); }
}

function teardown() {
  clearTimeout(retry);
  const s = ws; ws = null; s?.close();
  if (dropped) toast.dismiss('conn');
  dropped = false;
  useChat.setState({ sessionId: null, connected: false });
}

// Screen lock / app switch kills sockets on phones; reconnect the moment we're visible again.
document.addEventListener('visibilitychange', () => { if (!document.hidden) connect(); });
window.addEventListener('online', connect);
