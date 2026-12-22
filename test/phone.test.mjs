// The phone when the line is bad: what is sent again, what never is, and what the owner is told.
// No network: Telegram is a function in the test, and the few real sockets stay on 127.0.0.1.
import { test } from 'node:test';
process.env.CLICKMARKERS_NO_MODELS = '1'; // no test may reach a model
process.env.CLICKMARKERS_NO_LOCAL = '1'; // nor read this machine's office.config.local.json
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../core/config.mjs';
import { Office } from '../company/office.mjs';
import { draftHash } from '../company/tickets.mjs';
import * as line from '../io/post.mjs';
import * as telegram from '../io/telegram.mjs';
import { serve } from '../io/server.mjs';
import * as format from '../ui/src/lib/format.js';

const { Phone } = telegram;
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = '1234567890:' + 'TEST-not-a-real-token-0123456789abc';
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const realFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('a test tried to reach the network');
};

const office = (data = tmp('data-'), extra = {}) => {
  const o = new Office(
    loadConfig(ROOT, {
      company: path.join(ROOT, 'templates', 'agency', 'company.json'),
      routines: path.join(ROOT, 'templates', 'agency', 'routines.json'),
      workflows: path.join(ROOT, 'templates', 'agency', 'workflows.json'),
      connectors: path.join(ROOT, 'company', 'connectors.json'),
      secretsFile: '',
      brain: tmp('brain-'),
      data,
      telegram: { enabled: true, hello: false },
      ...extra,
    }),
  );
  o.paused = true;
  return o;
};
/** An answer as Telegram gives it. */
const says = (status, body) => ({ status, text: typeof body === 'string' ? body : JSON.stringify(body) });
let nextId = 100;
const OK = () => says(200, { ok: true, result: { message_id: ++nextId } });
const refuses = (code, description, parameters) => says(code, { ok: false, error_code: code, description, parameters });
/** A connection that failed: `sent` is what the line knows (undefined: it does not know). */
const cut = (sent, code = 'ECONNRESET') => Object.assign(new Error(`read ${code}`), { code, sent });
/** A phone on a line made of `answers`, used in turn; the last one repeats. Nothing waits for real. */
const phone = (o, answers) => {
  const ph = new Phone(o);
  ph.on = true;
  ph.token = TOKEN;
  ph.chat = '1';
  o.phone = ph;
  ph.asked = [];
  ph.waits = [];
  ph.wait = async ms => void ph.waits.push(ms);
  ph.post = async (url, req) => {
    const a = answers.length > 1 ? answers.shift() : answers[0];
    ph.asked.push({
      method: url.split('/').pop(),
      type: req.headers['content-type'],
      body: Buffer.isBuffer(req.body) ? req.body : JSON.parse(req.body),
    });
    const r = typeof a === 'function' ? a(url, req) : a;
    if (r instanceof Error) throw r;
    return r;
  };
  return ph;
};
const waiting = (o, draft = 'Three posts.\n\nAFTER YOUR OK\n- page_schedule_post post 1') => {
  const t = o.tickets.create({
    text: 'three posts',
    title: 'Three posts',
    agent: 'gfx',
    dept: 'marketing',
    by: 'owner',
  });
  o.tickets.update(t.id, { state: 'waiting', draft });
  return t.id;
};
const buttons = a => a.body.reply_markup.inline_keyboard[0].map(b => b.callback_data);
/** What the log says while `f` runs. */
const heard = async f => {
  const out = [];
  const { warn, log } = console;
  console.warn = console.log = (...a) => void out.push(a.join(' '));
  try {
    await f();
  } finally {
    Object.assign(console, { warn, log });
  }
  return out.join('\n');
};
/** Listen on this machine; closed with its connections when the test ends, passed or not. */
const listen = (t, s) => {
  const open = new Set();
  s.on('connection', c => open.add(c));
  t.after(() => {
    for (const c of open) c.destroy();
    s.close();
  });
  return new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
};

/* ---------- the line: could anything have been sent? ---------- */

