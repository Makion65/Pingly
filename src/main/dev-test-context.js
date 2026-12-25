'use strict';
// Headless checks for the context guard / compaction planner
// (src/main/context-guard.js). Run with: npm run context:test
//   (node src/main/dev-test-context.js --test)
// Pure assertions only — no Electron, no server, no network.
const assert = require('node:assert');
const g = require('./context-guard');
const { IMAGE_TOKEN_ALLOWANCE } = require('./metrics');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`  FAIL  ${name}\n        ${err && err.message ? err.message : err}`);
  }
}

const msg = (role, chars, extra) => Object.assign({
  id: `m${Math.random().toString(36).slice(2)}`,
  role,
  content: 'x'.repeat(chars),
  createdAt: Date.now()
}, extra || {});

console.log('context-guard checks:\n');

// ---- Budget ---------------------------------------------------------------

check('promptBudget: 131072 window with maxTokens 16384 reserves answer + slack', () => {
  assert.strictEqual(g.promptBudgetTokens({ contextLimit: 131072, maxTokens: 16384 }), 131072 - 16384 - 512);
});

check('promptBudget: maxTokens 0 falls back to the 1024-token server minimum', () => {
  assert.strictEqual(g.promptBudgetTokens({ contextLimit: 131072, maxTokens: 0 }), 131072 - 1024 - 512);
});

check('promptBudget: never collapses below 1024 even on tiny windows', () => {
  assert.strictEqual(g.promptBudgetTokens({ contextLimit: 2048, maxTokens: 4096 }), 1024);
  assert.strictEqual(g.promptBudgetTokens({}), Math.max(1024, 65536 - 1024 - 512));
});

// ---- Estimation -----------------------------------------------------------

check('estimateStoredMessageTokens: text / tool result / tool args / attachments', () => {
  assert.strictEqual(g.estimateStoredMessageTokens(msg('user', 400)), 100);
  assert.strictEqual(g.estimateStoredMessageTokens({ role: 'tool', result: 'y'.repeat(800) }), 200);
  const withCalls = { role: 'assistant', content: '', toolCalls: [{ key: 'fs__read', args: { p: 'z'.repeat(400) } }] };
  assert.ok(g.estimateStoredMessageTokens(withCalls) >= 100);
  const img = { role: 'user', content: 'hi', attachments: [{ kind: 'image', includeInContext: true }] };
  assert.strictEqual(g.estimateStoredMessageTokens(img), 1 + IMAGE_TOKEN_ALLOWANCE);
  const imgOff = { role: 'user', content: 'hi', attachments: [{ kind: 'image', includeInContext: false }] };
  assert.strictEqual(g.estimateStoredMessageTokens(imgOff), 1);
  const txt = { role: 'user', content: 'hi', attachments: [{ kind: 'text', size: 4000 }] };
  assert.strictEqual(g.estimateStoredMessageTokens(txt), 1 + 1000);
});

check('estimateStoredTokens: system prompt + every message', () => {
  const thread = {
    systemPrompt: 'z'.repeat(400), // 100 tokens
    messages: [msg('user', 400), msg('assistant', 400)]
  };
  assert.strictEqual(g.estimateStoredTokens(thread), 100 + 100 + 100);
});

// ---- Compaction planning --------------------------------------------------

check('planCompaction: fits entirely -> keep everything', () => {
  const msgs = [msg('user', 400), msg('assistant', 400), msg('user', 400), msg('assistant', 400)];
  assert.deepStrictEqual(g.planCompaction(msgs, 1000), { keepFrom: 0, dropped: 0, overflow: false });
  assert.deepStrictEqual(g.planCompaction([], 100), { keepFrom: 0, dropped: 0, overflow: false });
});

check('planCompaction: keeps the MAXIMUM fitting suffix at a turn boundary', () => {
  // tokens: u0=100 a0=100 u1=400 a1=400 -> total 1000; budget 900 keeps u1+a1.
  const msgs = [msg('user', 400), msg('assistant', 400), msg('user', 1600), msg('assistant', 1600)];
  const plan = g.planCompaction(msgs, 900);
  assert.strictEqual(plan.keepFrom, 2);
  assert.strictEqual(plan.dropped, 2);
  assert.strictEqual(plan.overflow, false);
});

