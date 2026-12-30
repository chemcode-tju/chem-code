// A URL may preselect an existing location but never supply a new one.
export function chooseTarget(targets, {host, directory, queue} = {}) {
  if (queue) return targets.find(item => item.host === host && item.queue === queue);
  if (directory) return targets.find(item => item.host === host && item.directory === directory);
  const choices = host ? targets.filter(item => item.host === host) : targets;
  return choices.find(item => item.kind === 'session') ||
    choices.find(item => item.kind === 'home' || item.directory === '~/') || choices[0];
}

export function pasteIssue(text) {
  if (!text) return '剪贴板中没有文本。';
  if (text.length > 32768 || new TextEncoder().encode(text).length > 32768) return '一次最多粘贴 32 KiB。';
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    return '粘贴内容包含控制字符。';
  }
  return '';
}

// xterm selections measure cells, not UTF-16 characters. Wide CJK cells,
// combining marks and terminal line wraps all need to keep their positions.
function offsets(line, cols, text) {
  if (!/[^\x20-\x7e]/.test(text)) return null;
  const positions = [];
  for (let column = 0; column < cols && positions.length < text.length; column++) {
    const cell = line.getCell(column);
    if (!cell || !cell.getWidth()) continue;
    const length = cell.getChars().length || 1;
    for (let part = 0; part < length; part++) positions.push(column);
  }
  return positions;
}

export function terminalMatches(buffer, cols, query, limit = 4000) {
  if (!query) return [];
  const escaped = query.replace(/[.*+?^$()|[\\\]{}]/g, '\\$&');
  const pattern = new RegExp(escaped, 'giu');
  const matches = [];
  let parts = [], text = '';
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const next = buffer.getLine(row + 1);
    const wrapped = next?.isWrapped;
    // xterm pads the last cell when a two-column glyph has to start
    // on the next line. A real typed space still has character code 32.
    const last = wrapped && next.getCell(0)?.getWidth() === 2 && line.getCell(cols - 1);
    const padded = last && last.getWidth() === 1 && last.getCode() === 0;
    const part = line.translateToString(!wrapped, 0, padded ? cols - 1 : cols);
    parts.push({row, line, part, start:text.length});
    text += part;
    if (wrapped) continue;
    let index = 0;
    function position(offset, end) {
      while (index + 1 < parts.length && parts[index + 1].start <= offset) index++;
      const segment = parts[index];
      const x = offset - segment.start;
      if (segment.map === undefined) segment.map = offsets(segment.line, cols, segment.part);
      const column = segment.map?.[x] ?? x;
      const width = end ? (segment.map ? segment.line.getCell(column)?.getWidth() || 1 : 1) : 0;
      return segment.row * cols + column + width;
    }
    for (const match of text.matchAll(pattern)) {
      const start = position(match.index, false);
      const finish = position(match.index + match[0].length - 1, true);
      matches.push({col:start % cols, row:Math.floor(start / cols), length:finish - start});
      if (matches.length >= limit) return matches;
    }
    parts = [];
    text = '';
  }
  return matches;
}
