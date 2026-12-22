import { test } from 'node:test';
process.env.CLICKMARKERS_NO_MODELS = '1'; // no test may reach a model
process.env.CLICKMARKERS_NO_LOCAL = '1'; // nor read this machine's office.config.local.json
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, ROOT } from '../core/config.mjs';
import { Office } from '../company/office.mjs';
import { runPhase, quick, quickJson } from '../engines/index.mjs';
import { PRICE, priceOf, runMessages } from '../engines/messages.mjs';

// The tests run on the full example company (templates/agency); the starter in company/ is only five desks.
const AGENCY = {
  company: path.join(ROOT, 'templates', 'agency', 'company.json'),
  routines: path.join(ROOT, 'templates', 'agency', 'routines.json'),
  workflows: path.join(ROOT, 'templates', 'agency', 'workflows.json'),
};

const brain = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-'));
  fs.mkdirSync(path.join(d, '00-Meta'));
  fs.writeFileSync(path.join(d, '00-Meta/index.md'), '# Index');
  return d;
};
const office = () => {
  const o = new Office(
    loadConfig(ROOT, {
      ...AGENCY,
      secretsFile: '',
      brain: brain(),
      data: fs.mkdtempSync(path.join(os.tmpdir(), 'data-')),
    }),
  );
  o.paused = true;
  return o;
};
const ok = (lane, usd = 0.1) => ({
  ok: true,
  text: 'done\nNOTHING TO SEND',
  error: '',
  kind: '',
  cost: { usd: lane === 'api' ? usd : 0, estUsd: usd, tokens: {} },
  timings: { bootMs: 1, modelMs: 2, totalMs: 3 },
  calls: [],
  mcp: [],
  model: 'm',
  lane,
  turns: 1,
  missing: [],
});
const fail = (kind, error, lane = 'api') => ({ ...ok(lane, 0.2), ok: false, text: '', error, kind });

test('runPhase: every run is on the API key; a billing failure rests the API and the jobs wait (never a subscription)', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-xxxxxxxx';
  const o = office();
  const t = o.tickets.create({ text: 'x', agent: 'gfx', dept: 'marketing' });
  const lanes = [];
  const r = await runPhase(o, t, 'draft', {
    engines: {
      agent: async ({ lane }) => {
        lanes.push(lane);
        return fail('billing', 'Your credit balance is too low');
      },
    },
  });
  assert.deepEqual(lanes, ['api']);
  assert.equal(r.ok, false);
  assert.ok(o.lanes.state().apiDown, 'the API is resting');
  const r2 = await runPhase(o, t, 'draft', {
    engines: {
      agent: async ({ lane }) => {
        lanes.push(lane);
        return ok(lane);
      },
    },
  });
  assert.equal(lanes.length, 1, 'while it rests, nothing runs');
  assert.equal(r2.kind, 'wait');
  assert.match(r2.error, /resting/);
  o.lanes.apiUp();
  assert.equal((await runPhase(o, t, 'draft', { engines: { agent: async ({ lane }) => ok(lane) } })).ok, true);
  delete process.env.ANTHROPIC_API_KEY;
});

test('runPhase: past the desk budget or the ceiling the job waits; with no key at all it fails plainly', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-xxxxxxxx';
  const o = office();
  const t = o.tickets.create({ text: 'x', agent: 'gfx', dept: 'marketing' });
  const r = await runPhase(o, t, 'draft', {
    engines: { agent: async ({ lane, capUsd }) => ({ ...ok(lane), capUsd }) },
  });
  assert.equal(r.ok, true);
  assert.ok(r.capUsd > 0, 'a per-run cap is passed');
  o.ledger.record({ agent: 'gfx', lane: 'api', usd: 5 });
  const r2 = await runPhase(o, t, 'draft', {
    engines: {
      agent: async () => {
        throw new Error('must not run');
      },
    },
  });
  assert.equal(r2.kind, 'wait');
  assert.match(r2.error, /desk budget/);
  delete process.env.ANTHROPIC_API_KEY;
  const r3 = await runPhase(o, o.tickets.create({ text: 'x', agent: 'newt', dept: 'marketing' }), 'draft', {
    engines: {
      agent: async () => {
        throw new Error('must not run');
      },
    },
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.kind, 'config');
  assert.match(r3.error, /ANTHROPIC_API_KEY/);
});