check('planCompaction: never orphans tool messages (boundary is always a user turn)', () => {
  const msgs = [
    msg('user', 4000),
    msg('assistant', 400, { toolCalls: [{ key: 'a', args: {} }] }),
    { role: 'tool', toolCallId: 't1', result: 'ok' },
    msg('user', 400), msg('assistant', 400)
  ];
  const plan = g.planCompaction(msgs, 300);
  assert.strictEqual(plan.keepFrom, 3);
  assert.strictEqual(msgs[plan.keepFrom].role, 'user');
});

check('planCompaction: oversized newest turn -> keep it and flag overflow', () => {
  const msgs = [msg('user', 400), msg('assistant', 400), msg('user', 20000), msg('assistant', 20000)];
  const plan = g.planCompaction(msgs, 900);
  assert.strictEqual(plan.overflow, true);
  assert.strictEqual(plan.keepFrom, 2);
  assert.strictEqual(plan.dropped, 2);
});

// ---- Summary chunking -----------------------------------------------------

check('planSummaryChunks: respects the chunk budget across many messages', () => {
  const msgs = [];
  for (let i = 0; i < 40; i++) msgs.push(msg(i % 2 ? 'assistant' : 'user', 1600)); // ~402 tok each
  const chunks = g.planSummaryChunks(msgs, 0, 40, 1000);
  assert.ok(chunks.length >= 2, `expected multiple chunks, got ${chunks.length}`);
  for (const c of chunks) {
    const toks = Math.ceil(c.length / 4);
    assert.ok(toks <= 1064, `chunk over budget: ${toks} tokens`);
  }
  // Nothing is lost: joined chunks contain every transcript line.
  assert.strictEqual(chunks.join('\n').split('\n').length, 40);
});

check('planSummaryChunks: one enormous message becomes a single truncated chunk', () => {
  const chunks = g.planSummaryChunks([msg('user', 200000)], 0, 1, 100);
  assert.strictEqual(chunks.length, 1);
  assert.ok(chunks[0].length <= g.MAX_TRANSCRIPT_MSG_CHARS + 64);
  assert.ok(chunks[0].includes('[truncated]'));
});

// ---- Note handling --------------------------------------------------------

check('note round-trip: stripContextNote(buildCompactedSystemPrompt(base)) === base', () => {
  const base = 'You are helpful.\n\n- fs__read: reads files';
  for (const summary of [null, '', 'Chapter 12 was filed.']) {
    const built = g.buildCompactedSystemPrompt(base, { dropped: 12, summary });
    assert.strictEqual(g.stripContextNote(built), base);
  }
});

check('note carries the dropped count and the summary; trim-note has none', () => {
  const note = g.buildContextNote({ dropped: 3, summary: 'The hero left town.' });
  assert.ok(note.includes('3 earlier messages'));
  assert.ok(note.includes('The hero left town.'));
  const trimNote = g.buildContextNote({ dropped: 1, summary: null });
  assert.ok(trimNote.includes('1 earlier message'));
  assert.ok(!trimNote.includes('summary below'));
});

check('stripContextNote preserves prompt content appended after the note', () => {
  const base = 'Base prompt.';
  const withNote = g.buildCompactedSystemPrompt(base, { dropped: 5, summary: null });
  const upgraded = `${withNote}\n- fs__read: reads files`; // 🧰 upgrade appended a line
  const stripped = g.stripContextNote(upgraded);
  assert.ok(stripped.startsWith('Base prompt.'));
  assert.ok(stripped.includes('- fs__read: reads files'));
  assert.ok(!stripped.includes('Pingly context note'));
});

// ---- Transcript condensing ------------------------------------------------

check('transcriptLine: roles labeled, tool results stubbed', () => {
  assert.ok(g.transcriptLine(msg('user', 100)).startsWith('User: '));
  assert.ok(g.transcriptLine(msg('assistant', 100)).startsWith('Assistant: '));
  const t = g.transcriptLine({ role: 'tool', server: 'fs', tool: 'read', result: 'z'.repeat(1000) });
  assert.ok(t.startsWith('[Tool result fs.read: '));
  assert.ok(t.includes('[truncated]'));
  assert.ok(t.length < 600);
});

// ---- Wire estimation & server-truth calibration -----------------------------

