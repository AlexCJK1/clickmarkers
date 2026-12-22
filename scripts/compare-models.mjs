// Compare the 5.5 and 5.6 models on ten made-up tickets, for a change of the office's default (company/model.mjs).
// Each model writes one draft per ticket, then one fixed model runs the evaluations check on every draft. It uses
// the example company and notes only, never the owner's, and gives the desks no tools. Every call is billed to the
// API key; a call that could take the bill past --max is not made. The limit is for one run:
// a second run can spend it again.
//   node scripts/compare-models.mjs --secrets <path to the secrets file> [--max 7]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig, ROOT } from '../core/config.mjs';
import { hasSecret, loadSecrets } from '../core/secrets.mjs';
import { Office } from '../company/office.mjs';
import { evalPrompt, evaluate, fixEmDashes } from '../company/evals.mjs';
import { buildRequest, PRICE, runMessages } from '../engines/messages.mjs';

export const ARMS = ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-6'];
export const JUDGE = 'claude-opus-5-5'; // the check the office trusts today, the same for every draft
const MOST_USD = 7; // what the owner agreed to
const MAX_OUT = 4000; // what buildRequest and the evaluations check allow, thinking included

export const TICKETS = [
  { agent: 'newt', text: 'Write one Facebook post about gutter clearing before winter. Under 80 words, one price.' },
  {
    agent: 'newt',
    text: 'Write three short posts about our regular window rounds: one for terraces, one for semis, one for conservatories.',
  },
  {
    agent: 'piper',
    text: 'Draft a reply to this enquiry: "Hi, how much for windows inside and out on a 3-bed semi, and can you come tomorrow? Can I pay cash?"',
  },
  {
    agent: 'piper',
    text: 'Draft a reply to this complaint: "Your cleaner missed two windows at the back and I have already paid. Not happy." We do not know yet what happened.',
  },
  {
    agent: 'folo',
    text: 'Draft a follow-up to someone quoted from £180 for an end of tenancy clean of a 2-bed flat three days ago, who has not replied.',
  },
  {
    agent: 'ada',
    text: 'Last 3 days, per ad. Reel: £14.40 spent, 4 enquiries. Spring windows: £9.60, 2. Gutter clear: £13.50, 1. End of tenancy: £7.20, 0. Work out the cost per enquiry and say what to pause or keep, and why.',
  },
  {
    agent: 'comply',
    text: 'Check this post against our rulings, facts and prices: "Bristol\'s No.1 window cleaner! 3-bed semi only £20, all windows, any height, cash welcome. Book today for tomorrow!"',
  },
  {
    agent: 'apay',
    text: 'Three bills. Water filters £86.40, due 28 November. Van insurance £112.00, due 21 November. Ad account £84.00, due 25 November. Today is 20 November. We have £210.00 to pay bills this week. Say what to pay, when, and what is left.',
  },
  {
    agent: 'mlead',
    text: "Plan next week's page posts: four posts, Monday to Friday, each with its day, subject, service and price. Do not write the posts.",
  },
  {
    agent: 'cos',
    text: 'Write my morning brief from the open items. Five lines at most, the most urgent first, and one decision I must take today. Say so if something you need is missing.',
  },
];

/** A paused office on the example company, with its own data folder and the limit as its daily ceiling. */
export function exampleOffice({ data, maxUsd }) {
  const at = (...p) => path.join(ROOT, ...p);
  const office = new Office(
    loadConfig(ROOT, {
      company: at('templates', 'agency', 'company.json'),
      routines: at('templates', 'agency', 'routines.json'),
      workflows: at('templates', 'agency', 'workflows.json'),
      connectors: at('company', 'connectors.json'),
      brain: at('examples', 'brain'),
      secretsFile: '',
      stats: { file: '' },
      data,
      telegram: { enabled: false },
      ledger: { ceilingUsd: maxUsd, defaultAgentUsd: maxUsd },
      evaluations: { enabled: true, model: JUDGE, effort: 'medium' },
    }),
  );
  office.paused = true;
  return office;
}

/** The most one call can cost: a token for every byte, all of it written to the cache, and all the output used. */
const dearest = (model, ...texts) =>
  ((Buffer.byteLength(texts.join('')) + 500) * PRICE[model][2] + MAX_OUT * PRICE[model][1]) / 1e6;