test('the heartbeat leaves a job waiting while its desk has no room, and starts it when room comes back', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-xxxxxxxx';
  const o = office();
  o.paused = false;
  o.routines.due = () => [];
  const started = [];
  o.run = async t => {
    started.push(t.id);
  };
  const t = o.tickets.create({ text: 'x', agent: 'gfx', dept: 'marketing' });
  o.ledger.record({ agent: 'gfx', lane: 'api', usd: 5 });
  await o.tick();
  assert.deepEqual(started, []);
  assert.equal(o.tickets.get(t.id).state, 'next');
  o.ledger.rows = [];
  await o.tick();
  assert.deepEqual(started, [t.id]);
  delete process.env.ANTHROPIC_API_KEY;
  o.stop();
});

test('runPhase: a desk on another model is never re-run on Claude when that model fails; batch without a key runs nothing', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-xxxxxxxx';
  delete process.env.OPENROUTER_API_KEY;
  const o = office();
  const t2 = o.tickets.create({ text: 'x', agent: 'newt', dept: 'marketing', engine: 'openrouter' });
  const r2 = await runPhase(o, t2, 'draft', {
    engines: {
      agent: async () => {
        throw new Error('must not run on Claude: the owner chose another model for this desk');
      },
      openrouter: async () => fail('auth', 'no OPENROUTER_API_KEY', 'openrouter'),
    },
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.engine, 'openrouter');
  assert.match(r2.error, /not run on Claude/);
  delete process.env.ANTHROPIC_API_KEY;
  const t3 = o.tickets.create({ text: 'x', agent: 'newt', dept: 'marketing', engine: 'batch' });
  const r3 = await runPhase(o, t3, 'draft', {
    engines: {
      agent: async ({ lane }) => ok(lane),
      messages: async () => {
        throw new Error('must not be called without a key');
      },
    },
  });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /ANTHROPIC_API_KEY/, 'no key: nothing runs, on any engine');
});

test('runPhase: a desk with a claude.ai connector does not run (that would need a subscription login)', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-xxxxxxxx';
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reg-')), 'c.json');
  fs.writeFileSync(f, JSON.stringify({ old: { type: 'inherit', server: 'claude.ai Canva', label: 'Canva' } }));
  const o = office();
  o.connectors = new o.connectors.constructor(f);
  o.company.agent('gfx').tools = ['old'];
  const t = o.tickets.create({ text: 'x', agent: 'gfx', dept: 'marketing' });
  const r = await runPhase(o, t, 'draft', {
    engines: {
      agent: async () => {
        throw new Error('must not run');
      },
    },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /subscription login/);
  delete process.env.ANTHROPIC_API_KEY;
});

test('the Agent SDK is pinned to one exact version: an update is a decision, checked against the gate first', () => {
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(dependencies['@anthropic-ai/claude-agent-sdk'], /^\d+\.\d+\.\d+$/);
});

/* ---------- Claude Opus 5.6 and Claude Sonnet 5.6 ---------- */

test('priceOf: Opus 5.6 and Sonnet 5.6 cost what the 5.5 models cost, fresh, cached and batched', () => {
  const M = 1e6;
  const each = m => [
    priceOf(m, { input_tokens: M }),
    priceOf(m, { output_tokens: M }),
    priceOf(m, { cache_creation_input_tokens: M }),
    priceOf(m, { cache_read_input_tokens: M }),
    priceOf(m, { input_tokens: M, output_tokens: M }, { batch: true }),
  ];
  // An unknown id is priced as Sonnet, so the total alone would not notice a missing Sonnet row.
  for (const m of ['claude-opus-5-6', 'claude-sonnet-5-6']) assert.ok(PRICE[m], `${m} has its own row`);
  assert.deepEqual(each('claude-opus-5-6'), [4, 20, 8, 0.2, 12]);
  assert.deepEqual(each('claude-sonnet-5-6'), [2, 10, 4, 0.1, 6]);
});

// A 200 whose stop_reason says the output never matched its schema: billed, and nothing in it may be used.
const SCHEMA_STOP = 'schema_enforcement_failed';
const usage = { input_tokens: 1000, output_tokens: 100 }; // $0.006 on Opus, half that in a batch
const answer = (text, stop_reason) => ({ content: text ? [{ type: 'text', text }] : [], usage, stop_reason });
/** Run `fn` with a key set and fetch answered by `reply(url, n)`; no request leaves the process. */
const withApi = async (reply, fn) => {
  const real = globalThis.fetch;
  const keep = process.env.CLICKMARKERS_NO_MODELS;
  const key = process.env.ANTHROPIC_API_KEY;
  let n = 0;
  delete process.env.CLICKMARKERS_NO_MODELS;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-abcdefghijkl';
  globalThis.fetch = async url => reply(String(url), ++n);
  try {
    await fn(() => n);
  } finally {
    globalThis.fetch = real;
    if (keep === undefined) delete process.env.CLICKMARKERS_NO_MODELS;
    else process.env.CLICKMARKERS_NO_MODELS = keep;
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = key;
  }
};
const live = message => ({ ok: true, status: 200, json: async () => message });

