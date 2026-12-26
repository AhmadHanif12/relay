import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { toast } from 'sonner';
import { relay, type Answer } from '@/api';
import { Markdown } from '@/components/markdown';
import { Button } from '@/components/ui/button';
import { cn, tilde } from '@/lib/utils';
import { buzz, soft, spring } from '@/motion';

export type Approval = {
  k: 'approval'; id: string; tool: string; input: any; toolUseId?: string; blockedPath?: string; reason?: string; canAlways: boolean;
  mcpServer?: { name: string; source?: string };
  result?: { decision: 'allow' | 'always' | 'deny' | 'cancelled' | 'elsewhere'; message?: string; answers?: Record<string, string> };
};

const TOOL_LABEL: Record<string, string> = {
  mcp__relay__start_session: 'Start sub-session', mcp__relay__message_session: 'Message session', mcp__relay__read_session: 'Read session',
  OpenLink: 'Open a link',
};
/** "mcp__github__create_issue" -> "github · create_issue"; friendly names for Relay's own tools. */
export const toolLabel = (name: string) => TOOL_LABEL[name] ?? name.match(/^mcp__(.+?)__(.+)$/)?.slice(1).join(' · ') ?? name;
// Input fields that say what a call is about, most telling first.
const KEYS = ['title', 'skill', 'summary', 'command', 'file_path', 'pattern', 'url', 'query', 'description', 'to', 'task_id', 'session_id', 'path', 'action', 'prompt', 'text'];
/** One line for a tool call: the question, the plan's heading, a telling field, else the first short string. Never the whole input. */
export const summary = (input: any, tool?: string): string => {
  // Bash: its description says what it's for, as the desktop app shows it; the command is in the card.
  const first = tool === 'Bash' ? input?.description : tool === 'AskUserQuestion' ? input?.questions?.[0]?.question : tool === 'ExitPlanMode' ? input?.plan?.replace(/^\s*#+/, '') : undefined;
  const v = [first, ...KEYS.map((k) => input?.[k]), ...Object.values(input ?? {}).filter((x) => typeof x === 'string' && x.length <= 200)]
    .find((x) => (typeof x === 'string' && x.trim()) || typeof x === 'number');
  return String(v ?? '').split('\n').find((l) => l.trim())?.trim().slice(0, 200) ?? '';
};

const pre = 'm-0 max-h-60 overflow-auto rounded-[10px] bg-paper px-3 py-2 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-body';

function Diff({ old: a = '', next: b = '' }: { old?: string; next?: string }) {
  const lines = (s: string) => (s ? s.split('\n') : []); // a new file has no old side
  return (
    <pre className={cn(pre, 'px-0')}>
      {lines(a).map((l, i) => <div key={`a${i}`} className="bg-bad-tint px-3 text-bad">- {l}</div>)}
      {lines(b).map((l, i) => <div key={`b${i}`} className="bg-ok-tint px-3 text-ok">+ {l}</div>)}
    </pre>
  );
}

/** A tool call's input as a person reads it: the command, the diff, the path; other tools field by field. */
export function ToolInput({ tool, input, home }: { tool: string; input: any; home?: string }) {
  const i = input ?? {};
  const path = (p?: string) => p && <div className="font-mono text-[12px] break-all text-ink">{tilde(p, home)}</div>;
  switch (tool) {
    case 'Bash': return <><pre className={pre}>{i.command}</pre>{i.description && <p className="text-[13px] text-body">{i.description}</p>}</>;
    case 'Edit': return <>{path(i.file_path)}<Diff old={i.old_string} next={i.new_string} /></>;
    // Codex: several files in one card, each edit naming its own.
    case 'MultiEdit': return <>{!i.edits?.[0]?.file_path && path(i.file_path)}{(i.edits ?? []).map((e: any, n: number) => <div key={n} className="flex flex-col gap-1">{path(e.file_path)}<Diff old={e.old_string} next={e.new_string} /></div>)}</>;
    case 'Write': return <>{path(i.file_path)}<pre className={pre}>{i.content}</pre></>;
    case 'Read': case 'Glob': case 'Grep':
      return <>{path(i.file_path ?? i.path)}{i.pattern && <pre className={pre}>{i.pattern}</pre>}</>;
    case 'WebFetch': case 'WebSearch': return <div className="font-mono text-[12px] break-all text-ink">{i.url ?? i.query}{i.prompt && <pre className={cn(pre, 'mt-2')}>{i.prompt}</pre>}</div>;
    // Each field on its own line, strings as written (real newlines), the rest as JSON.
    default: return <pre className={pre}>{Object.entries(i).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`).join('\n')}</pre>;
  }
}

/** One line once settled: "Allowed · Bash ls …", "Denied: reason", "Answered: Blue", "Plan approved". */
function settledLine(a: Approval): [string, 'ok' | 'bad' | 'muted'] {
  const r = a.result;
  const what = `${toolLabel(a.tool)} ${summary(a.input, a.tool)}`;
  if (!r) return [`Expired · ${what}`, 'muted'];
  if (r.decision === 'cancelled') return [`Cancelled · ${what}`, 'muted'];
  if (r.decision === 'elsewhere') return [`Answered on the computer · ${what}`, 'muted'];
  if (a.tool === 'AskUserQuestion')
    return r.decision === 'deny' ? ['Skipped question', 'muted'] : [`Answered: ${Object.values(r.answers ?? {}).filter(Boolean).join(', ') || '—'}`, 'ok'];
  if (a.tool === 'ExitPlanMode') return r.decision === 'deny' ? [`Kept planning${r.message ? `: ${r.message}` : ''}`, 'muted'] : ['Plan approved', 'ok'];
  if (r.decision === 'deny') return [`Denied${r.message ? `: ${r.message}` : ` · ${what}`}`, 'bad'];
  return [`${r.decision === 'always' ? 'Always allowed' : 'Allowed'} · ${what}`, 'ok'];
}

export function ApprovalCard({ a, pending, base, sid, home, who }: { a: Approval; pending: boolean; base: string; sid: string; home?: string; who: string }) {
  const live = !a.result && pending;
  return (
    <motion.div layout transition={spring} className={cn('overflow-hidden border', live ? 'rounded-[16px] border-amber-line bg-amber-wash' : 'rounded-[12px] border-line bg-surface')}>
      <AnimatePresence mode="popLayout" initial={false}>
        {live
          ? <motion.div key="live" exit={{ opacity: 0, scale: 0.98 }}><LiveBody a={a} base={base} sid={sid} home={home} who={who} /></motion.div>
          : <motion.div key="done" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={soft}><Settled a={a} /></motion.div>}
      </AnimatePresence>
    </motion.div>
  );
}

function Settled({ a }: { a: Approval }) {
  const [text, tone] = settledLine(a);
  return (
    <div className="flex min-h-10 items-center gap-2 px-3 py-2 text-[13px]">
      <span className={cn('flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold',
        tone === 'ok' ? 'bg-ok-tint text-ok' : tone === 'bad' ? 'bg-bad-tint text-bad' : 'bg-paper text-muted')}>
        {tone === 'ok' ? '✓' : tone === 'bad' ? '✕' : '–'}
      </span>
      <span className={cn('min-w-0 flex-1 truncate', tone === 'bad' ? 'text-bad' : tone === 'ok' ? 'text-ink' : 'text-muted')}>{text}</span>
    </div>
  );
}

function LiveBody({ a, base, sid, home, who }: { a: Approval; base: string; sid: string; home?: string; who: string }) {
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null); // non-null: the deny/feedback field is open
  // Phones hide scrollbars: say so when part of it is out of sight.
  const body = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useLayoutEffect(() => { const el = body.current; setMore(!!el && [el, ...el.querySelectorAll('pre')].some((x) => x.scrollHeight > x.clientHeight + 4)); }, [a.input]);
  const send = async (b: Answer) => {
    buzz(12); setBusy(true);
    try { await relay(base).approve(sid, a.id, b); }
    catch (e) { setBusy(false); toast.error((e as { status?: number }).status === 410 ? 'This request expired' : `Couldn't answer: ${(e as Error).message}`); }
  };
  const deny = (message?: string) => send({ decision: 'deny', ...(message?.trim() && { message: message.trim() }) });
  const plan = a.tool === 'ExitPlanMode', asks = a.tool === 'AskUserQuestion' || a.tool === 'OpenLink';
  const server = asks && a.input?.server; // an MCP server asks, not the agent: its name, and its own words first

  const reasonField = why !== null && (
    <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} transition={soft} className="flex flex-col gap-2 overflow-hidden">
      <textarea autoFocus rows={2} value={why} onChange={(e) => setWhy(e.target.value)} aria-label={plan ? 'Feedback on the plan' : 'Reason for denying'}
        placeholder={plan ? 'What should change?' : `Tell ${who} why (optional)`}
        className="w-full resize-none rounded-xl border border-field bg-surface px-3 py-2 text-[14px] outline-none focus:shadow-[0_0_0_2px_var(--color-clay)]" />
      <div className="flex gap-2">
        <Button variant="outline" className="flex-1" disabled={busy} onClick={() => setWhy(null)}>Back</Button>
        <Button variant="dark" className="flex-1" disabled={busy} onClick={() => deny(why)}>{plan ? 'Keep planning' : 'Deny'}</Button>
      </div>
    </motion.div>
  );

  return (
    <div className="flex flex-col gap-2.5 p-3.5">
      <div className="flex items-center gap-2">
        <motion.span className="size-2 rounded-full bg-amber-dot" animate={{ opacity: [1, 0.35, 1] }} transition={{ repeat: Infinity, duration: 1.4 }} />
        <span className="text-[11.5px] font-semibold tracking-wide text-amber uppercase">
          {asks ? `${server || who} asks` : plan ? 'Plan ready' : 'Allow?'}
        </span>
        {!plan && !asks && <span className="min-w-0 truncate text-[13.5px] font-semibold text-ink">{toolLabel(a.tool)}</span>}
      </div>

      {server && a.reason && <p className="max-h-40 overflow-y-auto text-[14px] break-words whitespace-pre-wrap text-body">{a.reason}</p>}
      {a.tool === 'AskUserQuestion' ? <Questions a={a} busy={busy} send={send} />
        : a.tool === 'OpenLink' ? <OpenLink a={a} busy={busy} send={send} />
        : plan ? <div className="no-scrollbar max-h-[50dvh] overflow-y-auto rounded-[12px] bg-surface px-3.5 py-3"><Markdown text={a.input?.plan ?? ''} /></div>
          // Many edits scroll in here, so the buttons stay a short way down.
          : <div ref={body} className="flex max-h-[50dvh] flex-col gap-2.5 overflow-y-auto [&>*]:shrink-0"><ToolInput tool={a.tool} input={a.input} home={home} /></div>}
      {more && <p className="-mt-1 text-[12.5px] font-medium text-amber">There's more: scroll to see all of it</p>}

      {!server && a.reason && <p className="text-[12.5px] break-words text-muted">{a.reason}</p>}
      {a.blockedPath && <p className="text-[12.5px] break-all text-muted">Outside the project folder: {tilde(a.blockedPath, home)}</p>}

      {asks ? null : why !== null ? reasonField : plan ? (
        <div className="flex flex-col gap-2">
          <Button disabled={busy} onClick={() => send({ decision: 'allow', mode: 'acceptEdits' })}>Approve, auto-accept edits</Button>
          <Button variant="outline" disabled={busy} onClick={() => send({ decision: 'allow', mode: 'default' })}>Approve, ask for each edit</Button>
          <Button variant="ghost" disabled={busy} onClick={() => setWhy('')}>Keep planning…</Button>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" disabled={busy} onClick={() => deny()}>Deny</Button>
            {a.canAlways && <Button variant="outline" className="flex-1" disabled={busy} onClick={() => send({ decision: 'allow', always: true })}>Always allow</Button>}
            <Button className="flex-1" disabled={busy} onClick={() => send({ decision: 'allow' })}>Allow</Button>
          </div>
          <button disabled={busy} onClick={() => setWhy('')} className="self-start py-1 text-[12.5px] font-medium text-rust-ink">Deny with reason…</button>
        </div>
      )}
    </div>
  );
}

/** A page an MCP server wants opened (a sign-in). The address is a stranger's: its host in full, and it opens on a tap only.
 *  Done is a tap of its own, once signed in: Claude Code tries the call again right after it. */
function OpenLink({ a, busy, send }: { a: Approval; busy: boolean; send: (b: Answer) => void }) {
  const [opened, setOpened] = useState(false);
  const url = /^https?:\/\//.test(a.input?.url) ? String(a.input.url) : undefined;
  return (
    <div className="flex flex-col gap-2.5">
      <div className="rounded-[10px] bg-paper px-3 py-2">
        <p className="text-[14.5px] font-semibold break-all text-ink">{a.input?.host}</p>
        <p className="mt-0.5 max-h-24 overflow-y-auto font-mono text-[11.5px] break-all text-muted">{a.input?.url}</p>
      </div>
      <div className="flex gap-2">
        <Button variant="outline" className="flex-1" disabled={busy} onClick={() => send({ decision: 'deny' })}>Decline</Button>
        <Button variant={opened ? 'outline' : 'default'} className="flex-1" disabled={busy || !url} onClick={() => { window.open(url, '_blank', 'noopener,noreferrer'); setOpened(true); }}>{opened ? 'Open again' : 'Open link'}</Button>
        {opened && <Button className="flex-1" disabled={busy} onClick={() => send({ decision: 'allow' })}>Done</Button>}
      </div>
    </div>
  );
}

// typed, hint, optional: a field of an MCP server's form (server/src/elicit.ts).
type Q = { question: string; header?: string; options: { label: string; description?: string; preview?: string }[]; multiSelect?: boolean; typed?: boolean; hint?: string; optional?: boolean };

function Questions({ a, busy, send }: { a: Approval; busy: boolean; send: (b: Answer) => void }) {
  const qs: Q[] = a.input?.questions ?? [];
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string | undefined>>({}); // undefined: "Other" closed
  const answer = (q: Q) => [...(picked[q.question] ?? []), ...(other[q.question]?.trim() ? [other[q.question]!.trim()] : [])];
  const done = qs.every((q) => q.optional || answer(q).length > 0);
  const toggle = (q: Q, label: string) => {
    buzz(8);
    setPicked((p) => {
      const cur = p[q.question] ?? [];
      return { ...p, [q.question]: q.multiSelect ? (cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label]) : cur[0] === label ? [] : [label] };
    });
    if (!q.multiSelect) setOther((o) => ({ ...o, [q.question]: undefined }));
  };
  const chip = (on: boolean) => cn('min-h-10 rounded-[20px] border px-3.5 py-1.5 text-left text-[13.5px] font-medium transition-colors',
    on ? 'border-rust bg-rust-tint text-rust-ink' : 'border-line bg-surface text-body');

  return (
    <div className="flex flex-col gap-3.5">
      {qs.map((q) => (
        <div key={q.question} className="flex flex-col gap-2">
          <p className="text-[14.5px] font-semibold text-ink">{q.question}{q.multiSelect && <span className="font-normal text-muted"> · pick any</span>}</p>
          {q.hint && <p className="-mt-1 text-[12.5px] break-words text-muted">{q.hint}</p>}
          <div className="flex flex-wrap gap-2">
            {q.options.map((o) => (<Fragment key={o.label}>
              <motion.button whileTap={{ scale: 0.95 }} aria-pressed={picked[q.question]?.includes(o.label) ?? false}
                onClick={() => toggle(q, o.label)} className={chip(picked[q.question]?.includes(o.label) ?? false)}>
                {o.label}
                {o.description && <span className="block text-[12.5px] font-normal text-muted">{o.description}</span>}
              </motion.button>
              {o.preview && <pre className="m-0 max-h-60 w-full overflow-auto rounded-[10px] bg-paper px-3 py-2 font-mono text-[11.5px] leading-normal whitespace-pre text-body">{o.preview}</pre>}
            </Fragment>))}
            {q.typed === undefined && <motion.button whileTap={{ scale: 0.95 }} aria-pressed={other[q.question] !== undefined} className={chip(other[q.question] !== undefined)}
              onClick={() => {
                const open = other[q.question] === undefined;
                setOther((o) => ({ ...o, [q.question]: open ? '' : undefined }));
                if (open && !q.multiSelect) setPicked((p) => ({ ...p, [q.question]: [] }));
              }}>Other…</motion.button>}
          </div>
          {(q.typed || other[q.question] !== undefined) && (
            <input autoFocus={!q.typed} value={other[q.question] ?? ''} onChange={(e) => setOther((o) => ({ ...o, [q.question]: e.target.value }))} aria-label={`Other answer to ${q.question}`}
              placeholder="Your answer" className="h-11 rounded-xl border border-field bg-surface px-3 text-[14px] outline-none focus:shadow-[0_0_0_2px_var(--color-clay)]" />
          )}
        </div>
      ))}
      <div className="flex gap-2">
        <Button variant="outline" className="flex-1" disabled={busy} onClick={() => send({ decision: 'deny', message: 'User skipped the question' })}>Skip</Button>
        <Button className="flex-[2]" disabled={busy || !done}
          onClick={() => send({ decision: 'allow', answers: Object.fromEntries(qs.map((q) => [q.question, answer(q).join(', ')])) })}>Submit</Button>
      </div>
    </div>
  );
}