test('the line knows nothing was sent when the port refuses, when the handshake is cut and when it never finishes', async t => {
  const shut = net.createServer();
  const port = await listen(t, shut);
  await new Promise(r => shut.close(r));
  await assert.rejects(line.post(`http://127.0.0.1:${port}/x`, { body: '{}' }), e => {
    assert.equal(e.sent, false);
    assert.match(line.reason(e), /ECONNREFUSED/);
    return true;
  });
  // the fault seen in the log: the connection opens and is reset before it is secure
  const cutter = net.createServer(c => {
    c.on('error', () => {});
    c.once('data', () => c.resetAndDestroy());
  });
  await assert.rejects(line.post(`https://127.0.0.1:${await listen(t, cutter)}/x`, { body: '{}' }), e => {
    assert.equal(e.sent, false);
    assert.equal(e.code, 'ECONNRESET');
    return true;
  });
  const mute = net.createServer(c => {
    c.on('error', () => {});
  });
  await assert.rejects(line.post(`https://127.0.0.1:${await listen(t, mute)}/x`, { body: '{}', connectMs: 60 }), e => {
    assert.equal(e.sent, false);
    assert.match(e.message, /no connection/);
    return true;
  });
});

test('the line says it may have been sent when the connection was up: cut after the request, cut mid-answer, no answer', async t => {
  let got = '';
  let how = '';
  const srv = http.createServer((req, res) => {
    got = '';
    req.on('data', d => (got += d));
    req.on('end', () => {
      if (how === 'cut') req.socket.resetAndDestroy();
      if (how === 'half') {
        res.writeHead(200, { 'content-length': 500 });
        res.write('{"ok":');
        setTimeout(() => req.socket.destroy(), 10);
      }
      if (how === 'fine') res.writeHead(418).end('{"ok":false}');
    });
  });
  const url = `http://127.0.0.1:${await listen(t, srv)}/x`;
  for (how of ['cut', 'half', 'silent']) {
    await assert.rejects(line.post(url, { body: '{"a":"£"}', answerMs: 80 }), e => {
      assert.equal(e.sent, true, how);
      return true;
    });
    assert.equal(got, '{"a":"£"}', `${how}: the request did arrive`);
  }
  how = 'fine';
  assert.deepEqual(await line.post(url, { body: '{}' }), { status: 418, text: '{"ok":false}' });
});

