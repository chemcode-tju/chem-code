// One socket and one xterm instance per connected tab. Never reuse queued input
// or terminal parser state when a disconnected tab establishes a new PTY.
export function terminalStyle() {
  const root = getComputedStyle(document.documentElement);
  const body = getComputedStyle(document.body);
  const accent = root.getPropertyValue('--accent').trim();
  return {
    fontSize:parseInt(root.getPropertyValue('--terminal-font-size'), 10) || 14,
    fontFamily:root.getPropertyValue('--font-code').trim(),
    theme:{
      background:body.backgroundColor, foreground:body.color,
      cursor:accent, cursorAccent:body.backgroundColor,
      selectionBackground:accent, selectionForeground:root.getPropertyValue('--on-accent').trim(),
      selectionInactiveBackground:accent,
    },
  };
}

export class TerminalSession {
  constructor({container, endpoint, target, changed, notify}) {
    this.element = document.createElement('div');
    this.element.className = 'terminal-pane';
    container.append(this.element);
    this.url = new URL(endpoint,location.href);
    this.url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.url.search = new URLSearchParams({host:target.host, directory:target.directory});
    if (target.queue) this.url.searchParams.set('queue',target.queue);
    this.changed = changed;
    this.notify = notify;
    this.phase = 'connecting';
    this.error = '';
    this.term = new globalThis.Terminal({
      ...terminalStyle(), cursorBlink:true, disableStdin:true, scrollback:5000,
      minimumContrastRatio:4.5, lineHeight:1.16, linkHandler:{activate() {}},
    });
    this.fit = new globalThis.FitAddon.FitAddon();
    this.term.loadAddon(this.fit);
    this.term.open(this.element);
    this.term.onData(data => {
      if (new TextEncoder().encode(data).length > 65536) {
        this.notify('输入过长，请分段输入。');
        return;
      }
      this.send({type:'input', data});
    });
    this.term.onSelectionChange(() => this.changed('selection'));
    this.term.onResize(size => {
      this.send({type:'resize', ...size});
      this.changed('size');
    });
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(this.element);
    this.resize();
  }

  resize() {
    if (!this.element.clientWidth || !this.element.clientHeight) return;
    const size = this.fit.proposeDimensions();
    if (size && Number.isFinite(size.cols) && Number.isFinite(size.rows)) {
      this.term.resize(Math.min(1000,size.cols), Math.min(500,size.rows));
    }
  }

  send(message) {
    if (this.phase === 'connected' && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  connect() {
    let socket;
    try {
      socket = this.socket = new WebSocket(this.url);
    } catch {
      this.end('无法建立 SSH 连接，请检查服务器设置。');
      return;
    }
    socket.binaryType = 'arraybuffer';
    this.deadline = setTimeout(() => this.end('终端连接超时，请重试。'), 50000);
    socket.onmessage = ({data}) => {
      if (this.socket !== socket) return;
      if (typeof data !== 'string') {
        if (this.phase === 'connected') this.term.write(new Uint8Array(data));
        return;
      }
      let message;
      try { message = JSON.parse(data); } catch { /* Invalid protocol response. */ }
      if (message?.status !== 'connected' || this.phase !== 'connecting') {
        this.end(message?.error || '无法建立 SSH 连接，请检查服务器设置。');
        return;
      }
      clearTimeout(this.deadline);
      this.resize();
      this.phase = 'connected';
      this.term.options.disableStdin = false;
      this.send({type:'resize', cols:this.term.cols, rows:this.term.rows});
      this.changed('connected');
    };
    socket.onclose = event => {
      if (this.socket !== socket) return;
      this.end(this.phase === 'connecting' ? '无法建立 SSH 连接，请检查服务器设置。' :
        event.wasClean ? '' : '连接中断，请检查服务器后重新连接。');
    };
  }

  end(error = '') {
    clearTimeout(this.deadline);
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.term.options.disableStdin = true;
    this.phase = error ? 'failed' : 'disconnected';
    this.error = error;
    this.changed('end');
  }

  dispose() {
    this.changed = () => {};
    this.end();
    this.observer.disconnect();
    this.term.dispose();
    this.element.remove();
  }
}
