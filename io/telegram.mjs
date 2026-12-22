// The phone: a Telegram bot that is the owner's pocket office. Type a job and it becomes a ticket;
// results come back with any pictures or videos the desk made; drafts that need the OK arrive with
// APPROVE and REJECT; /waiting, /tasks, /pause, /resume, /help. Only the configured chat is obeyed.
// The token is read through secrets and never logged.
import fs from 'node:fs';
import path from 'node:path';
import { secret, redact } from '../core/secrets.mjs';
import { jsonFile } from '../core/store.mjs';
import { emit, log } from '../core/events.mjs';
import { transcribeLocal, available as voiceAvailable } from './transcribe.mjs';
import { parseAt, fmtAt } from '../core/when.mjs';
import { evalLine, afterOkAt, EVALS_ID } from '../company/evals.mjs';
import { draftHash } from '../company/tickets.mjs';
import { mediaFile } from '../core/media.mjs';
import { post, reason } from './post.mjs';

const API = 'https://api.telegram.org';
const MAX = 3500;
const RETRY_WAITS = [1000, 3000, 6000]; // between tries of one send, and so how many more tries it gets
const LATER_MS = 60000; // a WAITING message that did not go: tried again after this, then twice as long, up to...
const LATER_MAX_MS = 15 * 60000;
export const esc = s =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
export { mediaFile };
/** A message written for the phone (HTML) as plain text: the same words, no tags. */
const plainText = html =>
  String(html || '')
    .replace(/<\/?(?:b|i|pre)>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
const clip = (s, n = MAX) => {
  s = String(s || '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

// A message is clipped by send() at LIMIT characters of the HTML as sent, so the room for a draft is counted escaped.
const LIMIT = 4000;
const PRE = '<pre></pre>'.length;
const MAX_STEP_MESSAGES = 6; // longer than this and the steps are for the page, not the phone
const escLen = s => esc(s).length;
/** `text` with the middle cut out, so that it is at most `room` characters once escaped. A marker says how much went. */
export function cutMiddle(text, room) {
  text = String(text || '');
  if (escLen(text) <= room) return text;
  const build = k => {
    const a = Math.ceil(k / 2),
      b = Math.floor(k / 2);
    return `${text.slice(0, a).trimEnd()}\n… (${text.length - a - b} characters cut; the full draft is on the page)\n${b ? text.slice(text.length - b).trimStart() : ''}`.trimEnd();
  };
  let lo = 0,
    hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (escLen(build(mid)) <= room) lo = mid;
    else hi = mid - 1;
  }
  return build(lo);
}
/** Cut a long text on its line ends into pieces of at most `room` characters once escaped (a line too long for one piece is split). */
export function pieces(text, room) {
  const out = [];
  let cur = '';
  const put = line => {
    const next = cur ? `${cur}\n${line}` : line;
    if (escLen(next) <= room) {
      cur = next;
      return;
    }
    if (cur) out.push(cur);
    cur = line;
  };
  for (let line of String(text || '').split('\n')) {
    while (escLen(line) > room) {
      let n = Math.min(line.length, room);
      while (escLen(line.slice(0, n)) > room) n--;
      put(line.slice(0, n));
      line = line.slice(n);
    }
    put(line);
  }
  if (cur) out.push(cur);
  return out;
}

export class Phone {
  constructor(office) {
    this.office = office;
    const t = office.cfg.telegram || {};
    this.token = secret('OFFICE_TELEGRAM_TOKEN');
    this.chat = String(secret('OFFICE_TELEGRAM_CHAT') || t.chatId || secret('TELEGRAM_CHAT_ID') || '');
    this.on = !!(this.token && this.chat) && t.enabled !== false;
    this.reason = !this.token
      ? 'OFFICE_TELEGRAM_TOKEN not set'
      : !this.chat
        ? 'OFFICE_TELEGRAM_CHAT not set'
        : t.enabled === false
          ? 'telegram.enabled is false'
          : 'on';
    this.state_ = jsonFile(path.join(office.cfg.data, 'phone.json'), {});
    this.pending = new Map();
    this.sent = new Map();
    this.offset = 0;
    this.stopped = false;
    this.me = '';
    this.post = post;
    this.wait = ms => new Promise(r => setTimeout(r, ms));
    this.quietUntil = 0; // Telegram asked for no messages before this (429)
    this.slowMs = 60000; // a message from the owner that takes longer to handle no longer holds up the next one
    // WAITING messages that are not known to have arrived, by ticket: { hash, status, since, tries, next, why, parts, lost }.
    // status: 'trying' (at work on it, nothing has left), 'sending' (the connection is up), 'unsent' (certainly not there:
    // tried again later) or 'unclear' (may be there: never sent again on its own). `parts` step messages are there;
    // `lost`: the one after them may be. The text is not kept: a later try is written from the draft waiting by then.
    this.unsent = new Map(Object.entries(this.state_.read().unsent || {}));
    this.sending = new Map(); // by ticket, the WAITING send at work now: { hash, done }
    for (const e of this.unsent.values()) {
      if (e.status === 'sending')
        Object.assign(e, { status: 'unclear', why: 'the office stopped while it was being sent' });
      if (e.status === 'trying')
        Object.assign(e, { status: 'unsent', why: e.why || 'the office stopped before it was sent' });
    }
  }
  state() {
    // a phone the owner switched off is not missing anything; one that is off because its token was refused is
    const wanted = this.on || this.reason === 'token rejected';
    return {
      on: this.on,
      reason: this.reason,
      chat: this.chat ? this.chat.slice(0, 3) + '…' : '',
      bot: this.me,
      unreached: [...this.unsent]
        .filter(([id, e]) => wanted && e.why && this.office.tickets.get(id)?.state === 'waiting')
        .map(([id, e]) => ({ ticket: id, maybe: e.status === 'unclear', since: e.since, why: e.why })),
    };
  }
  /** Write to phone.json without losing what else is in it. A disk that refuses must not stop a message. */
  save(patch = {}) {
    try {
      this.state_.write({ ...this.state_.read(), ...patch, unsent: Object.fromEntries(this.unsent) });
    } catch (e) {
      log.warn('phone state:', e.message);
    }
  }
  /** Text about a failure, fit for the log and the page: the token is in every address the phone calls. */
  clean(s) {
    let out = redact(s);
    if (this.token) for (const t of [this.token, encodeURIComponent(this.token)]) out = out.split(t).join('***');
    return out;
  }
  /**
   * One call to Telegram. An error says what may be done about it: `maybe` (the message may have gone all the same),
   * `again` (it certainly did not, and another try may work), `code`, `retryAfter` (seconds, with a 429).
   */
  async call(method, body, { form = null, answerMs = 60000, onUp } = {}) {
    const fail = (why, about) => Object.assign(new Error(`telegram ${method}: ${this.clean(why)}`), about);
    let res;
    try {
      const raw = form && new Response(form);
      res = await this.post(`${API}/bot${this.token}/${method}`, {
        headers: { 'content-type': raw ? raw.headers.get('content-type') : 'application/json' },
        body: raw ? Buffer.from(await raw.arrayBuffer()) : JSON.stringify(body || {}),
        answerMs,
        onUp,
      });
    } catch (e) {
      const unsent = e.sent === false;
      throw fail(`${reason(e)} (${unsent ? 'nothing was sent' : 'it may have been sent'})`, {
        maybe: !unsent,
        again: unsent,
      });
    }
    let j = null;
    try {
      j = JSON.parse(res.text);
    } catch {
      // a gateway's own page, or half an answer: what became of the call is not known
    }
    if (j?.ok) return j.result;
    // Telegram's own refusal (4xx) means it did nothing. A 5xx says only that something broke on the way.
    const refused = j?.ok === false && res.status >= 400 && res.status < 500;
    throw fail(String(j?.description || `HTTP ${res.status}`), {
      maybe: !refused,
      again: refused && res.status === 429,
      code: refused ? res.status : 0,
      retryAfter: refused ? +j.parameters?.retry_after || 0 : 0,
    });
  }
  /** call(), tried again while that cannot make a message arrive twice. `still()` false: no longer wanted, so given up.
   *  `longest` (ms): a caller that can come back later does not sit out a longer wait than this. `mark` hears true
   *  when a try may be on its way from then on, false when it turns out that it certainly did not go. */
  async patiently(method, body, { still = () => true, longest = Infinity, mark = () => {}, ...opts } = {}) {
    for (let i = 0; ; i++) {
      const hold = this.quietUntil - Date.now();
      if (hold > longest)
        throw new Error(`telegram ${method}: Telegram asked for no messages for ${Math.ceil(hold / 1000)} s`);
      if (hold > 0) await this.wait(hold);
      if (!still()) throw Object.assign(new Error(`telegram ${method}: no longer wanted`), { stale: true });
      try {
        return await this.call(method, body, { ...opts, onUp: () => mark(true) });
      } catch (e) {
        if (!e.maybe) mark(false);
        if (e.retryAfter) this.quietUntil = Math.max(this.quietUntil, Date.now() + e.retryAfter * 1000);
        if (!e.again || i >= RETRY_WAITS.length) throw e;
        if (!e.retryAfter) await this.wait(RETRY_WAITS[i]);
      }
    }
  }
  /** Send a message: the message as Telegram has it, or null. `out`, if given, is told why not: { why, maybe, stale }. */
  async send(text, extra = {}, out = {}) {
    if (!this.on) return null;
    const about = { chat_id: this.chat, disable_web_page_preview: true, ...extra };
    const { still, longest, mark } = out;
    const opts = { still, longest, mark };
    try {
      try {
        return await this.patiently('sendMessage', { ...about, text: clip(text, 4000), parse_mode: 'HTML' }, opts);
      } catch (e) {
        if (e.code !== 400 || !/parse entities/i.test(e.message)) throw e;
        log.warn('phone: formatting refused, so it goes as plain text:', e.message);
        return await this.patiently('sendMessage', { ...about, text: clip(plainText(text), 4000) }, opts);
      }
    } catch (e) {
      Object.assign(out, { why: e.message, maybe: !!e.maybe, stale: !!e.stale });
      if (!e.stale) log.warn('phone:', e.message);
      return null;
    }
  }

  /* ---------- outbound ---------- */
  /**
   * A draft that needs the OK. APPROVE covers the whole draft, so the owner must be shown the whole of what goes
   * out: the AFTER YOUR OK steps are always in full, and it is the prose above them that is cut (from its middle,
   * with a marker). Steps too long for one message go first in messages of their own; if they cannot be sent that
   * way either, the message carries no APPROVE button and points to the page. So does a cut draft in which no
   * AFTER YOUR OK heading is found (afterOkAt, the rule the rest of the office uses).
   * A message that certainly did not go is kept and tried again later (retryWaiting). One that may have gone is not
   * sent again: the page says so instead. While a draft is being sent, another call for the same one (a tap on an
   * older message, say) waits for that send and starts none of its own.
   */
  async notifyWaiting(t, agentName) {
    if (!this.on || !t) return;
    const hash = draftHash(t.draft);
    const now = this.sending.get(t.id);
    if (now?.hash === hash) return now.done;
    const job = { hash, done: null };
    this.sending.set(t.id, job);
    job.done = this.sendWaiting(t, agentName, hash).finally(() => {
      if (this.sending.get(t.id) === job) this.sending.delete(t.id);
    });
    return job.done;
  }
  async sendWaiting(t, agentName, hash) {
    const old = this.unsent.get(t.id);
    const e = { hash, status: 'trying', since: Date.now(), tries: 0, next: 0, why: '', parts: 0, lost: false };
    if (old?.hash === hash) Object.assign(e, { ...old, status: 'trying' });
    this.unsent.set(t.id, e);
    this.save();
    // a send that waits for its next try is given up once this draft is not the one waiting any more
    const still = () => {
      const now = this.office.tickets.get(t.id);
      return this.unsent.get(t.id) === e && now?.state === 'waiting' && draftHash(now.draft) === hash;
    };
    const checked = evalLine(t.eval, this.office.company.agent(EVALS_ID)?.name || 'EVALUATIONS'); // one line: checked, problems left, or not checked
    // when the steps would run once approved, so the owner sees it before he taps (a time it cannot read: no APPROVE)
    const runs = t.runs && t.runs.hash === draftHash(t.draft) ? t.runs : null;
    const when = runs?.error
      ? `⚠ APPROVE is refused: ${runs.error}. Send it back.\n`
      : runs?.at
        ? `⏱ Runs ${runs.when}, after your OK.\n`
        : runs?.posts
          ? `⏱ Runs on your OK; Facebook publishes the post ${runs.postsWhen}.\n`
          : runs?.held
            ? 'Goes out as soon as you approve.\n'
            : '';
    const head = `<b>⏸ WAITING FOR YOUR OK</b>\n<b>${esc(t.title)}</b> · ${esc(agentName || t.agent)}${t.routine ? ' · routine' : ''}\n${checked ? `<i>${esc(checked)}</i>\n` : ''}${esc(when)}\n`;
    const draft = String(t.draft || '');
    const at = afterOkAt(draft);
    const prose = at >= 0 ? draft.slice(0, at).trimEnd() : draft;
    const steps = at >= 0 ? draft.slice(at) : '';
    const room = LIMIT - head.length - PRE;
    let body;
    let approvable = !runs?.error;
    // written down as it happens, so that an office that stops mid-send knows afterwards what can have left
    const jot = patch => {
      Object.assign(e, patch);
      this.save();
    };
    let held = null; // a step message that certainly did not go holds this one back: both go on the later try
    if (escLen(draft) <= room) body = draft;
    else if (!steps) {
      // cut, and no steps heading found: there may be steps in what is cut, so the owner is not offered an OK he cannot see the whole of
      approvable = false;
      const note = `This draft is ${draft.length} characters and has no AFTER YOUR OK heading the phone can find, so what is cut may hold steps. Read it on the page and approve there.`;
      body = `${cutMiddle(draft, room - escLen(note) - 2)}\n\n${note}`;
    } else if (escLen(steps) + 90 <= room) body = `${cutMiddle(prose, room - escLen(steps) - 2)}\n\n${steps}`;
    else {
      // the steps alone are more than a message holds: they go first, in messages of their own
      const label = (i, n) => `<b>AFTER YOUR OK (part ${i} of ${n})</b>\n`;
      const parts = pieces(steps, LIMIT - label(99, 99).length - PRE);
      // a part that may or may not have arrived (lost) is not sent again, and the owner is not offered an OK on it
      let said = parts.length <= MAX_STEP_MESSAGES && !e.lost;
      for (let i = e.parts; said && i < parts.length; i++) {
        const out = { still, longest: LATER_MS, mark: up => jot({ lost: up }) };
        said = !!(await this.send(`${label(i + 1, parts.length)}<pre>${esc(parts[i])}</pre>`, undefined, out));
        if (said) jot({ parts: i + 1, lost: false });
        else if (out.maybe === false) held = out;
        else jot({ lost: true });
      }
      approvable = said;
      const where = said
        ? `The outbound steps (${steps.length} characters) are in the ${parts.length} messages above. APPROVE covers them.`
        : `The outbound steps (${steps.length} characters) are too long for the phone. Read them on the page and approve there.`;
      body = `${cutMiddle(prose, room - escLen(where) - 2)}\n\n${where}`;
    }
    const row = [
      ...(approvable ? [{ text: '✅ APPROVE', callback_data: `ok:${t.id}:${draftHash(t.draft)}` }] : []),
      { text: '↩ REJECT', callback_data: `no:${t.id}` },
    ];
    const out = held || { still, longest: LATER_MS, mark: up => jot({ status: up ? 'sending' : 'trying' }) };
    const sent =
      !held && (await this.send(`${head}<pre>${esc(body)}</pre>`, { reply_markup: { inline_keyboard: [row] } }, out));
    if (this.unsent.get(t.id) !== e) return; // a newer draft has taken its place
    const missed = !!e.why;
    if (sent || out.stale) this.unsent.delete(t.id);
    else {
      e.status = out.maybe ? 'unclear' : 'unsent';
      e.why = out.why || 'not sent';
      e.next = Math.max(Date.now() + Math.min(LATER_MS * 2 ** e.tries++, LATER_MAX_MS), this.quietUntil);
    }
    this.save();
    if (sent && missed) emit('phone', { state: 'reached', ticket: t.id });
    if (!sent && !out.stale && !missed) emit('phone', { state: 'not reached', ticket: t.id, maybe: !!out.maybe });
  }
  /** Try the kept WAITING messages whose time has come, each from its ticket as it is now; forget those not waiting. */
  async retryWaiting(now = Date.now()) {
    if (this.retrying) return;
    this.retrying = true;
    try {
      for (const [id, e] of [...this.unsent]) {
        if (this.unsent.get(id) !== e) continue; // sent, or taken over by a newer draft, while another was being tried
        if (this.sending.has(id)) continue; // at work now: that send needs its entry, and clears it itself
        const t = this.office.tickets.get(id);
        if (t?.state !== 'waiting') {
          this.unsent.delete(id);
          this.save();
        } else if (e.status === 'unsent' && e.next <= now)
          await this.notifyWaiting(t, this.office.company.agent(t.agent)?.name);
      }
    } finally {
      this.retrying = false;
    }
  }
  async notifyDone(t, agentName) {
    if (!this.on || !t) return;
    const tail = String(t.result || '')
      .split('AFTER YOUR OK')
      .pop()
      .trim();
    const m = await this.send(
      `<b>${t.error ? '✗' : '✓'} ${esc(t.title)}</b> · ${esc(agentName || t.agent)}\n<pre>${esc(clip(tail, 1500))}</pre>`,
    );
    if (m) this.remember(m.message_id, t.id);
  }
  remember(messageId, ticketId) {
    this.sent.set(messageId, ticketId);
    if (this.sent.size > 500) this.sent.delete(this.sent.keys().next().value);
  }
  async notifyResult(t, agentName) {
    if (!this.on || !t) return;
    const text = t.error ? `${t.error}` : String(t.result || '');
    const meta = [
      t.lane,
      t.engine,
      t.timings?.totalMs ? `${Math.round(t.timings.totalMs / 1000)}s` : '',
      t.costUsd ? `$${t.costUsd.toFixed(3)}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const m = await this.send(
      `<b>${t.error ? '✗' : '✓'} ${esc(t.title)}</b> · ${esc(agentName || t.agent)}${meta ? `\n<i>${esc(meta)}</i>` : ''}\n<pre>${esc(clip(text, MAX - 160))}</pre>\n<i>reply to this message to carry on with ${esc(agentName || t.agent)}</i>`,
    );
    if (m) this.remember(m.message_id, t.id);
    await this.sendMedia(text);
  }
  /** Pictures and videos named in a result, if they sit under the media roots. */
  async sendMedia(text, caption = '') {
    if (!this.on) return;
    const roots = this.office.cfg.media.roots || [];
    if (!roots.length) return;
    const seen = new Set();
    const files = [];
    for (const m of String(text).matchAll(/(?:[A-Za-z]:\\|\/)[^\s"'<>|*?]+?\.(png|jpe?g|gif|mp4)\b/g)) {
      const f = m[0];
      if (!seen.has(f.toLowerCase())) {
        seen.add(f.toLowerCase());
        files.push(f);
      }
    }
    for (const f of files
      .map(x => mediaFile(x, roots))
      .filter(Boolean)
      .slice(0, 6)) {
      try {
        if (!fs.statSync(f).isFile()) continue;
        const video = /\.mp4$/i.test(f);
        const form = new FormData();
        form.set('chat_id', this.chat);
        form.set('caption', caption ? `${caption}\n${path.basename(f)}`.slice(0, 1000) : path.basename(f));
        const bytes = fs.readFileSync(f);
        form.set(video ? 'video' : 'photo', new Blob([bytes]), path.basename(f));
        // the answer comes after the upload, so the wait grows with the file (50 kB a second is a slow line)
        const answerMs = 60000 + bytes.length / 50;
        await this.patiently(video ? 'sendVideo' : 'sendPhoto', null, { form, answerMs });
      } catch (e) {
        log.warn('phone file:', e.message);
      }
    }
  }

  /* ---------- inbound ---------- */
  async handle(u) {
    const o = this.office;
    if (u.callback_query) {
      const q = u.callback_query;
      const from = String(q.message?.chat?.id || q.from?.id || '');
      const answer = text => this.call('answerCallbackQuery', { callback_query_id: q.id, text }).catch(() => {});
      if (from !== this.chat) return answer('Not your office.');
      const [verb, id, shown] = String(q.data || '').split(':');
      const t = o.tickets.get(id);
      if (!t) return answer('That ticket is gone.');
      if (t.state !== 'waiting')
        return answer(
          verb === 'ok'
            ? `Nothing was approved: it is not waiting any more (${t.state}).`
            : `Not waiting any more (${t.state}).`,
        );
      // APPROVE is tied to the draft on the message he tapped. If the ticket holds a different one now (a button from
      // before the change counts too), nothing is approved and the current draft is sent for a fresh look.
      const resend = async () => this.notifyWaiting(o.tickets.get(id), o.company.agent(t.agent)?.name);
      if (verb === 'ok' && shown !== draftHash(t.draft)) {
        await answer('That draft has changed. Read the new one.');
        await resend();
        return;
      }
      if (verb === 'ok') {
        // approve first, then say so: the answer reports what happened, not what was asked
        let done = null;
        try {
          done = o.approve(id, shown);
        } catch (e) {
          if (e.code !== 'stale') return answer(String(e.message).slice(0, 190));
          await answer('That draft changed. Nothing was approved.');
          await resend();
          return;
        }
        if (!done) {
          const now = o.tickets.get(id);
          return answer(`Nothing was approved: it is not waiting any more (${now ? now.state : 'gone'}).`);
        }
        const booked = o.tickets.get(id)?.state === 'scheduled' ? o.tickets.get(id).at : 0;
        await answer(booked ? `Approved. It runs ${fmtAt(booked, o.cfg.timezone)}.` : 'Approved. Sending.');
        await this.call('editMessageReplyMarkup', {
          chat_id: this.chat,
          message_id: q.message.message_id,
          reply_markup: { inline_keyboard: [] },
        }).catch(() => {});
        await this.send(
          booked
            ? `✅ Approved <b>${esc(t.title)}</b>. It waits and runs ${esc(fmtAt(booked, o.cfg.timezone))}; cancel it on the board to stop it.`
            : `✅ Approved <b>${esc(t.title)}</b>. The desk is doing the outbound step now.`,
        );
      } else if (verb === 'no') {
        await answer('Reply with what should change.');
        const m = await this.send(
          `↩ <b>${esc(t.title)}</b>: reply to THIS message with what should change (or "no" to send it back with no note).`,
          { reply_markup: { force_reply: true, selective: true } },
        );
        if (m) this.pending.set(m.message_id, id);
      }
      return;
    }
    const msg = u.message;
    if (!msg || String(msg.chat?.id) !== this.chat) return;
    let text = String(msg.text || msg.caption || '').trim();
    if (msg.voice || msg.audio) {
      const heard = await this.transcribe(msg.voice || msg.audio).catch(e => {
        log.warn('voice:', this.clean(reason(e)));
        return '';
      });
      if (!heard) return this.send(this.voiceWhy || 'I could not make out that voice note. Try again or type it.');
      text = heard;
      await this.send(`🎙 Heard: <i>${esc(clip(heard, 500))}</i>`);
    }
    const replyTo = msg.reply_to_message?.message_id;
    if (replyTo && this.pending.has(replyTo)) {
      const id = this.pending.get(replyTo);
      this.pending.delete(replyTo);
      const t = o.tickets.get(id);
      if (!t || t.state !== 'waiting') return this.send('That one is not waiting any more.');
      const note = /^(no|none|-)$/i.test(text) ? '' : text;
      o.reject(id, note);
      return this.send(
        `↩ Sent back <b>${esc(t.title)}</b>${note ? ' with your note' : ''}. It comes back here for your OK.`,
      );
    }
    if (replyTo && this.sent.has(replyTo) && text && !text.startsWith('/')) {
      const prev = o.tickets.get(this.sent.get(replyTo));
      if (prev) {
        try {
          const t = await o.reply(prev.id, text, { by: 'telegram' });
          await this.send(
            `↪ <b>${esc(o.company.agent(t.agent)?.name || t.agent)}</b> carries on. The answer lands here.`,
          );
        } catch (e) {
          await this.send(`Could not place that: ${esc(e.message)}`);
        }
        return;
      }
    }
    if (/^\/(start|waiting)\b/.test(text)) {
      const w = o.tickets.waiting();
      return this.send(
        w.length
          ? '<b>Waiting for your OK</b>\n' +
              w.map(t => `• ${esc(t.title)} (${esc(o.company.agent(t.agent)?.name || t.agent)})`).join('\n') +
              '\n\nEach was sent here with its buttons; scroll up, or open the office page.'
          : 'Nothing is waiting for your OK.',
      );
    }
    if (/^\/tasks\b/.test(text)) {
      const open = o.tickets.open();
      return this.send(
        open.length
          ? '<b>Open tickets</b>\n' +
              open
                .slice(0, 20)
                .map(
                  t =>
                    `• [${t.state}${t.state === 'scheduled' && t.at ? ' ' + esc(fmtAt(t.at, o.cfg.timezone)) : ''}] ${esc(t.title)} (${esc(o.company.agent(t.agent)?.name || t.agent)})`,
                )
                .join('\n')
          : 'Nothing open.',
      );
    }
    if (/^\/spend\b/.test(text)) {
      const h = o.health();
      return this.send(
        `<b>Today</b>: $${h.today.usd.toFixed(2)}${h.today.gbp ? ` (£${h.today.gbp.toFixed(2)})` : ''} of $${h.today.ceilingUsd} on the API, ${h.today.runs} runs. ${h.lanes.apiDown ? 'The API is resting: ' + esc(h.lanes.apiDown.why) : ''}`,
      );
    }
    const rw = text.match(/^\/(pause|resume|run)\b\s*(.*)$/is);
    const generic = /^(now|all|everything|the office|office|please|it)[\s.!]*$/i;
    if (rw && rw[2].trim() && !(rw[1] !== 'run' && generic.test(rw[2].trim()))) {
      const r = o.routines.find(rw[2]);
      if (!r)
        return this.send(
          `No single routine matches "${esc(rw[2].trim())}". /routines lists them; /${rw[1] === 'run' ? 'run with a routine name' : rw[1] + ' on its own ' + (rw[1] === 'pause' ? 'pauses' : 'resumes') + ' the whole office'}.`,
        );
      if (rw[1] === 'run') {
        await o.runRoutine(r.id);
        return this.send(`▶ Running <b>${esc(r.title || r.id)}</b> now. The result lands here.`);
      }
      o.routines.pause(r.id, rw[1] === 'pause');
      return this.send(`${rw[1] === 'pause' ? '⏸ Paused' : '▶ Resumed'} <b>${esc(r.title || r.id)}</b>.`);
    }
    if (/^\/run\b/.test(text))
      return this.send('Which routine? For example /run morning numbers. /routines lists them.');
    if (/^\/pause\b/.test(text)) {
      o.pauseOffice(true);
      return this.send('⏸ Office paused. Nothing new starts until /resume.');
    }
    if (/^\/resume\b/.test(text)) {
      o.pauseOffice(false);
      return this.send('▶ Office running.');
    }
    if (/^\/routines\b/.test(text)) {
      const v = o.routines.view();
      return this.send(
        v.length
          ? '<b>Routines</b>\n' +
              v
                .map(
                  r =>
                    `• ${r.paused ? '⏸ ' : ''}<b>${esc(r.title || r.id)}</b> · ${esc(r.whenText)} · ${esc(o.company.agent(r.agent)?.name || r.agent)}${r.nextAt ? ` · next ${esc(fmtAt(r.nextAt, o.cfg.timezone))}` : ''}`,
                )
                .join('\n') +
              '\n\n/run, /pause or /resume with a few words of the name. "routine: every weekday at 8am …" adds one.'
          : 'No routines yet. "routine: every weekday at 8am send the digest" adds one.',
      );
    }
    const rt = text.match(/^routine\s*:\s*(.+)$/is);
    if (rt) {
      try {
        const r = await o.addRoutine({ sentence: rt[1] });
        const a = o.company.agent(r.routine.agent);
        return this.send(
          `⏱ New routine <b>${esc(r.routine.title)}</b>\n${esc(r.whenText)}${r.guess ? ' (my reading of your words: check the time)' : ''} · ${esc(a?.name || r.routine.agent)}${r.routine.needsOk ? ' · waits for your OK' : ''}`,
        );
      } catch (e) {
        return this.send(esc(e.message));
      }
    }
    if (/^\/workflows?\b/.test(text))
      return this.send(
        '<b>Workflows</b> (type "name: topic")\n' +
          o.workflows
            .view()
            .map(w => `• ${esc(w.name)}: ${esc(w.steps.join(' → '))}`)
            .join('\n'),
      );
    if (/^\/help\b/.test(text))
      return this.send(
        'Type a job and it goes to a desk. Start with the desk or department to choose it ("design: …", "marketing: …", "ads: …", "finance: …"); leave it out and the office picks. Results land here with any pictures. Anything outbound stops with APPROVE and REJECT; after REJECT, reply to my question with the note. /waiting, /tasks, /spend, /workflows, /routines, /pause, /resume. /run, /pause or /resume with a routine\'s name act on that routine. "routine: every weekday at 8am …" adds a routine. "tomorrow 9am: …" or "fri 10:30: …" books a job for then. A workflow runs a chain: "new-post: the spring offer".',
      );
    if (text.startsWith('/')) return this.send('Unknown command. /help lists them, or just type the job.');
    if (!text) return;
    const when = parseAt(text, { tz: o.cfg.timezone });
    if (when) {
      try {
        const t = await o.submit({ text: when.task, by: 'telegram', at: when.at });
        const a = o.company.agent(t.agent);
        return this.send(
          `⏱ Booked <b>${esc(t.title)}</b> for ${esc(fmtAt(t.at, o.cfg.timezone))}${when.guess ? ' (my reading of your words)' : ''}\n${esc(a?.name || t.agent)}${t.needsOk ? ' · will wait for your OK before anything goes out' : ''}. /tasks shows it; the result lands here.`,
        );
      } catch (e) {
        return this.send(`Could not book that: ${esc(e.message)}`);
      }
    }
    try {
      const t = await o.submit({ text, by: 'telegram' });
      const a = o.company.agent(t.agent);
      await this.send(
        `📋 <b>${esc(t.title)}</b>\n${esc(o.company.dept(t.dept)?.name || t.dept)} · ${esc(a?.name || t.agent)}${t.needsOk ? ' · will wait for your OK before anything goes out' : ''}\nOn it. The result lands here.`,
      );
    } catch (e) {
      await this.send(`Could not place that: ${esc(e.message)}`);
    }
  }
  /** Voice notes: fetch the file and hand it to the transcriber: local Whisper by default, OpenAI when configured. */
  async transcribe(voice) {
    const how = this.office.cfg.telegram.transcribe || 'local';
    this.voiceWhy = '';
    if (how === 'off') {
      this.voiceWhy = 'Voice notes are off (telegram.transcribe). Type it, or use the keyboard mic.';
      return '';
    }
    const f = await this.call('getFile', { file_id: voice.file_id });
    const audio = await (await fetch(`${API}/file/bot${this.token}/${f.file_path}`)).arrayBuffer();
    if (how === 'local') {
      if (!(await voiceAvailable())) {
        this.voiceWhy =
          'Voice notes need the speech packages (npm install adds them where they can build). Type it for now.';
        return '';
      }
      try {
        return await transcribeLocal(audio, this.office.cfg);
      } catch (e) {
        log.warn('voice:', e.message);
        this.voiceWhy = `Could not transcribe: ${redact(e.message).slice(0, 120)}`;
        return '';
      }
    }
    if (how === 'openai') {
      const key = secret('OPENAI_API_KEY');
      if (!key) throw new Error('OPENAI_API_KEY not set');
      const form = new FormData();
      form.set('model', 'whisper-1');
      form.set('file', new Blob([audio]), 'voice.ogg');
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: form,
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error?.message || `HTTP ${res.status}`);
      return String(j.text || '').trim();
    }
    throw new Error(`unknown transcriber ${how}`);
  }
  async loop() {
    while (!this.stopped) {
      try {
        const ups = await this.call(
          'getUpdates',
          { offset: this.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
          { answerMs: 40000 },
        );
        for (const u of ups) {
          this.offset = u.update_id + 1;
          const work = this.handle(u).catch(e => log.warn('phone update:', this.clean(reason(e))));
          // one at a time, but a reply Telegram makes wait must not keep the owner's next message (/pause, say) out
          let timer;
          await Promise.race([work, new Promise(r => (timer = setTimeout(r, this.slowMs)))]);
          clearTimeout(timer);
        }
        this.retryWaiting().catch(e => log.warn('phone:', e.message)); // the line works: a good time for what is kept
      } catch (e) {
        log.warn('phone:', e.message);
        await this.wait(15000);
      }
    }
  }
  async start() {
    if (!this.on) return false;
    try {
      await this.patiently('deleteWebhook', { drop_pending_updates: false });
    } catch {
      // no webhook to remove, or Telegram is slow: polling works either way
    }
    try {
      const me = await this.patiently('getMe');
      this.me = me.username;
      log.info(`phone: @${me.username} → chat ${this.chat.slice(0, 3)}…`);
    } catch (e) {
      if (e.code === 401 || e.code === 404) {
        log.warn('phone: token rejected,', e.message);
        this.on = false;
        this.reason = 'token rejected';
        return false;
      }
      log.warn('phone: not reached yet, it keeps trying:', e.message); // a bad line, not a bad token
    }
    this.loop();
    const st = this.state_.read();
    if (this.office.cfg.telegram.hello !== false && !(st.helloAt && Date.now() - st.helloAt < 12 * 3600000)) {
      await this.send(
        `🏢 <b>${esc(this.office.company.name)}</b> is open.\nType a job ("design: three posts on the spring offer"); without a desk the office picks one. Drafts that need your OK land here with APPROVE and REJECT. /help for the rest.`,
      );
      this.save({ helloAt: Date.now() });
    }
    emit('phone', { state: 'on', bot: this.me });
    return true;
  }
  stop() {
    this.stopped = true;
  }
}