test('over https, as Telegram is: once the connection is secure it may have been sent, and the caller is told at that moment', async t => {
  // a real TLS connection on a shared key, so the test needs no certificate
  const key = Buffer.from('a key for this test only');
  const tls = { ciphers: 'PSK-AES128-GCM-SHA256', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' };
  const real = https.request;
  t.mock.method(https, 'request', (u, o, cb) =>
    real(
      u,
      { ...o, ...tls, pskCallback: () => ({ psk: key, identity: 'x' }), checkServerIdentity: () => undefined },
      cb,
    ),
  );
  let how = '';
  let got = 0;
  const srv = https.createServer({ ...tls, pskCallback: () => key }, (req, res) => {
    req.resume();
    req.on('end', () => {
      got++;
      if (how === 'cut') req.socket.destroy();
      if (how === 'fine') res.end('{"ok":true}');
    });
  });
  const url = `https://127.0.0.1:${await listen(t, srv)}/x`;
  let up = 0;
  const onUp = () => up++;
  for (how of ['cut', 'silent'])
    await assert.rejects(line.post(url, { body: '{}', answerMs: 80, onUp }), e => {
      assert.equal(e.sent, true, how);
      return true;
    });
  how = 'fine';
  assert.deepEqual(await line.post(url, { body: '{}', onUp }), { status: 200, text: '{"ok":true}' });
  assert.deepEqual([got, up], [3, 3]);
});

test('the reason digs out what is behind "fetch failed", one level or several', () => {
  const e = new TypeError('fetch failed', {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  });
  assert.equal(line.reason(e), 'fetch failed, read ECONNRESET');
  const both = Object.assign(new AggregateError([new Error('connect ETIMEDOUT 1.2.3.4:443')], ''), {
    code: 'ETIMEDOUT',
  });
  assert.match(
    line.reason(new TypeError('fetch failed', { cause: both })),
    /ETIMEDOUT.*connect ETIMEDOUT 1\.2\.3\.4:443/,
  );
  assert.equal(line.reason(new Error('plain')), 'plain');
});

/* ---------- a send ---------- */

test('a send that failed before anything left is tried again, with short waits, until it goes', async () => {
  const o = office();
  const ph = phone(o, [cut(false), cut(false), OK()]);
  const m = await ph.send('<b>Hello</b>');
  assert.ok(m.message_id);
  assert.equal(ph.asked.length, 3);
  assert.deepEqual(ph.asked[2], ph.asked[0], 'the same message each time');
  assert.deepEqual(ph.waits, [1000, 3000]);
  o.stop();
});

test('it is tried again three times and no more; then send() gives null and the log has the real reason', async () => {
  const o = office();
  const ph = phone(o, [cut(false)]);
  let m;
  const log = await heard(async () => (m = await ph.send('Hello')));
  assert.equal(m, null);
  assert.equal(ph.asked.length, 4, 'once, and three more');
  assert.equal(ph.waits.length, 3);
  assert.ok(Math.max(...ph.waits) <= 10000, 'short waits');
  assert.match(log, /sendMessage.*ECONNRESET.*nothing was sent/);
  o.stop();
});

test('an unclear failure is never sent again: the owner could get the same message twice', async () => {
  const o = office();
  for (const [what, a] of Object.entries({
    'cut once the connection was up': cut(true),
    'no answer': cut(true, 'ETIMEDOUT'),
    'a line that cannot say': cut(undefined),
    'Bad Gateway from Telegram': refuses(502, 'Bad Gateway'),
    'Gateway Timeout from Telegram': refuses(504, 'Gateway Timeout'),
    'a gateway page': says(504, '<html>Gateway Timeout</html>'),
    'an answer that is not JSON': says(200, 'half an ans'),
  })) {
    const ph = phone(o, [a]);
    await heard(async () => assert.equal(await ph.send('Hello'), null, what));
    assert.equal(ph.asked.length, 1, what);
  }
  o.stop();
});

test('a plain refusal (blocked, no such chat) is not tried again there and then', async () => {
  const o = office();
  const ph = phone(o, [refuses(403, 'Forbidden: bot was blocked by the user')]);
  await heard(async () => assert.equal(await ph.send('Hello'), null));
  assert.equal(ph.asked.length, 1);
  o.stop();
});

test('429: the send waits as long as Telegram says, and so does the next one', async () => {
  const o = office();
  const slow = () => refuses(429, 'Too Many Requests: retry after 37', { retry_after: 37 });
  const ph = phone(o, [slow(), OK()]);
  assert.ok(await ph.send('One'));
  assert.equal(ph.waits.length, 1);
  assert.ok(ph.waits[0] > 36000 && ph.waits[0] <= 37000, `${ph.waits[0]}`);
  assert.ok(await ph.send('Two')); // the clock has not moved in this test, so Telegram's wait still holds
  assert.equal(ph.waits.length, 2);
  assert.ok(ph.waits[1] > 36000, 'another message does not push in');
  const ph2 = phone(o, [slow()]);
  await heard(async () => assert.equal(await ph2.send('Three'), null));
  assert.equal(ph2.asked.length, 4, 'three more times, no more');
  o.stop();
});

test('refused formatting: once more as plain text, whole, with its buttons; then no more', async () => {
  const o = office();
  const bad = () =>
    refuses(400, "Bad Request: can't parse entities: Can't find end tag corresponding to start tag pre");
  const ph = phone(o, [bad(), OK()]);
  const id = waiting(o, 'Prices < £15 & "free" <b>quotes</b>.\n\nAFTER YOUR OK\n- gmail_send a@b.co & c@d.co');
  await heard(() => ph.notifyWaiting(o.tickets.get(id), 'DESIGN'));
  assert.equal(ph.asked.length, 2);
  const [first, second] = ph.asked.map(a => a.body);
  assert.equal(first.parse_mode, 'HTML');
  assert.equal(second.parse_mode, undefined);
  assert.ok(second.text.includes(o.tickets.get(id).draft), 'the draft, letter for letter');
  assert.match(second.text, /^⏸ WAITING FOR YOUR OK\nThree posts · DESIGN\n/);
  assert.deepEqual(second.reply_markup, first.reply_markup);
  assert.deepEqual(ph.state().unreached, []);
  const ph2 = phone(o, [bad()]);
  await heard(async () => assert.equal(await ph2.send('<b>x'), null));
  assert.equal(ph2.asked.length, 2, 'plain text is tried once');
  // the plain copy is cut from the whole text, not from the half of it that broke the tags
  const ph3 = phone(o, [bad(), OK()]);
  await heard(() => ph3.send(`<pre>${'a'.repeat(3994)}&amp;b</pre>`));
  assert.equal(ph3.asked[1].body.text, 'a'.repeat(3994) + '&b');
  o.stop();
});

test('pictures follow the same rule: again when nothing left, never when it is unclear', async () => {
  const media = tmp('media-');
  fs.writeFileSync(path.join(media, 'a.png'), 'picture');
  const o = office(undefined, { media: { roots: [media] } });
  const ph = phone(o, [cut(false), OK()]);
  await ph.sendMedia(`made ${path.join(media, 'a.png')}`);
  assert.deepEqual(
    ph.asked.map(a => a.method),
    ['sendPhoto', 'sendPhoto'],
  );
  assert.match(ph.asked[1].type, /^multipart\/form-data; boundary=/);
  assert.match(ph.asked[1].body.toString(), /name="chat_id"[\s\S]*filename="a\.png"[\s\S]*picture/);
  const ph2 = phone(o, [cut(true)]);
  const log = await heard(() => ph2.sendMedia(`made ${path.join(media, 'a.png')}`));
  assert.equal(ph2.asked.length, 1);
  assert.match(log, /ECONNRESET/);
  o.stop();
});

/* ---------- a draft that needs the OK ---------- */

test('a WAITING message that cannot be sent is kept, survives a restart and goes later with the draft that is waiting then', async () => {
  const data = tmp('data-');
  const o = office(data);
  const id = waiting(o, 'Draft one.');
  const ph = phone(o, [cut(false)]);
  await heard(() => ph.notifyWaiting(o.tickets.get(id), 'DESIGN'));
  const [u] = ph.state().unreached;
  assert.equal(u.ticket, id);
  assert.equal(u.maybe, false);
  assert.match(u.why, /ECONNRESET/);
  assert.deepEqual(o.health().phone.unreached, [u], 'the page is told');
  o.stop();
  // the office restarts, and the draft is not the one it failed to send
  const o2 = office(data);
  o2.tickets.update(id, { draft: 'Draft two.' });
  const ph2 = phone(o2, [OK()]);
  assert.equal(ph2.state().unreached.length, 1, 'still known after a restart');
  await ph2.retryWaiting(Date.now());
  assert.equal(ph2.asked.length, 0, 'not before its time');
  await ph2.retryWaiting(Date.now() + 61000);
  assert.equal(ph2.asked.length, 1);
  assert.match(ph2.asked[0].body.text, /Draft two\./);
  assert.equal(buttons(ph2.asked[0])[0], `ok:${id}:${draftHash('Draft two.')}`, 'APPROVE is for the draft it shows');
  assert.deepEqual(ph2.state().unreached, []);
  await ph2.retryWaiting(Date.now() + 9e6);
  assert.equal(ph2.asked.length, 1, 'sent once');
  o2.stop();
});

test('later tries are spaced out, up to a quarter of an hour, and never inside the wait Telegram asked for', async () => {
  const o = office();
  const id = waiting(o);
  const ph = phone(o, [cut(false)]);
  const gaps = [];
  await heard(async () => {
    await ph.notifyWaiting(o.tickets.get(id), 'DESIGN');
    for (let i = 0; i < 7; i++) {
      gaps.push(Math.round((ph.unsent.get(id).next - Date.now()) / 60000));
      await ph.retryWaiting(ph.unsent.get(id).next);
    }
  });
  assert.deepEqual(gaps, [1, 2, 4, 8, 15, 15, 15]);
  const ph2 = phone(office(), [refuses(429, 'Too Many Requests', { retry_after: 3600 })]);
  const id2 = waiting(ph2.office);
  await heard(() => ph2.notifyWaiting(ph2.office.tickets.get(id2), 'DESIGN'));
  assert.ok(ph2.unsent.get(id2).next > Date.now() + 3590000);
  // a long wait is not sat out in silence: the page says so at once, and a restart knows the message never went
  assert.deepEqual([ph2.asked.length, ph2.waits.length], [1, 0]);
  assert.equal(ph2.state().unreached[0].maybe, false);
  const id3 = waiting(ph2.office, 'Another.');
  await heard(() => ph2.notifyWaiting(ph2.office.tickets.get(id3), 'DESIGN'));
  assert.equal(ph2.asked.length, 1, 'nor does the next one push in');
  assert.equal(ph2.state().unreached.length, 2);
  o.stop();
  ph2.office.stop();
});

test('a kept message is dropped once the draft is not waiting any more', async () => {
  const o = office();
  const id = waiting(o);
  const ph = phone(o, [cut(false)]);
  await heard(() => ph.notifyWaiting(o.tickets.get(id), 'DESIGN'));
  const n = ph.asked.length;
  o.tickets.update(id, { state: 'cancelled' });
  assert.deepEqual(ph.state().unreached, [], 'the page stops saying it at once');
  await ph.retryWaiting(Date.now() + 9e6);
  assert.equal(ph.asked.length, n);
  assert.equal(ph.unsent.size, 0);
  o.stop();
});

test('a WAITING message that may have arrived is shown as such and not sent again, also when the office stopped mid-send', async () => {
  const data = tmp('data-');
  const o = office(data);
  const id = waiting(o);
  const ph = phone(o, [cut(true)]);
  await heard(() => ph.notifyWaiting(o.tickets.get(id), 'DESIGN'));
  assert.equal(ph.state().unreached[0].maybe, true);
  await ph.retryWaiting(Date.now() + 9e6);
  assert.equal(ph.asked.length, 1);
  // a new draft is a new message, whatever became of the old one
  o.tickets.update(id, { draft: 'Draft two.' });
  ph.post = async () => OK();
  await ph.notifyWaiting(o.tickets.get(id), 'DESIGN');
  assert.deepEqual(ph.state().unreached, []);
  // the office goes away while a message is on its way
  const id2 = waiting(o, 'Another.');
  ph.post = (_url, req) => {
    req.onUp();
    return new Promise(() => {});
  };
  ph.notifyWaiting(o.tickets.get(id2), 'DESIGN');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(ph.state().unreached, [], 'a send in progress is not a failure');
  const o2 = office(data);
  const ph2 = phone(o2, [OK()]);
  assert.deepEqual(
    ph2.state().unreached.map(u => [u.ticket, u.maybe]),
    [[id2, true]],
  );
  await ph2.retryWaiting(Date.now() + 9e6);
  assert.equal(ph2.asked.length, 0);
  o.stop();
  o2.stop();
});

test('the office stopping between two tries, or before the connection was up, does not turn "not sent" into "may have arrived"', async () => {
  const data = tmp('data-');
  const o = office(data);
  const ids = [waiting(o, 'One.'), waiting(o, 'Two.'), waiting(o, 'Three.')];
  const never = () => new Promise(() => {});
  await heard(async () => {
    const between = phone(o, [cut(false)]);
    between.wait = never; // stopped while it waits for its second try
    between.notifyWaiting(o.tickets.get(ids[0]), 'DESIGN');
    await new Promise(r => setImmediate(r));
    const connecting = phone(o, [never]);
    connecting.notifyWaiting(o.tickets.get(ids[1]), 'DESIGN');
    await new Promise(r => setImmediate(r));
    // answered 429 after the connection was up: Telegram did not take it
    const told = phone(o, [(_u, req) => (req.onUp(), refuses(429, 'Too Many Requests', { retry_after: 5 }))]);
    told.wait = never;
    told.notifyWaiting(o.tickets.get(ids[2]), 'DESIGN');
    await new Promise(r => setImmediate(r));
  });
  const ph = phone(office(data), [OK]);
  assert.deepEqual(
    ph.state().unreached.map(u => [u.ticket, u.maybe]),
    ids.map(id => [id, false]),
  );
  await ph.retryWaiting();
  assert.equal(ph.asked.length, 3, 'each goes now');
  assert.deepEqual(ph.state().unreached, []);
  o.stop();
  ph.office.stop();
});

test('a draft delivered while another was being retried is not sent a second time', async () => {
  const o = office();
  const [a, b] = [waiting(o, 'Draft A.'), waiting(o, 'Draft B one.')];
  const ph = phone(o, [cut(false)]);
  await heard(async () => {
    await ph.notifyWaiting(o.tickets.get(a), 'DESIGN');
    await ph.notifyWaiting(o.tickets.get(b), 'DESIGN');
  });
  const went = [];
  ph.post = async (_url, req) => {
    const text = JSON.parse(req.body).text.match(/Draft [^.]+/)[0];
    if (text === 'Draft A' && !went.length) {
      o.tickets.update(b, { draft: 'Draft B two.' });
      went.push('Draft B two is on its way');
      await ph.notifyWaiting(o.tickets.get(b), 'DESIGN');
    }
    went.push(text);
    return OK();
  };
  await ph.retryWaiting(Date.now() + 9e6);
  assert.deepEqual(went, ['Draft B two is on its way', 'Draft B two', 'Draft A']);
  o.stop();
});

test('a message waiting for its next try is given up when the draft has changed meanwhile, and the new one is not lost', async () => {
  const o = office();
  const id = waiting(o, 'Draft one.');
  const ph = phone(o, [cut(false), OK()]);
  let second;
  ph.wait = async () => {
    // while draft one waits to be tried again, draft two takes its place
    if (second) return;
    o.tickets.update(id, { draft: 'Draft two.' });
    second = ph.notifyWaiting(o.tickets.get(id), 'DESIGN');
    await second;
  };
  await heard(() => ph.notifyWaiting(o.tickets.get(id), 'DESIGN'));
  await second;
  assert.deepEqual(
    ph.asked.map(a => a.body.text.match(/Draft \w+/)[0]),
    ['Draft one', 'Draft two'],
  );
  assert.deepEqual(ph.state().unreached, []);
  o.stop();
});

test('steps that went ahead in messages of their own are not sent twice when only the last message failed', async () => {
  const o = office();
  const rows = Array.from(
    { length: 80 },
    (_, i) => `- page_schedule_post post ${i + 1}: ${'Customers wanted. '.repeat(5)}`,
  );
  const id = waiting(o, `Intro.\n\nAFTER YOUR OK\n${rows.join('\n')}`);
  let down = true;
  const ph = phone(o, [(_u, req) => (down && /APPROVE covers/.test(req.body) ? cut(false) : OK())]);
  await heard(() => ph.notifyWaiting(o.tickets.get(id), 'DESIGN'));
  const parts = () => ph.asked.filter(a => /\(part \d+ of \d+\)/.test(a.body.text)).length;
  const n = parts();
  assert.ok(n >= 2);
  down = false;
  await ph.retryWaiting(Date.now() + 61000);
  assert.equal(parts(), n, 'the steps are on the phone already');
  assert.equal(buttons(ph.asked.at(-1))[0], `ok:${id}:${draftHash(o.tickets.get(id).draft)}`);
  o.stop();
});

test('a step message that certainly did not go keeps the whole draft back; the later try starts from that one', async () => {
  const o = office();
  const rows = Array.from(
    { length: 80 },
    (_, i) => `- page_schedule_post post ${i + 1}: ${'Customers wanted. '.repeat(5)}`,
  );
  const id = waiting(o, `Intro.\n\nAFTER YOUR OK\n${rows.join('\n')}`);
  let fault = cut(false);
  const went = [];
  const ph = phone(o, [
    (_u, req) => {
      const text = JSON.parse(req.body).text;
      if (fault && /\(part 2 of/.test(text)) return fault;
      went.push(text.match(/part \d+/)?.[0] || 'buttons');
      return OK();
    },
  ]);
  await heard(() => ph.notifyWaiting(o.tickets.get(id), 'DESIGN'));
  assert.deepEqual(went, ['part 1'], 'no message with half the steps behind it');
  assert.equal(ph.state().unreached[0].maybe, false);
  fault = null;
  await ph.retryWaiting(Date.now() + 61000);
  assert.equal(went[1], 'part 2');
  assert.equal(went.filter(w => w === 'part 1').length, 1);
  assert.equal(went.at(-1), 'buttons');
  assert.equal(buttons(ph.asked.at(-1))[0], `ok:${id}:${draftHash(o.tickets.get(id).draft)}`);
  // unclear: he may not have seen that part, so the draft goes with no APPROVE, as before
  const id2 = waiting(o, `Intro.\n\nAFTER YOUR OK\n${rows.join('\n')}`);
  fault = cut(true);
  await heard(() => ph.notifyWaiting(o.tickets.get(id2), 'DESIGN'));
  assert.deepEqual(buttons(ph.asked.at(-1)), [`no:${id2}`]);
  // unclear, and then the message with the buttons certainly did not go: only that one goes later, still with no APPROVE
  const id3 = waiting(o, `Intro.\n\nAFTER YOUR OK\n${rows.join('\n')}`);
  let down = true;
  ph.asked.length = 0;
  ph.post = async (_u, req) => {
    const text = JSON.parse(req.body).text;
    ph.asked.push({ body: JSON.parse(req.body) });
    if (down && /\(part 2 of/.test(text)) throw cut(true);
    if (down && /WAITING FOR/.test(text)) throw cut(false);
    return OK();
  };
  await heard(() => ph.notifyWaiting(o.tickets.get(id3), 'DESIGN'));
  assert.equal(ph.state().unreached.find(u => u.ticket === id3).maybe, false);
  down = false;
  await ph.retryWaiting(Date.now() + 61000);
  const partsSent = ph.asked.map(x => x.body.text.match(/part \d+/)?.[0]).filter(Boolean);
  assert.deepEqual(partsSent, ['part 1', 'part 2'], 'a part that may have arrived is not sent again');
  assert.deepEqual(buttons(ph.asked.at(-1)), [`no:${id3}`]);
  o.stop();
});

test('an old button tapped while the new draft is being sent starts no second send: each message goes once, with APPROVE', async () => {
  const rows = Array.from(
    { length: 80 },
    (_, i) => `- page_schedule_post post ${i + 1}: ${'Customers wanted. '.repeat(5)}`,
  );
  for (const at of ['part 1 of', 'part 2 of', 'WAITING FOR']) {
    const o = office();
    const id = waiting(o, `Intro.\n\nAFTER YOUR OK\n${rows.join('\n')}`);
    const ph = phone(o, [OK()]);
    const went = [];
    let tap = null;
    ph.post = async (url, req) => {
      req.onUp?.();
      if (!url.endsWith('sendMessage')) return OK();
      const { text } = JSON.parse(req.body);
      if (text.includes(at) && !tap) {
        const q = { id: 'q', data: `ok:${id}:olderdraft`, message: { chat: { id: 1 }, message_id: 5 } };
        tap = ph.handle({ callback_query: q });
        await new Promise(r => setImmediate(r)); // the tap is dealt with while this message is on the line
      }
      went.push(text.match(/part \d+/)?.[0] || 'buttons');
      ph.last = JSON.parse(req.body);
      return OK();
    };
    await ph.notifyWaiting(o.tickets.get(id), 'DESIGN');
    await tap;
    assert.equal(new Set(went).size, went.length, `${at}: ${went}`);
    assert.equal(went.at(-1), 'buttons');
    assert.ok(went.length >= 3);
    assert.equal(buttons({ body: ph.last })[0], `ok:${id}:${draftHash(o.tickets.get(id).draft)}`);
    assert.deepEqual(ph.state().unreached, []);
    // once it is done, the same tap does send the draft again: he asked, and may have lost sight of it
    const n = went.length;
    await ph.handle({
      callback_query: { id: 'q', data: `ok:${id}:olderdraft`, message: { chat: { id: 1 }, message_id: 5 } },
    });
    assert.ok(went.length > n);
    o.stop();
  }
});

test('a draft sent back and returned word for word while its send waits for the next try still reaches the phone, once', async () => {
  const o = office();
  const id = waiting(o, 'The same words.');
  const ph = phone(o, [cut(false), OK()]);
  let release;
  ph.wait = () => new Promise(r => (release = r));
  await heard(async () => {
    const first = ph.notifyWaiting(o.tickets.get(id), 'DESIGN');
    await new Promise(r => setImmediate(r));
    o.tickets.update(id, { state: 'next' }); // sent back on the page
    await ph.retryWaiting(); // the loop looks in while the desk is at it
    o.tickets.update(id, { state: 'waiting' });
    const second = ph.notifyWaiting(o.tickets.get(id), 'DESIGN');
    release();
    await Promise.all([first, second]);
  });
  assert.equal(ph.asked.length, 2, 'the try that failed, and the one that went');
  assert.deepEqual(ph.state().unreached, []);
  assert.equal(ph.unsent.size, 0);
  // given up while the draft is away: nothing is left behind, and nothing goes
  const id2 = waiting(o, 'Other words.');
  const ph2 = phone(o, [cut(false), OK()]);
  ph2.wait = () => new Promise(r => (release = r));
  const gone = ph2.notifyWaiting(o.tickets.get(id2), 'DESIGN');
  await new Promise(r => setImmediate(r));
  o.tickets.update(id2, { state: 'cancelled' });
  await ph2.retryWaiting();
  release();
  await gone;
  assert.equal(ph2.asked.length, 1);
  assert.equal(ph2.unsent.size, 0);
  o.stop();
});

/* ---------- the loop ---------- */

test('the loop logs the real reason, tries kept messages again, and a slow reply does not hold up the next message', async () => {
  const o = office();
  const id = waiting(o);
  const ph = phone(o, [cut(false)]);
  await heard(() => ph.notifyWaiting(o.tickets.get(id), 'DESIGN'));
  ph.unsent.get(id).next = 0;
  ph.slowMs = 5;
  const seen = [];
  ph.handle = u => {
    seen.push(u.update_id);
    return u.update_id === 1 ? new Promise(() => {}) : Promise.resolve();
  };
  let n = 0;
  ph.post = async url => {
    if (!url.endsWith('getUpdates')) return OK();
    n++;
    if (n === 1) throw cut(false);
    if (n === 2) return says(200, { ok: true, result: [{ update_id: 1 }, { update_id: 2 }] });
    ph.stop();
    return says(200, { ok: true, result: [] });
  };
  const log = await heard(() => ph.loop());
  assert.match(log, /phone: telegram getUpdates: read ECONNRESET/);
  assert.doesNotMatch(log, /fetch failed/);
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(ph.state().unreached, [], 'the kept message went');
  o.stop();
});

test('a bad line at the start does not switch the phone off; a token Telegram refuses does', async () => {
  const o = office();
  const ph = phone(o, [cut(false)]);
  ph.loop = async () => {};
  await heard(async () => assert.equal(await ph.start(), true));
  assert.equal(ph.on, true);
  const ph2 = phone(o, [refuses(401, 'Unauthorized')]);
  ph2.loop = async () => {};
  await heard(async () => assert.equal(await ph2.start(), false));
  assert.equal(ph2.on, false);
  assert.equal(ph2.reason, 'token rejected');
  o.stop();
});

test('a phone the owner switched off has nothing to say about messages it missed', async () => {
  const data = tmp('data-');
  const o = office(data);
  const id = waiting(o);
  await heard(() => phone(o, [cut(false)]).notifyWaiting(o.tickets.get(id), 'DESIGN'));
  const o2 = office(data, { telegram: { enabled: false } });
  assert.deepEqual(new Phone(o2).state().unreached, []);
  o.stop();
  o2.stop();
});

test('the hello at the start keeps the messages still to be sent', async () => {
  const data = tmp('data-');
  const o = office(data);
  const id = waiting(o);
  await heard(() => phone(o, [cut(false)]).notifyWaiting(o.tickets.get(id), 'DESIGN'));
  const o2 = office(data, { telegram: { enabled: true, hello: true } });
  const ph = phone(o2, [OK()]);
  ph.loop = async () => {};
  await heard(() => ph.start());
  const kept = JSON.parse(fs.readFileSync(path.join(data, 'phone.json'), 'utf8'));
  assert.ok(kept.helloAt);
  assert.ok(kept.unsent[id]);
  o.stop();
  o2.stop();
});

/* ---------- the page ---------- */

test('the page says the phone was not reached, in the banner and on the draft', () => {
  const phoneState = (...u) => ({ on: true, unreached: u });
  const no = { ticket: 'a', maybe: false };
  const maybe = { ticket: 'b', maybe: true };
  assert.equal(format.phoneNote(undefined), '');
  assert.equal(format.phoneNote(phoneState()), '');
  assert.match(format.phoneNote(phoneState(no)), /^Your phone was not reached: 1 draft .*keeps trying/);
  assert.match(format.phoneNote(phoneState(no, { ...no, ticket: 'c' })), /2 drafts/);
  assert.match(format.phoneNote(phoneState(maybe)), /^1 draft may not have reached your phone.*not sent again/);
  assert.match(format.phoneNote(phoneState(no, maybe)), /not reached: 1 draft.*1 more may not have/);
  assert.match(format.phoneLine(phoneState(no, maybe), 'a'), /Not on your phone yet/);
  assert.match(format.phoneLine(phoneState(no, maybe), 'b'), /May not have reached your phone/);
  assert.equal(format.phoneLine(phoneState(no), 'z'), '');
  // a link that is off does not try, so the page does not say so
  const off = { on: false, reason: 'token rejected', unreached: [no] };
  assert.match(format.phoneNote(off), /not on it yet\. The phone link is off \(token rejected\)\./);
  assert.doesNotMatch(format.phoneNote(off) + format.phoneLine(off, 'a'), /keeps trying/);
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  assert.match(read('ui/src/components/Header.jsx'), /phoneNote\(health\?\.phone\)/);
  assert.match(read('ui/src/components/InTray.jsx'), /phoneLine\(phone, t\.id\)/);
  assert.match(
    read('ui/src/lib/store.js').replace(/\s+/g, ' '),
    /\[ ?'ticket', [^\]]*'phone'[^\]]*\]\.includes\(e\.type\)\) refreshSoon/,
  );
});

test('the page is told when the phone is missed and when it is reached again, once each', async () => {
  const o = office();
  const id = waiting(o);
  const ph = phone(o, [cut(false)]);
  const states = () =>
    o.events
      .recent(200)
      .filter(e => e.type === 'phone' && e.ticket === id)
      .map(e => e.state);
  await heard(async () => {
    await ph.notifyWaiting(o.tickets.get(id), 'DESIGN');
    await ph.retryWaiting(Date.now() + 61000);
  });
  assert.deepEqual(states(), ['not reached']);
  ph.post = async () => OK();
  await ph.retryWaiting(Date.now() + 9e6);
  assert.deepEqual(states(), ['not reached', 'reached']);
  o.stop();
});

test('an approve from an old page is answered at once, however long the phone takes', async () => {
  const o = office(undefined, { port: 0, host: '127.0.0.1' });
  const id = waiting(o);
  let told = '';
  o.phone = { state: () => ({ on: true }), send: text => ((told = text), new Promise(() => {})) };
  const srv = serve(o);
  await new Promise(r => srv.once('listening', r));
  try {
    const r = await realFetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(r.status, 409);
    assert.match(told, /nothing was approved/);
  } finally {
    srv.closeAllConnections();
    srv.close();
    o.stop();
  }
});
