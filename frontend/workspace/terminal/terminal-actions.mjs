import {t} from '../../components/i18n.mjs';
import {pasteIssue, terminalMatches} from './terminal-core.mjs';

const $ = id => document.getElementById(id);

export function terminalActions({current, notify}) {
  const search = $('terminal-search');
  const query = $('find-text');
  const paste = $('terminal-paste');
  const editor = $('paste-text');
  let index = -1;
  let pasteOwner = null;

  function find(step = 0) {
    const term = current()?.term;
    if (!term) return;
    const matches = terminalMatches(term.buffer.active,term.cols,query.value);
    const count = matches.length;
    index = !count ? -1 : step ? (index + step + count) % count : count - 1;
    $('find-count').textContent = query.value ? (index + 1) + ' / ' + count + (count === 4000 ? '+' : '') : '';
    $('find-next').disabled = $('find-previous').disabled = !count;
    term.clearSelection();
    const match = matches[index];
    if (match) {
      term.scrollToLine(Math.max(0,match.row - Math.floor(term.rows / 2)));
      term.select(match.col,match.row,match.length);
    }
  }
  function setSearch(open) {
    search.hidden = !open;
    $('terminal-find').setAttribute('aria-expanded', String(open));
    if (open) {
      query.focus();
      query.select();
      find();
    } else {
      query.value = '';
      current()?.term.focus();
    }
  }
  query.oninput = () => find();
  query.onkeydown = event => {
    if (event.isComposing || !['Enter','Escape'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Escape') setSearch(false);
    else find(event.shiftKey ? -1 : 1);
  };
  $('terminal-find').onclick = () => setSearch(search.hidden);
  $('find-previous').onclick = () => { find(-1); query.focus(); };
  $('find-next').onclick = () => { find(1); query.focus(); };
  $('find-close').onclick = () => setSearch(false);

  async function copy(text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notify('已复制');
    } catch {
      notify('复制失败，请手动选择内容。');
    }
  }
  $('copy-location').onclick = () => copy($('target').textContent);
  $('copy-terminal').onclick = () => copy(current()?.term.getSelection());
  $('clear-terminal').onclick = () => {
    const term = current()?.term;
    if (!term) return;
    if (!search.hidden) setSearch(false);
    term.clearSelection();
    term.clear();
    term.focus();
  };

  function review() {
    const issue = pasteIssue(editor.value);
    const trailing = /\n$/.test(editor.value);
    $('paste-warning').textContent = t(issue || (trailing ? '末尾有换行，可能直接执行最后一行。' :
      editor.value.includes('\n') ? '多行文本可能会立即执行命令。' : ''));
    $('paste-warning').toggleAttribute('data-error', Boolean(issue));
    $('paste-trim').hidden = !trailing;
    $('paste-confirm').disabled = Boolean(issue);
  }
  function preview(channel, value) {
    if (!channel || current() !== channel || channel.phase !== 'connected' ||
        document.querySelector('dialog[open]')) return;
    const error = pasteIssue(value);
    if (error) return notify(error);
    pasteOwner = channel;
    notify('');
    editor.value = value;
    $('paste-location').textContent = $('target').title;
    review();
    paste.showModal();
    editor.setSelectionRange(0,0);
    editor.scrollTop = 0;
  }

  // Capture the native event before xterm can forward it directly to the PTY.
  const panes = $('terminal-panes');
  panes.addEventListener('paste', event => {
    event.preventDefault();
    event.stopImmediatePropagation();
    preview(current(), event.clipboardData?.getData('text/plain'));
  }, true);
  panes.addEventListener('beforeinput', event => {
    if (!event.inputType?.startsWith('insertFromPaste')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    preview(current(),event.dataTransfer?.getData('text/plain') || event.data);
  }, true);
  for (const type of ['drop','dragover']) panes.addEventListener(type, event => event.preventDefault());
  $('paste-terminal').onclick = async () => {
    const owner = current();
    try {
      preview(owner, await navigator.clipboard.readText());
    } catch {
      if (owner === current()) notify('请使用系统粘贴快捷键。');
    }
  };
  editor.oninput = review;
  $('paste-trim').onclick = () => {
    editor.value = editor.value.replace(/\n+$/, '');
    review();
    editor.focus();
  };
  $('paste-cancel').onclick = () => paste.close();
  $('paste-confirm').onclick = () => {
    if (paste.open && pasteOwner && current() === pasteOwner &&
        pasteOwner.phase === 'connected' && !pasteIssue(editor.value)) {
      pasteOwner.term.paste(editor.value);
    }
    paste.close();
  };
  paste.onclose = () => {
    editor.value = '';
    if (current() === pasteOwner) current()?.term.focus();
    pasteOwner = null;
  };

  return {
    reset() {
      if (paste.open) paste.close();
      if (!search.hidden) setSearch(false);
    },
    find() { setSearch(true); },
  };
}
