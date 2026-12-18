import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SEPARATOR_LINE_RE = /^[ \t]*\|?[ \t]*:?-{3,}:?(?:[ \t]*\|[ \t]*:?-{3,}:?)*[ \t]*\|?[ \t]*\r?$/;
const HAS_SEPARATOR_LINE_RE = /^[ \t]*\|?[ \t]*:?-{3,}:?(?:[ \t]*\|[ \t]*:?-{3,}:?)*[ \t]*\|?[ \t]*\r?$/m;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_MAX_PNG_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_COLS = 10;
const DEFAULT_MAX_ROWS = 35;
const DEFAULT_MAX_IMAGES = 2;
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_TOTAL_TIMEOUT_MS = 3000;
const MAX_CANVAS_WIDTH = 1400;
const MAX_CANVAS_HEIGHT = 2600;

const MAGICK_CANDIDATES = [
  '/opt/homebrew/bin/magick',
  '/usr/local/bin/magick',
  '/usr/bin/magick',
];

const CHINESE_FONT_CANDIDATES = [
  '/System/Library/Fonts/Hiragino Sans GB.ttc',
  '/System/Library/Fonts/STHeiti Medium.ttc',
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/Supplemental/Songti.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
];

export function hasPotentialMarkdownTable(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (!s || !s.includes('|') || !s.includes('-')) return false;
  return HAS_SEPARATOR_LINE_RE.test(s);
}

function unescapeCellPipes(cell) {
  return String(cell || '').replace(/\\\|/g, '|').trim();
}

export function splitMarkdownTableRow(line) {
  let raw = String(line ?? '').trim();
  if (!raw.includes('|')) return [];

  if (raw.startsWith('|')) {
    raw = raw.slice(1);
  }
  if (raw.endsWith('|')) {
    let slashes = 0;
    for (let idx = raw.length - 2; idx >= 0 && raw[idx] === '\\'; idx--) slashes += 1;
    if (slashes % 2 === 0) raw = raw.slice(0, -1);
  }

  const cells = [];
  let current = '';
  let i = 0;
  let codeFenceLen = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\\' && codeFenceLen === 0 && i + 1 < raw.length) {
      current += ch + raw[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (i + run < raw.length && raw[i + run] === '`') run += 1;
      if (codeFenceLen === 0) {
        const rest = raw.slice(i + run);
        const closeMarker = '`'.repeat(run);
        if (rest.includes(closeMarker)) {
          codeFenceLen = run;
        }
      } else if (run === codeFenceLen) {
        codeFenceLen = 0;
      }
      current += raw.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === '|' && codeFenceLen === 0) {
      cells.push(unescapeCellPipes(current));
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(unescapeCellPipes(current));
  return cells;
}

function parseSeparatorCells(line) {
  const s = String(line ?? '').trim();
  if (!s.includes('|') || !SEPARATOR_LINE_RE.test(s)) return null;
  const cells = splitMarkdownTableRow(s);
  if (cells.length === 0 || !cells.every((c) => /^:?-{3,}:?$/.test(c))) return null;
  return cells;
}

function hasUnescapedPipe(line) {
  const s = String(line ?? '');
  let backslashes = 0;
  let inCodeLen = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && inCodeLen === 0) {
      backslashes += 1;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (i + run < s.length && s[i + run] === '`') run += 1;
      if (inCodeLen === 0 && s.slice(i + run).includes('`'.repeat(run))) inCodeLen = run;
      else if (run === inCodeLen) inCodeLen = 0;
      i += run - 1;
      backslashes = 0;
      continue;
    }
    if (ch === '|' && inCodeLen === 0 && backslashes % 2 === 0) return true;
    backslashes = 0;
  }
  return false;
}

function visualWidth(str) {
  let w = 0;
  for (const ch of String(str || '')) {
    const code = ch.codePointAt(0) || 0;
    w += code > 0xff ? 2 : 1;
  }
  return w;
}

function normalizeCellText(cell) {
  return String(cell ?? '').replace(/<br\s*\/?>/gi, ' / ').trim();
}