check('wireTokens: default ratio, calibrated ratio, and degenerate inputs', () => {
  assert.strictEqual(g.wireTokens(0), 0);
  assert.strictEqual(g.wireTokens(-5), 0);
  assert.strictEqual(g.wireTokens(1000), Math.ceil(1000 * g.DEFAULT_WIRE_TOKENS_PER_CHAR));
  assert.strictEqual(g.wireTokens(1000, 0.3), 300);
  // Non-positive / non-numeric ratios fall back to the default, never to 0.
  assert.strictEqual(g.wireTokens(1000, 0), Math.ceil(1000 * g.DEFAULT_WIRE_TOKENS_PER_CHAR));
  assert.strictEqual(g.wireTokens(1000, null), Math.ceil(1000 * g.DEFAULT_WIRE_TOKENS_PER_CHAR));
  assert.ok(g.DEFAULT_WIRE_TOKENS_PER_CHAR > 0.2 && g.DEFAULT_WIRE_TOKENS_PER_CHAR <= 0.35);
  assert.ok(g.FORCE_COMPACT_FACTOR > 0 && g.FORCE_COMPACT_FACTOR < 1);
});

check('calibrateTokenRatio: server truth / wire chars; null on garbage', () => {
  assert.strictEqual(g.calibrateTokenRatio(130703, 427000), 130703 / 427000);
  // Round-trip: a calibrated estimate reproduces the server's count (±1: ceil + float noise).
  const ratio = g.calibrateTokenRatio(130703, 427000);
  assert.ok(Math.abs(g.wireTokens(427000, ratio) - 130703) <= 1, `round-trip drifted: ${g.wireTokens(427000, ratio)}`);
  assert.strictEqual(g.calibrateTokenRatio(0, 100), null);
  assert.strictEqual(g.calibrateTokenRatio(100, 0), null);
  assert.strictEqual(g.calibrateTokenRatio(null, 100), null);
  assert.strictEqual(g.calibrateTokenRatio('abc', 100), null);
});

check('parseContextOverflow: the real PolyStrata rejection, wrapped in the client error', () => {
  const wrapped = 'PolyStrata responded 400 Bad Request — {"error":{"message":' +
    '"request exceeds the context window. the prompt (130703 tokens) leaves 361 of the 131072-token context, ' +
    'fewer than the 1024 an answer needs."}}';
  const parsed = g.parseContextOverflow(wrapped);
  assert.ok(parsed, 'overflow error must be recognised');
  assert.strictEqual(parsed.actualTokens, 130703);
  assert.strictEqual(parsed.windowTokens, 131072);
  // Comma-grouped numbers parse too.
  const grouped = g.parseContextOverflow('request exceeds the context window. the prompt (1,234,567 tokens) leaves 8 of the 1,234,568-token context');
  assert.strictEqual(grouped.actualTokens, 1234567);
  assert.strictEqual(grouped.windowTokens, 1234568);
  // Non-overflow errors and missing numbers.
  assert.strictEqual(g.parseContextOverflow('PolyStrata responded 500 Internal Server Error'), null);
  assert.strictEqual(g.parseContextOverflow('exceeds the context window but no numbers here'), null);
  const noWindow = g.parseContextOverflow('request exceeds the context window. the prompt (55 tokens) is too big');
  assert.strictEqual(noWindow.actualTokens, 55);
  assert.strictEqual(noWindow.windowTokens, null);
  assert.strictEqual(g.parseContextOverflow(null), null);
});

check('regression: the 130,703-token incident — wire estimate + calibration both catch it', () => {
  const config = { contextLimit: 131072, maxTokens: 16384 };
  const budget = g.promptBudgetTokens(config); // 114,176
  const wireChars = 427000; // measured on the stuck thread (messages + schemas)
  // Uncalibrated wire estimate (0.28 tok/char) already exceeds the budget, so
  // the pre-send guard compacts BEFORE sending instead of letting the 400 happen.
  assert.ok(g.wireTokens(wireChars) > budget, 'default wire estimate must exceed budget');
  // The server's true count calibrates an exact estimate.
  const ratio = g.calibrateTokenRatio(130703, wireChars);
  assert.ok(Math.abs(g.wireTokens(wireChars, ratio) - 130703) <= 1);
  assert.ok(g.wireTokens(wireChars, ratio) > budget);
  // The OLD stored-chars estimator (394k chars / 4) said ~98.5k — "fits".
  // That under-count was the bug: the guard passed, the server 400ed.
  assert.ok(Math.ceil(394041 / 4) <= budget, 'old estimator under-counted (the bug)');
});

console.log(`\n== ${pass}/${pass + fail} PASS ==`);
if (fail > 0) process.exitCode = 1;