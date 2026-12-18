import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DiscordChannelAdapter } from '../src/adapters/channel/discord.mjs';
import {
  formatDiscordMarkdownText,
  formatDiscordOutbound,
  hasPotentialMarkdownTable,
  isComplexTable,
  parseMarkdownDocumentSegments,
  splitMarkdownTableRow,
} from '../src/adapters/channel/discord-tables.mjs';

test('hasPotentialMarkdownTable and formatDiscordMarkdownText pass through non-tables unchanged', () => {
  const inputs = [
    '',
    '普通文本消息，不含任何竖线或横线。',
    '使用 A | B 进行按位或运算，或者查看 https://example.com/a?x=1&y=2',
    '---\n标题下方分隔线，没有管道符\n---',
    'a | b | c\n只是普通带管道的行，下面不是分隔行',
    '| 列1 | 列2 |\n| --- | 不合法分隔 |\n| 1 | 2 |',
  ];
  for (const input of inputs) {
    assert.equal(formatDiscordMarkdownText(input), input);
  }
  assert.equal(hasPotentialMarkdownTable('plain message'), false);
  assert.equal(hasPotentialMarkdownTable('x | y\nnot sep'), false);
});

test('fenced code blocks stay untouched while escaped pipes, backtick pipes, links, empty cells, and zero values survive intact', () => {
  const input = [
    '前置说明：**完整保留**',
    '',
    '```markdown',
    '| 代码块表 | 状态 |',
    '| --- | --- |',
    '| 不应转换 | ok |',
    '```',
    '',
    '~~~',
    '| 波浪线围栏 | 也保留 |',
    '| --- | --- |',
    '| raw | table |',
    '~~~',
    '',
    '| 项目 | 用法\\|转义 | 数值 | 链接 |',
    '| :--- | :---: | ---: | --- |',
    '| 示例A | `x|y` | 0 | [查看](https://example.com/a) |',
    '| 示例B |  | 1,234.5 | 行1<br>行2 |',
    '',
    '后置正文原样保留。',
  ].join('\n');

  const out = formatDiscordMarkdownText(input);
  assert.ok(out.includes('```markdown\n| 代码块表 | 状态 |\n| --- | --- |\n| 不应转换 | ok |\n```'));
  assert.ok(out.includes('~~~\n| 波浪线围栏 | 也保留 |\n| --- | --- |\n| raw | table |\n~~~'));
  assert.ok(out.includes('前置说明：**完整保留**'));
  assert.ok(out.includes('后置正文原样保留。'));
  assert.ok(out.includes('**1. 项目：示例A**'));
  assert.ok(out.includes('・**用法|转义**：`x|y`'));
  assert.ok(out.includes('・**数值**：0'));
  assert.ok(out.includes('・**链接**：[查看](https://example.com/a)'));
  assert.ok(out.includes('・**用法|转义**：（空）'));
  assert.ok(out.includes('・**数值**：1,234.5'));
  assert.ok(out.includes('・**链接**：行1 / 行2'));
  assert.equal(/@/.test(out), false);

  assert.deepEqual(splitMarkdownTableRow('| a \\| b | `c|d` | 0 | |'), ['a | b', '`c|d`', '0', '']);
});

test('isComplexTable separates simple vs complex tables cleanly', () => {
  const simpleSegs = parseMarkdownDocumentSegments('| 名称 | 状态 |\n| --- | --- |\n| 服务A | 正常 |\n| 服务B | 降级 |');
  assert.equal(simpleSegs.length, 1);
  assert.equal(isComplexTable(simpleSegs[0].table), false);

  const wideSegs = parseMarkdownDocumentSegments('| 列1 | 列2 | 列3 | 列4 |\n| --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 |');
  assert.equal(isComplexTable(wideSegs[0].table), true);

  const tallRows = Array.from({ length: 9 }, (_, i) => `| 项${i + 1} | ${i} |`).join('\n');
  const tallSegs = parseMarkdownDocumentSegments(`| 名称 | 值 |\n| --- | --- |\n${tallRows}`);
  assert.equal(isComplexTable(tallSegs[0].table), true);
});