export function isComplexTable(table) {
  if (!table || !Array.isArray(table.headers) || !Array.isArray(table.rows)) return false;
  const cols = table.headers.length;
  const rows = table.rows.length;
  if (cols >= 4 || rows > 8 || cols * rows > 24) return true;
  let maxCell = 0;
  for (const h of table.headers) maxCell = Math.max(maxCell, visualWidth(h));
  for (const row of table.rows) {
    for (const cell of row) maxCell = Math.max(maxCell, visualWidth(cell));
  }
  return maxCell > 44;
}

export function formatTableAsVerticalList(table, { withPreviewCaption = false } = {}) {
  const headers = table.headers.map((h, idx) => normalizeCellText(h) || `列 ${idx + 1}`);
  const colCount = headers.length;
  const out = [];
  if (withPreviewCaption) {
    out.push('📊 **表格预览图已附（以下为完整无损内容）**');
  }
  table.rows.forEach((row, rIdx) => {
    const firstHeader = headers[0];
    const firstVal = normalizeCellText(row[0]);
    const rowLines = [];
    if (firstVal !== '') {
      rowLines.push(`**${rIdx + 1}. ${firstHeader}：${firstVal}**`);
    } else {
      rowLines.push(`**第 ${rIdx + 1} 行**`);
      rowLines.push(`・**${firstHeader}**：（空）`);
    }
    const maxCols = Math.max(colCount, row.length);
    for (let c = 1; c < maxCols; c++) {
      const h = headers[c] || `列 ${c + 1}`;
      const v = normalizeCellText(row[c]);
      rowLines.push(`・**${h}**：${v !== '' ? v : '（空）'}`);
    }
    out.push(rowLines.join('\n'));
  });
  return out.join('\n\n');
}