test('quick and quickJson: an answer stopped by schema_enforcement_failed is no answer, even when it parses, and its cost is still counted', async () => {
  const o = office();
  const ask = { system: 's', user: 'u', model: 'claude-opus-5-6' };
  // what it holds may be empty, cut short, or look whole
  for (const text of ['', '{"verdict":"pa', '{"verdict":"pass","problems":[]}']) {
    await withApi(
      () => live(answer(text, SCHEMA_STOP)),
      async asked => {
        const spend = {};
        const before = o.ledger.rows.length;
        assert.equal(await quickJson(o, { ...ask, spend }), null, `quickJson took ${text || '(nothing)'}`);
        assert.equal(asked(), 1, 'one request, no silent second bill');
        assert.equal(spend.usd, 0.006);
        assert.equal(o.ledger.rows.length, before + 1);
        assert.equal(await quick(o, ask), null, `quick took ${text || '(nothing)'}`);
      },
    );
  }
  await withApi(
    () => live(answer('{"verdict":"pass"}', 'end_turn')),
    async () => assert.deepEqual(await quickJson(o, ask), { verdict: 'pass' }),
  );
  o.stop();
});

test('oneshot: an answer stopped by schema_enforcement_failed fails the run with the reason and the cost, never a draft', async () => {
  const o = office();
  const agent = o.company.agent('gfx');
  const t = o.tickets.create({ text: 'x', agent: 'gfx', dept: 'marketing', model: 'claude-opus-5-6' });
  for (const text of ['', 'Post one: half a dra']) {
    await withApi(
      () => live(answer(text, SCHEMA_STOP)),
      async () => {
        const r = await runMessages({ office: o, ticket: t, agent, phase: 'draft' });
        assert.equal(r.ok, false);
        assert.equal(r.text, '');
        assert.equal(r.kind, 'run');
        assert.match(r.error, /schema_enforcement_failed/);
        assert.equal(r.cost.usd, 0.006);
      },
    );
  }
  o.stop();
});

test('batch: a "succeeded" result with schema_enforcement_failed, or with no text, fails its ticket with the reason; the good one beside it lands', async () => {
  const o = office();
  const results = {
    empty: answer('', SCHEMA_STOP),
    cut: answer('Post one: half a dra', SCHEMA_STOP),
    blank: answer('', 'end_turn'),
    good: answer('Post one.\nNOTHING TO SEND', 'end_turn'),
  };
  const ids = {};
  for (const k of Object.keys(results)) {
    const t = o.tickets.create({ text: k, agent: 'gfx', dept: 'marketing' });
    o.tickets.update(t.id, { state: 'doing', engine: 'batch', runId: `run-${k}` });
    ids[k] = t.id;
  }
  o.batches.st.open = [
    {
      id: 'b1',
      at: Date.now(),
      items: Object.entries(ids).map(([k, id]) => ({
        custom_id: k,
        ticket: id,
        agent: 'gfx',
        phase: 'draft',
        model: 'claude-opus-5-6',
        at: Date.now(),
        runId: `run-${k}`,
      })),
    },
  ];
  const lines = Object.entries(results).map(([custom_id, message]) =>
    JSON.stringify({ custom_id, result: { type: 'succeeded', message } }),
  );
  await withApi(
    url =>
      url.endsWith('/results')
        ? { ok: true, text: async () => lines.join('\n') }
        : live({ id: 'b1', processing_status: 'ended' }),
    () => o.batches.poll(),
  );
  for (const [k, why] of [
    ['empty', /schema_enforcement_failed/],
    ['cut', /schema_enforcement_failed/],
    ['blank', /end_turn/],
  ]) {
    const t = o.tickets.get(ids[k]);
    assert.equal(t.state, 'failed', k);
    assert.match(t.error, why, k);
    assert.equal(t.draft || '', '', `${k}: nothing reaches the owner as a draft`);
    assert.equal(t.costUsd, 0.003, `${k}: billed at the batch price`);
  }
  assert.equal(o.tickets.get(ids.good).state, 'done');
  assert.deepEqual(o.batches.st.open, []);
  o.stop();
});