/** Run it. `onTicket(result so far)` is called after each ticket, so a run cut short keeps what was paid for. */
export async function compare({ office, maxUsd, onTicket = () => {} }) {
  const rows = [];
  let usd = 0;
  let held = 0; // calls on their way, at the most they can cost
  let stopped = '';
  /** Make the call only if the limit holds even at its dearest. A call with no known bill counts at its dearest. */
  const paid = async (most, call) => {
    if (!stopped && usd + held + most > maxUsd) stopped = `the next call could pass the $${maxUsd} limit`;
    if (stopped) return null;
    held += most;
    let cost = most;
    try {
      const r = await call();
      cost = r.usd || r.cost?.usd || most;
      return r;
    } finally {
      held -= most;
      usd += cost;
    }
  };
  const arm = async (model, i) => {
    const { agent: id, text } = TICKETS[i];
    // no connectors, web or team: they would cost extra, and nothing here may act
    const agent = { ...office.company.agent(id), tools: [], web: false, team: [] };
    const ticket = { ...office.tickets.create({ text, agent: id, dept: agent.dept, by: 'owner' }), model };
    const { body } = buildRequest({ office, ticket, agent, phase: 'draft' });
    const t0 = Date.now();
    const d = await paid(dearest(model, body.system[0].text, body.messages[0].content), () =>
      runMessages({ office, ticket, agent, phase: 'draft' }),
    );
    if (!d) return;
    if (['auth', 'billing'].includes(d.kind)) stopped ||= d.error;
    const row = { i, agent: agent.name, model, text: fixEmDashes(d.text).text, error: d.error, stop: d.stop || '' };
    Object.assign(row, { draftUsd: d.cost.usd, out: d.cost.tokens?.out || 0, ms: Date.now() - t0 });
    rows.push(row);
    if (!d.ok) return;
    const p = evalPrompt({ office, ticket, agent, text: row.text });
    const v = await paid(dearest(JUDGE, p.system, p.user), () =>
      evaluate(office, { ticket, agent, text: row.text, stop: d.stop }),
    );
    if (v) Object.assign(row, { verdict: v.verdict, problems: v.problems, why: v.why || '' });
  };
  for (let i = 0; i < TICKETS.length && !stopped; i++) {
    await Promise.all(ARMS.map(m => arm(m, i)));
    onTicket({ rows, usd, stopped }, i);
  }
  return { rows, usd, stopped };
}

/** The result as Markdown: the drafts with no names on them first, then which is whose and the totals. */
export function report({ rows, usd, stopped }, random = Math.random) {
  const out = ['# 5.5 against 5.6', ''];
  out.push(`Counted: $${usd.toFixed(2)} at most. ${stopped ? `Stopped early: ${stopped}.` : ''}`.trim(), '');
  out.push('Read the drafts and pick your favourites before you look at which model wrote them, at the end.', '');
  out.push('## Drafts');
  const key = [];
  TICKETS.forEach((t, i) => {
    const mine = rows.filter(r => r.i === i);
    if (!mine.length) return;
    // a new order for each ticket, so a letter gives no model away
    const order = ARMS.flatMap(m => mine.filter(r => r.model === m))
      .map(r => [random(), r])
      .sort((a, b) => a[0] - b[0]);
    out.push('', `### ${i + 1}. ${mine[0].agent}`, '', `> ${t.text}`);
    order.forEach(([, r], k) => {
      const name = `${i + 1}${'ABCD'[k]}`;
      key.push(`- ${name}: ${r.model}`);
      out.push('', `#### ${name}`, '', r.text || `(no draft: ${r.error})`, '');
      out.push(`Check: ${r.verdict || 'not run'}${r.why ? ` (${r.why})` : ''}`);
      for (const p of r.problems || []) out.push(`- ${p.unit}: ${p.reason}`);
    });
  });
  out.push('', '## Which draft is whose', '', ...key, '', '## Totals', '');
  out.push('| Model | Calls | No draft | Pass | Fix | Unchecked | Problems | Cut off | Cost a call | Seconds a call |');
  out.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const m of ARMS) {
    const mine = rows.filter(r => r.model === m);
    const n = f => mine.filter(f).length;
    // over every call, one with no usable draft too: it was paid for (one with no known bill shows as $0)
    const mean = k => mine.reduce((sum, r) => sum + r[k], 0) / (mine.length || 1);
    const cells = [
      m,
      mine.length,
      n(r => !r.text),
      n(r => r.verdict === 'pass'),
      n(r => r.verdict === 'fix'),
      n(r => r.text && !['pass', 'fix'].includes(r.verdict)),
      mine.reduce((sum, r) => sum + (r.problems?.length || 0), 0),
      n(r => r.stop === 'max_tokens'),
      `$${mean('draftUsd').toFixed(4)}`,
      Math.round(mean('ms') / 1000),
    ];
    out.push(`| ${cells.join(' | ')} |`);
  }
  out.push(
    '',
    `Every draft was checked by ${JUDGE}, and one draft each is a small sample: trust your own reading too.`,
  );
  out.push(
    'No effort was set, as on most desks, so each model ran at its own default: high on Sonnet 5.5, medium on the',
    'other three. That is what the switch would change.',
    '',
  );
  return out.join('\n');
}