export function parseMarkdownDocumentSegments(text) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  if (!hasPotentialMarkdownTable(source)) {
    return [{ type: 'text', text: source }];
  }

  const lines = source.split('\n');
  const segments = [];
  let textBuf = [];
  let fence = null;
  let i = 0;

  const flushText = () => {
    if (textBuf.length > 0) {
      segments.push({ type: 'text', text: textBuf.join('\n') });
      textBuf = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const cleanLine = line.endsWith('\r') ? line.slice(0, -1) : line;

    if (fence) {
      textBuf.push(line);
      const closeMatch = cleanLine.match(/^[ ]{0,3}(`+|~+)[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.len) {
        fence = null;
      }
      i += 1;
      continue;
    }

    const openMatch = cleanLine.match(FENCE_OPEN_RE);
    if (openMatch) {
      fence = { char: openMatch[1][0], len: openMatch[1].length };
      textBuf.push(line);
      i += 1;
      continue;
    }

    if (i + 1 < lines.length && hasUnescapedPipe(cleanLine)) {
      const nextClean = lines[i + 1].endsWith('\r') ? lines[i + 1].slice(0, -1) : lines[i + 1];
      const sepCells = parseSeparatorCells(nextClean);
      if (sepCells) {
        const headerCells = splitMarkdownTableRow(cleanLine);
        if (headerCells.length === sepCells.length && headerCells.length >= 1) {
          let j = i + 2;
          const bodyRows = [];
          while (j < lines.length) {
            const rowLine = lines[j];
            const rowClean = rowLine.endsWith('\r') ? rowLine.slice(0, -1) : rowLine;
            if (!rowClean.trim()) break;
            if (FENCE_OPEN_RE.test(rowClean)) break;
            if (/^[ ]{0,3}(?:#{1,6}(?:\s|$)|>)/.test(rowClean)) break;
            if (!hasUnescapedPipe(rowClean)) break;
            const cells = splitMarkdownTableRow(rowClean);
            if (!cells.length) break;
            const padded = [...cells];
            while (padded.length < headerCells.length) padded.push('');
            bodyRows.push(padded);
            j += 1;
          }
          if (bodyRows.length >= 1) {
            flushText();
            const table = {
              headers: headerCells,
              rows: bodyRows,
              raw: lines.slice(i, j).join('\n'),
            };
            segments.push({ type: 'table', table });
            i = j;
            continue;
          }
        }
      }
    }

    textBuf.push(line);
    i += 1;
  }

  flushText();
  return segments;
}

export function formatDiscordMarkdownText(text) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  if (!hasPotentialMarkdownTable(source)) return source;
  const segments = parseMarkdownDocumentSegments(source);
  if (!segments.some((s) => s.type === 'table')) return source;
  return segments
    .map((seg) => (seg.type === 'table' ? formatTableAsVerticalList(seg.table) : seg.text))
    .join('\n');
}

function resolveExecutable(explicit, candidates, fallbackCmd = '') {
  if (explicit === null) return '';
  if (typeof explicit === 'string' && explicit.length > 0) {
    try {
      fs.accessSync(explicit, fs.constants.X_OK);
      return fs.statSync(explicit).isFile() ? explicit : '';
    } catch {
      return '';
    }
  }
  for (const item of candidates) {
    try {
      fs.accessSync(item, fs.constants.X_OK);
      if (fs.statSync(item).isFile()) return item;
    } catch {}
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (fallbackCmd) {
    for (const dir of pathDirs) {
      const full = path.join(dir, fallbackCmd);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return '';
}

function resolveChineseFont(explicitFont) {
  if (explicitFont === null) return '';
  if (typeof explicitFont === 'string' && explicitFont.length > 0) {
    try { return fs.statSync(explicitFont).isFile() ? explicitFont : ''; } catch { return ''; }
  }
  for (const fontPath of CHINESE_FONT_CANDIDATES) {
    try {
      if (fs.statSync(fontPath).isFile()) return fontPath;
    } catch {}
  }
  return '';
}

function cleanPngCellText(cell) {
  let s = String(cell ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1');
  return s.trim();
}

function wrapVisualLines(rawText, maxUnits, maxLines = 4) {
  const clean = cleanPngCellText(rawText);
  if (!clean) return ['—'];
  const out = [];
  for (const para of clean.split('\n')) {
    let line = '';
    let w = 0;
    for (const ch of para) {
      const cw = (ch.codePointAt(0) || 0) > 0xff ? 2 : 1;
      if (w + cw > maxUnits && line) {
        out.push(line);
        line = ch;
        w = cw;
        if (out.length >= maxLines) break;
      } else {
        line += ch;
        w += cw;
      }
    }
    if (line && out.length < maxLines) out.push(line);
    if (out.length >= maxLines) break;
  }
  if (out.length === maxLines && clean.length > out.join('').length) {
    const last = out[maxLines - 1];
    out[maxLines - 1] = last.slice(0, Math.max(1, last.length - 1)) + '…';
  }
  return out.length ? out : ['—'];
}

function escapeMvgText(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

function runExecFile(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export async function renderTablePng(table, {
  outDir,
  index = 1,
  magickBin = '',
  fontPath = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxCols = DEFAULT_MAX_COLS,
  maxRows = DEFAULT_MAX_ROWS,
  maxPngBytes = DEFAULT_MAX_PNG_BYTES,
} = {}) {
  if (!table?.headers?.length || !table?.rows?.length) return { ok: false, reason: 'empty_table' };
  const cols = table.headers.length;
  const rows = table.rows.length;
  if (cols > maxCols) return { ok: false, reason: 'too_many_cols' };
  if (rows > maxRows) return { ok: false, reason: 'too_many_rows' };

  const bin = resolveExecutable(magickBin, MAGICK_CANDIDATES, magickBin === null ? '' : 'magick');
  if (!bin) return { ok: false, reason: 'renderer_unavailable' };
  const font = resolveChineseFont(fontPath);
  if (!font) return { ok: false, reason: 'font_unavailable' };

  const padX = 16;
  const cellPadX = 14;
  const lineHeight = 26;
  const cellPadY = 12;

  const colDesiredUnits = Array.from({ length: cols }, (_, c) => {
    let maxU = Math.max(4, visualWidth(cleanPngCellText(table.headers[c])));
    for (const row of table.rows) {
      maxU = Math.max(maxU, visualWidth(cleanPngCellText(row[c] ?? '')));
    }
    return Math.min(34, Math.max(6, maxU + 2));
  });

  const availWidth = MAX_CANVAS_WIDTH - padX * 2;
  const rawWidths = colDesiredUnits.map((u) => Math.max(96, Math.round(u * 10.5 + cellPadX * 2)));
  const rawTotal = rawWidths.reduce((a, b) => a + b, 0);
  const colWidths = rawTotal > availWidth
    ? rawWidths.map((w) => Math.max(84, Math.floor((w / rawTotal) * availWidth)))
    : rawWidths;
  const tableWidth = colWidths.reduce((a, b) => a + b, 0);
  const canvasWidth = Math.min(MAX_CANVAS_WIDTH, tableWidth + padX * 2);

  const colMaxUnits = colWidths.map((w) => Math.max(6, Math.floor((w - cellPadX * 2) / 10)));
  const headerWrapped = table.headers.map((h, c) => wrapVisualLines(h || `列 ${c + 1}`, colMaxUnits[c], 3));
  const bodyWrapped = table.rows.map((r) =>
    Array.from({ length: cols }, (_, c) => wrapVisualLines(r[c] ?? '', colMaxUnits[c], 4))
  );

  const headerLines = Math.max(1, ...headerWrapped.map((l) => l.length));
  const headerHeight = headerLines * lineHeight + cellPadY * 2;
  const rowHeights = bodyWrapped.map((cells) => Math.max(1, ...cells.map((l) => l.length)) * lineHeight + cellPadY * 2);
  const tableHeight = headerHeight + rowHeights.reduce((a, b) => a + b, 0);
  const canvasHeight = tableHeight + padX * 2;

  if (canvasHeight > MAX_CANVAS_HEIGHT) {
    return { ok: false, reason: 'canvas_too_tall' };
  }

  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const mvgPath = path.join(outDir, `table-${index}.mvg`);
  const pngPath = path.join(outDir, `table-${index}.png`);

  const cmds = [];
  const x0 = padX;
  let y = padX;

  // Header background
  cmds.push(`fill "#eef2ff" stroke "#cbd5e1" rectangle ${x0},${y} ${x0 + tableWidth},${y + headerHeight}`);
  cmds.push(`stroke "none" font "${escapeMvgText(font)}" font-size 18 fill "#0f172a"`);
  let cx = x0;
  for (let c = 0; c < cols; c++) {
    headerWrapped[c].forEach((ln, li) => {
      const baseline = y + cellPadY + 18 + li * lineHeight;
      cmds.push(`text ${cx + cellPadX},${baseline} "${escapeMvgText(ln)}"`);
    });
    cx += colWidths[c];
  }
  y += headerHeight;

  // Body rows
  for (let r = 0; r < bodyWrapped.length; r++) {
    const rh = rowHeights[r];
    const bg = r % 2 === 0 ? '#ffffff' : '#f8fafc';
    cmds.push(`fill "${bg}" stroke "#e2e8f0" rectangle ${x0},${y} ${x0 + tableWidth},${y + rh}`);
    cmds.push(`stroke "none" font "${escapeMvgText(font)}" font-size 17 fill "#1e293b"`);
    let rx = x0;
    for (let c = 0; c < cols; c++) {
      bodyWrapped[r][c].forEach((ln, li) => {
        const baseline = y + cellPadY + 18 + li * lineHeight;
        cmds.push(`text ${rx + cellPadX},${baseline} "${escapeMvgText(ln)}"`);
      });
      rx += colWidths[c];
    }
    y += rh;
  }

  // Vertical dividers
  cmds.push('stroke "#e2e8f0" fill "none"');
  let vx = x0;
  for (let c = 1; c < cols; c++) {
    vx += colWidths[c - 1];
    cmds.push(`line ${vx},${padX} ${vx},${padX + tableHeight}`);
  }

  fs.writeFileSync(mvgPath, cmds.join('\n') + '\n', { mode: 0o600 });
  try {
    await runExecFile(bin, ['-size', `${canvasWidth}x${canvasHeight}`, 'xc:#ffffff', '-draw', `@${mvgPath}`, pngPath], timeoutMs);
    const stat = fs.statSync(pngPath);
    if (!stat.isFile() || stat.size < 16 || stat.size > maxPngBytes) {
      try { fs.unlinkSync(pngPath); } catch {}
      return { ok: false, reason: stat.size > maxPngBytes ? 'png_too_large' : 'png_invalid' };
    }
    const fd = fs.openSync(pngPath, 'r');
    const hdr = Buffer.alloc(8);
    try { fs.readSync(fd, hdr, 0, 8, 0); } finally { fs.closeSync(fd); }
    if (!hdr.equals(PNG_MAGIC)) {
      try { fs.unlinkSync(pngPath); } catch {}
      return { ok: false, reason: 'png_magic_mismatch' };
    }
    return { ok: true, pngPath, bytes: stat.size, width: canvasWidth, height: canvasHeight };
  } catch (err) {
    try { fs.unlinkSync(pngPath); } catch {}
    return { ok: false, reason: err?.killed ? 'render_timeout' : 'render_failed' };
  } finally {
    try { fs.unlinkSync(mvgPath); } catch {}
  }
}

export async function formatDiscordOutbound(text, {
  renderImages = false,
  maxImages = DEFAULT_MAX_IMAGES,
  maxCols = DEFAULT_MAX_COLS,
  maxRows = DEFAULT_MAX_ROWS,
  maxPngBytes = DEFAULT_MAX_PNG_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  totalTimeoutMs,
  maxRenderAttempts,
  magickBin = '',
  fontPath = '',
} = {}) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const noop = {
    text: source,
    changed: false,
    tableCount: 0,
    complexCount: 0,
    renderAttempts: 0,
    imagePaths: [],
    fallbackReasons: [],
    cleanup: () => {},
  };
  if (!hasPotentialMarkdownTable(source)) return noop;

  const segments = parseMarkdownDocumentSegments(source);
  const tables = segments.filter((s) => s.type === 'table');
  if (!tables.length) return noop;

  const effectiveTotalBudgetMs = totalTimeoutMs !== undefined
    ? Math.max(1, Number(totalTimeoutMs) || 1)
    : Math.max(DEFAULT_TOTAL_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
  const effectiveMaxAttempts = maxRenderAttempts !== undefined
    ? Math.max(0, Number(maxRenderAttempts) || 0)
    : Math.max(0, Number(maxImages) || 0);

  let workDir = '';
  const imagePaths = [];
  const fallbackReasons = [];
  let complexCount = 0;
  let renderAttempts = 0;
  let renderStartMs = 0;
  let rendererUnavailable = false;

  const cleanup = () => {
    for (const p of imagePaths) {
      try { fs.unlinkSync(p); } catch {}
    }
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
  };

  try {
    const renderedChunks = [];
    let tableIdx = 0;
    for (const seg of segments) {
      if (seg.type !== 'table') {
        renderedChunks.push(seg.text);
        continue;
      }
      tableIdx += 1;
      const complex = isComplexTable(seg.table);
      if (complex) complexCount += 1;
      let withPreviewCaption = false;
      if (complex && renderImages && imagePaths.length < maxImages) {
        if (rendererUnavailable) {
          fallbackReasons.push('renderer_unavailable');
        } else if (renderAttempts >= effectiveMaxAttempts) {
          fallbackReasons.push('max_attempts_exceeded');
        } else {
          if (renderStartMs === 0) renderStartMs = Date.now();
          const remainingBudget = effectiveTotalBudgetMs - (Date.now() - renderStartMs);
          if (remainingBudget < 50) {
            fallbackReasons.push('total_budget_exceeded');
          } else {
            renderAttempts += 1;
            if (!workDir) workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-relay-tbl-'));
            const imgRes = await renderTablePng(seg.table, {
              outDir: workDir,
              index: tableIdx,
              magickBin,
              fontPath,
              timeoutMs: Math.min(timeoutMs, remainingBudget),
              maxCols,
              maxRows,
              maxPngBytes,
            });
            if (imgRes.ok && imgRes.pngPath) {
              imagePaths.push(imgRes.pngPath);
              withPreviewCaption = true;
            } else if (imgRes.reason) {
              fallbackReasons.push(imgRes.reason);
              if (imgRes.reason === 'renderer_unavailable' || imgRes.reason === 'font_unavailable') {
                rendererUnavailable = true;
              }
            }
          }
        }
      }
      renderedChunks.push(formatTableAsVerticalList(seg.table, { withPreviewCaption }));
    }

    return {
      text: renderedChunks.join('\n'),
      changed: true,
      tableCount: tables.length,
      complexCount,
      renderAttempts,
      imagePaths,
      fallbackReasons,
      cleanup,
    };
  } catch {
    cleanup();
    return {
      text: formatDiscordMarkdownText(source),
      changed: true,
      tableCount: tables.length,
      complexCount,
      renderAttempts,
      imagePaths: [],
      fallbackReasons: ['unexpected_error'],
      cleanup: () => {},
    };
  }
}