test('formatDiscordOutbound renders local Chinese PNG preview for complex tables and falls back cleanly without leaks on failure/limits', async () => {
  const complexMd = [
    '| 模块 | 状态 | 耗时(ms) | 备注说明 |',
    '| --- | --- | ---: | --- |',
    '| 路由网关 | 正常 | 12 | 中文表格渲染测试 100% |',
    '| 语音降级 | 就绪 | 0 | 无网络本地出图 |',
  ].join('\n');

  const okRes = await formatDiscordOutbound(complexMd, { renderImages: true, timeoutMs: 3000 });
  try {
    assert.equal(okRes.changed, true);
    assert.equal(okRes.tableCount, 1);
    assert.equal(okRes.complexCount, 1);
    if (fs.existsSync('/opt/homebrew/bin/magick') || fs.existsSync('/usr/local/bin/magick')) {
      assert.equal(okRes.imagePaths.length, 1);
      const buf = fs.readFileSync(okRes.imagePaths[0]);
      assert.deepEqual(buf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      assert.match(okRes.text, /表格预览图已附/);
    }
    assert.match(okRes.text, /路由网关/);
    assert.match(okRes.text, /・\*\*耗时\(ms\)\*\*：0/);
  } finally {
    okRes.cleanup();
  }
  for (const p of okRes.imagePaths) {
    assert.equal(fs.existsSync(p), false);
  }

  // Fallback cases: missing binary, timeout=1ms, maxRows exceeded, maxPngBytes exceeded
  for (const opts of [
    { magickBin: null },
    { magickBin: '/nonexistent/magick-bin' },
    { fontPath: '/nonexistent/font.ttc' },
    { timeoutMs: 1 },
    { maxRows: 1 },
    { maxCols: 2 },
    { maxPngBytes: 100 },
  ]) {
    const fb = await formatDiscordOutbound(complexMd, { renderImages: true, ...opts });
    try {
      assert.equal(fb.imagePaths.length, 0);
      assert.ok(fb.fallbackReasons.length >= 1);
      assert.doesNotMatch(fb.text, /表格预览图已附/);
      assert.match(fb.text, /路由网关/);
      assert.match(fb.text, /无网络本地出图/);
    } finally {
      fb.cleanup();
    }
  }
});

test('DiscordChannelAdapter.send preserves replyTo, attachments, buttons, and >4000 embed text while formatting tables and cleaning PNGs', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, contentType: req.headers['content-type'] || '', rawBody });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: String(1000 + requests.length) }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const apiBase = `http://127.0.0.1:${server.address().port}`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-discord-tbl-send-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const userFile = path.join(tmpDir, 'report.txt');
  fs.writeFileSync(userFile, 'user-attachment');

  process.env.RELAY_TBL_TEST_TOKEN = 'mock-tok';
  t.after(() => { delete process.env.RELAY_TBL_TEST_TOKEN; });

  const config = {
    channels: {
      discord: {
        bindings: [{ agent: 'worker', channel_id: 'ch-1', bot_token_ref: 'env:RELAY_TBL_TEST_TOKEN' }],
      },
    },
  };
  const adapter = new DiscordChannelAdapter();

  const plainBody = [
    '汇总如下：',
    '| 列1 | 列2 | 列3 | 列4 |',
    '| --- | --- | --- | --- |',
    '| 行甲 | 状态正常 | 99 | 详情说明 |',
  ].join('\n');

  const buttons = [{ type: 1, components: [{ type: 2, style: 1, label: '🔧 检查', custom_id: 'relay:alert:inspect:worker' }] }];
  const res1 = await adapter.send({
    config,
    agent: 'worker',
    channelId: 'ch-1',
    body: plainBody,
    replyTo: 'msg-orig-1',
    plain: true,
    attachments: [userFile],
    components: buttons,
    apiBase,
  });
  assert.equal(res1.ok, true);
  assert.equal(requests.length, 1);
  assert.match(requests[0].contentType, /multipart\/form-data/);
  assert.match(requests[0].rawBody, /report\.txt/);
  assert.match(requests[0].rawBody, /msg-orig-1/);
  assert.match(requests[0].rawBody, /relay:alert:inspect:worker/);
  assert.match(requests[0].rawBody, /行甲/);

  // Long embed (> 3900 chars after table expansion) must NOT truncate
  requests.length = 0;
  const manyRows = Array.from({ length: 45 }, (_, i) => `| 第${i + 1}条超长项目记录用于测试超限不断裂 | 值-${i + 1}-abcdefghijklmnopqrstuvwxyz-0123456789 |`).join('\n');
  const longBody = `前导概要\n\n| 字段名 | 明细数值内容 |\n| --- | --- |\n${manyRows}\n\n尾注MARKER_END_999`;
  const res2 = await adapter.send({
    config: {
      channels: {
        discord: {
          bindings: [{ agent: 'worker', channel_id: 'ch-1', bot_token_ref: 'env:RELAY_TBL_TEST_TOKEN' }],
          table_format: { render_images: false },
        },
      },
    },
    agent: 'worker',
    channelId: 'ch-1',
    body: longBody,
    plain: false,
    title: '长表卡片',
    components: buttons,
    apiBase,
  });
  assert.equal(res2.ok, true);
  assert.ok(res2.msg_ids.length >= 2);
  const combinedText = requests.map((r) => r.rawBody).join('\n');
  assert.match(combinedText, /前导概要/);
  assert.match(combinedText, /第45条超长项目记录/);
  assert.match(combinedText, /MARKER_END_999/);
  const lastReq = JSON.parse(requests.at(-1).rawBody);
  assert.deepEqual(lastReq.components, buttons);
});

