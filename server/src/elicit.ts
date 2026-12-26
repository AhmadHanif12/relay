import type { Answer } from './runner.js';

// An MCP server asking for input in the middle of a call (an elicitation; Claude Code and Codex hand it over in the same
// words): a short form becomes a question card, a page to open (a sign-in) a link card, a plain "go ahead?" an approval.
// The server is a third party: what it says is shown as its words, and nothing opens or is sent without a tap.
export type Elicit = { serverName?: string; message?: string; mode?: string; url?: string; requestedSchema?: any };
export type Reply = { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, string | number | boolean> };
/** read: the phone's answer as the server's, or why it won't do (the card is asked again, saying so). */
export type Card = { tool: string; input: Record<string, unknown>; reason?: string; read: (a: Answer) => Reply | { wrong: string } };

const FORMATS: Record<string, [RegExp, string]> = {
  email: [/^\S+@\S+$/, 'an email address'], uri: [/^[a-z][a-z\d+.-]*:\S+$/i, 'a link'],
  date: [/^\d{4}-\d\d-\d\d$/, 'a date like 2026-01-31'], 'date-time': [/^\d{4}-\d\d-\d\dT\d\d:\d\d\S*$/i, 'a time like 2026-01-31T09:00:00Z'],
};
/** One field: its choices, or what a typed answer must be. undefined from `read` = not that. Null = no way to ask for it here. */
function field(s: any): { labels: string[]; must: string; read: (t: string) => string | number | boolean | undefined } | null {
  const pick = (l: { value: string | boolean; label: string }[]) =>
    ({ labels: l.map((x) => x.label), must: 'one of the choices', read: (t: string) => l.find((x) => x.label === t)?.value });
  if (s?.type === 'boolean') return pick([{ value: true, label: 'Yes' }, { value: false, label: 'No' }]);
  if (s?.type === 'string' && (s.enum || s.oneOf)) {
    const l = Array.isArray(s.oneOf) ? s.oneOf.map((o: any) => ({ value: o?.const, label: o?.title ?? o?.const })) : [s.enum].flat().map((v: any, i: number) => ({ value: v, label: s.enumNames?.[i] ?? v }));
    if (!l.length || l.some((x: any) => typeof x.value !== 'string' || typeof x.label !== 'string')) return null;
    return pick(new Set(l.map((x: any) => x.label)).size === l.length ? l : l.map((x: any) => ({ ...x, label: x.value })));
  }
  if (s?.type === 'number' || s?.type === 'integer') {
    const lo = s.minimum ?? -Infinity, hi = s.maximum ?? Infinity, whole = s.type === 'integer';
    const range = s.minimum != null && s.maximum != null ? ` from ${lo} to ${hi}` : s.minimum != null ? `, ${lo} or more` : s.maximum != null ? `, ${hi} or less` : '';
    return { labels: [], must: `a ${whole ? 'whole ' : ''}number${range}`, read: (t) => { const n = Number(t); return Number.isFinite(n) && n >= lo && n <= hi && (!whole || Number.isInteger(n)) ? n : undefined; } };
  }
  if (s?.type !== 'string') return null;
  // ponytail: a `pattern` isn't checked (a stranger's regex could hang Relay); the server says so itself.
  const f = FORMATS[s.format], min = s.minLength ?? 0, max = s.maxLength ?? Infinity;
  const size = [min > 1 && `at least ${min}`, max < Infinity && `at most ${max}`].filter(Boolean).join(' and ');
  return { labels: [], must: [f?.[1] ?? (size ? 'text' : ''), size && `${size} characters`].filter(Boolean).join(', '),
    read: (t) => (t.length >= min && t.length <= max && (!f || f[0].test(t)) ? t : undefined) };
}

/** The card for it, or null: something the phone can't answer (a list, a nested form, a link that isn't a web page). */
export function elicitCard(p: Elicit): Card | null {
  const server = p.serverName || 'MCP', reason = String(p.message ?? '').trim() || undefined;
  if (p.mode === 'url') {
    let u: URL;
    try { u = new URL(String(p.url)); } catch { return null; }
    // A name before the host ("https://accounts.google.com@evil.example") is only ever there to mislead.
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
    return { tool: 'OpenLink', input: { server, host: u.host, url: u.href }, reason, read: (a) => ({ action: a.decision === 'deny' ? 'decline' : 'accept' }) };
  }
  const s = p.requestedSchema;
  if ((p.mode ?? 'form') !== 'form' || s?.type !== 'object' || !s.properties || typeof s.properties !== 'object') return null;
  const need = new Set<string>(Array.isArray(s.required) ? s.required : []), asked = new Set<string>();
  const fields: (NonNullable<ReturnType<typeof field>> & { key: string; question: string; optional: boolean; dflt: any; hint: string })[] = [];
  for (const [key, x] of Object.entries<any>(s.properties)) {
    const f = field(x);
    if (!f) return null;
    let question = String(x.title || key);
    if (asked.has(question)) question += ` (${key})`; // answers come back by question
    asked.add(question);
    const dflt = x.default == null ? '' : `Left empty: ${f.labels.find((l) => f.read(l) === x.default) ?? x.default}`;
    const hint = [x.description, !f.labels.length && f.must && `Needs ${f.must}`, dflt || (!need.has(key) && 'Optional')].filter(Boolean).join(' · ');
    fields.push({ ...f, key, question, optional: !need.has(key) || x.default != null, dflt: x.default, hint });
  }
  if (!fields.length) return { tool: `mcp__${server}__confirm`, input: { message: reason ?? 'Go ahead?' }, read: (a) => (a.decision === 'deny' ? { action: 'decline' } : { action: 'accept', content: {} }) };
  return {
    tool: 'AskUserQuestion', reason,
    input: { server, questions: fields.map((f) => ({ question: f.question, header: '', multiSelect: false, options: f.labels.map((label) => ({ label })), typed: !f.labels.length, ...(f.hint && { hint: f.hint }), ...(f.optional && { optional: true }) })) },
    read: (a) => {
      if (a.decision === 'deny') return { action: 'decline' };
      const content: NonNullable<Reply['content']> = {};
      for (const f of fields) {
        const t = String(a.answers?.[f.question] ?? '').trim();
        const v = t ? f.read(t) : f.dflt;
        if (v != null) content[f.key] = v;
        else if (t || !f.optional) return { wrong: t ? `"${t.slice(0, 80)}" won't do for ${f.question}: it needs ${f.must}.` : `${f.question} needs an answer.` };
      }
      return { action: 'accept', content };
    },
  };
}
