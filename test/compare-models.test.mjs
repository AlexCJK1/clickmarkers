import { test } from 'node:test';
process.env.CLICKMARKERS_NO_MODELS = '1'; // no test may reach a model
process.env.CLICKMARKERS_NO_LOCAL = '1'; // nor read this machine's office.config.local.json
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ARMS, JUDGE, TICKETS, compare, exampleOffice, options, report, save } from '../scripts/compare-models.mjs';

const usage = { input_tokens: 2000, output_tokens: 500 };
const say = (text, stop_reason = 'end_turn') => ({ content: [{ type: 'text', text }], usage, stop_reason });
/** Run the comparison with every request answered by `reply(body)`; nothing leaves the process. */
const run = async (reply, opts) => {
  const real = globalThis.fetch;
  const sent = [];
  delete process.env.CLICKMARKERS_NO_MODELS;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-abcdefghijkl';
  globalThis.fetch = async (_url, req) => {
    const body = JSON.parse(req.body);
    sent.push(body);
    const { status = 200, ...message } = reply(body, sent.length);
    return { ok: status === 200, status, json: async () => message };
  };
  const office = exampleOffice({ data: fs.mkdtempSync(path.join(os.tmpdir(), 'cmp-')), maxUsd: opts.maxUsd });
  try {
    return { sent, ...(await compare({ office, ...opts })) };
  } finally {
    globalThis.fetch = real;
    process.env.CLICKMARKERS_NO_MODELS = '1';
    delete process.env.ANTHROPIC_API_KEY;
    office.stop();
  }
};
const isCheck = body => body.messages[0].content.includes('## The draft to check');
const good = body => (isCheck(body) ? say('{"verdict":"pass","problems":[]}') : say('A draft.\n\nNOTHING TO SEND'));

test('compare-models: each ticket is drafted once by each of the four models, and one fixed model checks every draft', async () => {
  const r = await run(good, { maxUsd: 7 });
  assert.equal(r.rows.length, TICKETS.length * ARMS.length);
  assert.ok(r.rows.every(x => x.verdict === 'pass'));
  assert.equal(r.stopped, '');
  const drafts = r.sent.filter(b => !isCheck(b));
  for (const m of ARMS) assert.equal(drafts.filter(b => b.model === m).length, TICKETS.length, m);
  assert.deepEqual([...new Set(r.sent.filter(isCheck).map(b => b.model))], [JUDGE]);
  // web searches and connectors cost extra and could act: no request carries a tool
  assert.ok(r.sent.every(b => !b.tools && !b.mcp_servers));
  // no model is named before the drafts have been read, and the order is not the same every time
  const text = report(r, () => 0);
  assert.doesNotMatch(text.slice(0, text.indexOf('## Which draft is whose')), /claude-/);
  for (const m of ARMS) assert.ok(text.includes(`| ${m} | 10 |`), m);
  let n = 0;
  assert.match(text, /- 1A: claude-opus-5-5/);
  assert.match(
    report(r, () => -++n),
    /- 1A: claude-sonnet-5-6/,
  );
});

test('compare-models: it stops before a call that could take the bill past the limit', async () => {
  // every byte a token, all written to the cache, and all the output used: the dearest run there can be
  const bytes = b => Buffer.byteLength(b.system[0].text + b.messages[0].content);
  const dear = b => ({
    ...good(b),
    usage: { cache_creation_input_tokens: bytes(b), output_tokens: b.max_tokens },
  });
  // many limits, since one alone can happen to fall where a weaker rule holds too
  for (let maxUsd = 0.2; maxUsd < 1.6; maxUsd += 0.05) {
    const r = await run(dear, { maxUsd });
    assert.match(r.stopped, /limit/);
    assert.ok(r.usd <= maxUsd, `spent ${r.usd} of ${maxUsd}`);
    assert.ok(r.sent.length < TICKETS.length * ARMS.length * 2);
  }
});

test('compare-models: a call with no known bill is counted at the most it could have cost', async () => {
  const r = await run(() => ({ status: 500, error: { message: 'server error' } }), { maxUsd: 0.5 });
  assert.match(r.stopped, /limit/);
  assert.ok(r.usd > 0 && r.usd <= 0.5);
});

test('compare-models: a paid call with no draft counts in the averages, and each ticket is handed over as it ends', async () => {
  const seen = [];
  const empty = { content: [], usage: { input_tokens: 0, output_tokens: 4000 }, stop_reason: 'max_tokens' };
  const reply = b => (b.model === 'claude-opus-5-6' ? empty : good(b));
  const r = await run(reply, { maxUsd: 7, onTicket: x => seen.push(x.rows.length) });
  assert.deepEqual([seen[0], seen.at(-1), seen.length], [4, 40, 10]);
  assert.match(report(r), /\| claude-opus-5-6 \| 10 \| 10 \| 0 \| 0 \| 0 \| 0 \| 10 \| \$0\.0800 \|/);
});

test('compare-models: a limit that is mistyped is refused, never run at the default', () => {
  assert.equal(options([]).maxUsd, 7);
  assert.equal(options(['--max=0.3']).maxUsd, 0.3);
  assert.deepEqual(options(['--max', '2', '--secrets', 'x']), { maxUsd: 2, secrets: 'x' });
  const bad = [
    ['--max', ''],
    ['--max'],
    ['--Max', '1'],
    ['--max', 'Infinity'],
    ['--max', '0'],
    ['--max', '8'],
    ['--max', '$2'],
    ['3'],
  ];
  for (const argv of bad) assert.throws(() => options(argv), undefined, argv.join(' '));
});

test('compare-models: a report that cannot be written is saved beside it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmp-'));
  const file = path.join(dir, 'report.md');
  assert.equal(save(file, 'one'), file);
  fs.rmSync(file);
  fs.mkdirSync(file); // stands in for a locked file: writing to it fails
  const beside = save(file, 'two');
  assert.notEqual(beside, file);
  assert.equal(fs.readFileSync(beside, 'utf8'), 'two');
});

test('compare-models: a refused key ends it at once', async () => {
  const r = await run(() => ({ status: 401, error: { message: 'invalid x-api-key' } }), { maxUsd: 7 });
  assert.match(r.stopped, /invalid x-api-key/);
  assert.ok(r.sent.length <= ARMS.length, 'no more than the calls already on their way');
});

test('compare-models: it runs on the made-up company only', () => {
  const o = exampleOffice({ data: fs.mkdtempSync(path.join(os.tmpdir(), 'cmp-')), maxUsd: 1 });
  assert.match(o.cfg.company, /templates[\\/]agency[\\/]company\.json$/);
  assert.match(o.cfg.brain, /examples[\\/]brain$/);
  assert.equal(o.paused, true);
  for (const t of TICKETS) assert.ok(o.company.agent(t.agent), t.agent);
  o.stop();
});
