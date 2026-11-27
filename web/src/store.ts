import { create } from 'zustand';

export type RelayEvent = { seq: number; type: string; data: any };

type ChatState = {
  sessionId: string | null;
  events: RelayEvent[];
  lastSeq: number;
  streaming: string; // live text deltas of the assistant message in flight (not persisted)
  connected: boolean;
  caughtUp: boolean;
};

export const useChat = create<ChatState>(() => ({
  sessionId: null, events: [], lastSeq: 0, streaming: '', connected: false, caughtUp: false,
}));

let ws: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;

function connect() {
  const { sessionId, lastSeq } = useChat.getState();
  if (!sessionId || (ws && ws.readyState <= WebSocket.OPEN)) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const sock = new WebSocket(`${proto}://${location.host}/ws/sessions/${sessionId}?after=${lastSeq}`);
  ws = sock;
  sock.onopen = () => useChat.setState({ connected: true });
  sock.onmessage = (m) => {
    if (ws !== sock) return;
    const e = JSON.parse(m.data);
    if (e.type === 'relay_caught_up') return useChat.setState({ caughtUp: true });
    if (e.type === 'partial') {
      const ev = e.data;
      if (ev.type === 'message_start') useChat.setState({ streaming: '' });
      else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta')
        useChat.setState((s) => ({ streaming: s.streaming + ev.delta.text }));
      return;
    }
    useChat.setState((s) => (e.seq <= s.lastSeq ? s : {
      events: [...s.events, e], lastSeq: e.seq,
      streaming: e.type === 'assistant' || e.type === 'result' ? '' : s.streaming,
    }));
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    useChat.setState({ connected: false, streaming: '' });
    clearTimeout(retry);
    retry = setTimeout(connect, 1500);
  };
}

export function openSession(id: string) {
  if (useChat.getState().sessionId === id) return connect();
  closeSession();
  useChat.setState({ sessionId: id, events: [], lastSeq: 0, streaming: '', caughtUp: false });
  connect();
}

export function closeSession() {
  clearTimeout(retry);
  const s = ws; ws = null; s?.close();
  useChat.setState({ sessionId: null, connected: false });
}

// Screen lock / app switch kills sockets on phones; reconnect the moment we're visible again.
document.addEventListener('visibilitychange', () => { if (!document.hidden) connect(); });
window.addEventListener('online', connect);