test('scripts/discord-format-stdin.mjs streams pure vertical text with zero PNG overhead and passes through non-tables', async () => {
  const scriptPath = path.resolve('scripts/discord-format-stdin.mjs');
  const runCli = (stdinText) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [scriptPath], { encoding: 'utf8', timeout: 5000 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    child.stdin.end(stdinText);
  });

  const plain = '无表格普通提醒：一切正常。\n第二行 `code|pipe`';
  const rPlain = await runCli(plain);
  assert.equal(rPlain.stdout, plain);
  assert.equal(rPlain.stderr, '');

  const tableInput = '清单：\n| 名称 | 列2 | 列3 | 列4 |\n| --- | --- | --- | --- |\n| 任务1 | OK | 0 | 测试 |';
  const rTable = await runCli(tableInput);
  assert.equal(rTable.stderr, '');
  assert.match(rTable.stdout, /^\*\*1\. 名称：任务1\*\*$/m);
  assert.match(rTable.stdout, /・\*\*列3\*\*：0/);
  assert.doesNotMatch(rTable.stdout, /表格预览图已附/);
});

test('formatDiscordOutbound enforces per-message total budget, maxRenderAttempts, and fast unavailable short-circuit', async t => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-tbl-cap-'));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));

  const failCountFile = path.join(binDir, 'fail-count.txt');
  const failMagick = path.join(binDir, 'fail-magick');
  fs.writeFileSync(failMagick, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(failCountFile)}, '1\\n');
process.exit(1);
`, { mode: 0o755 });

  const slowCountFile = path.join(binDir, 'slow-count.txt');
  const slowMagick = path.join(binDir, 'slow-magick');
  fs.writeFileSync(slowMagick, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(slowCountFile)}, '1\\n');
setTimeout(() => process.exit(1), 500);
`, { mode: 0o755 });

  const multiComplex = Array.from({ length: 4 }, (_, i) => [
    `段落 ${i + 1}`,
    `| 模块${i + 1} | 列2 | 列3 | 列4 |`,
    '| --- | --- | --- | --- |',
    `| 条目${i + 1} | A | B | C |`,
  ].join('\n')).join('\n\n');

  // 1. maxRenderAttempts=2 limits spawns to 2 across 4 failing complex tables
  const failRes = await formatDiscordOutbound(multiComplex, {
    renderImages: true,
    maxImages: 4,
    maxRenderAttempts: 2,
    magickBin: failMagick,
  });
  failRes.cleanup();
  assert.equal(failRes.complexCount, 4);
  assert.equal(failRes.renderAttempts, 2);
  assert.equal(fs.readFileSync(failCountFile, 'utf8').trim().split('\n').length, 2);
  assert.equal(failRes.imagePaths.length, 0);
  assert.ok(failRes.fallbackReasons.includes('max_attempts_exceeded'));
  for (let i = 1; i <= 4; i++) assert.match(failRes.text, new RegExp(`条目${i}`));

  // 2. totalTimeoutMs=140 stops further attempts cleanly once cumulative budget runs out
  const t0 = performance.now();
  const slowRes = await formatDiscordOutbound(multiComplex, {
    renderImages: true,
    maxImages: 4,
    maxRenderAttempts: 4,
    timeoutMs: 120,
    totalTimeoutMs: 140,
    magickBin: slowMagick,
  });
  const elapsedMs = performance.now() - t0;
  slowRes.cleanup();
  assert.ok(slowRes.renderAttempts <= 2);
  assert.ok(elapsedMs < 350, `expected bounded fallback under 350ms, got ${elapsedMs}ms`);
  assert.ok(slowRes.fallbackReasons.includes('total_budget_exceeded'));
  for (let i = 1; i <= 4; i++) assert.match(slowRes.text, new RegExp(`条目${i}`));

  // 3. Unavailable renderer short-circuits remaining tables without repeated probes
  const unavailRes = await formatDiscordOutbound(multiComplex, {
    renderImages: true,
    maxImages: 4,
    maxRenderAttempts: 4,
    magickBin: null,
  });
  unavailRes.cleanup();
  assert.equal(unavailRes.renderAttempts, 1);
  assert.deepEqual(unavailRes.fallbackReasons, Array(4).fill('renderer_unavailable'));
});
