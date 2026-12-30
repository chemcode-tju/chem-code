// Links only suggest a destination. The terminal validates it against the
// current server-provided list and waits for a separate Connect action.
export function terminalURL({sessionId, host, directory, queue} = {}) {
  const path = sessionId ? '/terminal/' + encodeURIComponent(sessionId) : '/terminal';
  if (!host || host === 'local') return path;
  const query = new URLSearchParams({host});
  if (sessionId && directory) query.set('directory',directory);
  if (!sessionId && queue) query.set('queue',queue);
  return path + '?' + query;
}

export function chatTerminal(sessionId, selection) {
  const {host_id, directory, monitor_host} = selection || {};
  const remote = host_id && host_id !== 'local';
  return terminalURL({sessionId, host:remote ? host_id : monitor_host !== 'auto' ? monitor_host : null,
    directory:remote ? directory : null});
}

export function openTerminal(options) {
  const link = document.createElement('a');
  link.href = terminalURL(options);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.click();
}