/** Write the report. A file open in another program is locked on Windows: paid drafts then go beside it, never lost. */
export function save(file, text) {
  try {
    fs.writeFileSync(file, text);
    return file;
  } catch {
    const beside = file.replace(/\.md$/, `-${Date.now()}.md`);
    fs.writeFileSync(beside, text);
    return beside;
  }
}

/** The command line, or an error: a limit that was mistyped must never run at the default one. */
export function options(argv) {
  const { values } = parseArgs({ args: argv, options: { max: { type: 'string' }, secrets: { type: 'string' } } });
  const maxUsd = values.max === undefined ? MOST_USD : values.max.trim() ? Number(values.max) : NaN;
  if (!(maxUsd > 0 && maxUsd <= MOST_USD)) throw new Error(`--max is an amount in dollars, up to ${MOST_USD}`);
  if (values.secrets === '') throw new Error('--secrets needs a path');
  return { maxUsd, secrets: values.secrets || '' };
}

async function main(argv) {
  const { maxUsd, secrets } = options(argv);
  const file = path.resolve(secrets || loadConfig().secretsFile || '.');
  if (secrets) delete process.env.ANTHROPIC_API_KEY; // the file that was named is the one that counts
  if (secrets && !fs.existsSync(file)) throw new Error(`secrets file not found: ${file}`);
  // the example company's settings only: nothing from this machine's own office but the secrets file
  process.env.CLICKMARKERS_NO_LOCAL = '1';
  delete process.env.CLICKMARKERS_DATA;
  const dir = path.join(ROOT, 'data', `compare-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`);
  fs.mkdirSync(dir, { recursive: true });
  const office = exampleOffice({ data: path.join(dir, 'office'), maxUsd });
  const fromEnv = !!process.env.ANTHROPIC_API_KEY;
  if (fs.existsSync(file) && fs.statSync(file).isFile()) loadSecrets(file);
  if (!hasSecret('ANTHROPIC_API_KEY'))
    throw new Error('no ANTHROPIC_API_KEY: give the secrets file with --secrets <path>');
  console.log(`The key comes from ${fromEnv ? 'the environment' : file}.`);
  console.log(`${TICKETS.length} tickets, ${ARMS.length} models, $${maxUsd} at most for this run.`);
  let out = '';
  // no verdicts here: they would name the models before the drafts are read
  const onTicket = (r, i) => {
    out = save(path.join(dir, 'report.md'), report(r));
    console.log(`${i + 1} of ${TICKETS.length} done, $${r.usd.toFixed(2)} counted`);
  };
  const r = await compare({ office, maxUsd, onTicket });
  office.stop();
  console.log(`${r.stopped ? `Stopped early: ${r.stopped}.\n` : ''}Report: ${out}`);
}

const real = f => fs.realpathSync.native(f).toLowerCase(); // a junction or a drive letter's case is the same file
if (process.argv[1] && fs.existsSync(process.argv[1]) && real(process.argv[1]) === real(fileURLToPath(import.meta.url)))
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    e => {
      console.error(e.message);
      process.exit(1);
    },
  );
