// The browser serves only repository assets and intercepts every WebSocket.
// Nothing is sent to an actual SSH server, user clipboard or running desktop.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {terminalURL} from '../frontend/workspace/terminal/terminal-link.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');
const origin = 'https://chem-terminal.test';
const web = new URL('../frontend/',import.meta.url);
const screenshots = process.env.TERMINAL_BROWSER_SCREENSHOTS;
if (screenshots) mkdirSync(screenshots,{recursive:true});
const contentTypes = {css:'text/css',mjs:'application/javascript',js:'application/javascript',html:'text/html',svg:'image/svg+xml',woff2:'font/woff2'};
const sessionId = randomUUID();
const job = {host:'nd2',name:'nd2',directory:'/work/Cu(111)/H2O · 300 K/NEB/images/01',job_id:'51027_12',kind:'job'};
const targets = [
  {host:'nd2',name:'nd2',directory:'~/research/Cu-Water',kind:'session'},
  job,
  {host:'nd2',name:'nd2',directory:'/work/MLP/MACE/training/validation/restart/'+'cell_'.repeat(15),job_id:'51028',kind:'job'},
  {host:'nd2',name:'nd2',directory:'~/',kind:'home'},
  {host:'nd3',name:'nd3',directory:'~/',kind:'home'},
];
const sample = [
  '\x1b[1mJOBID       PARTITION   NAME                  STATE      TIME\x1b[0m',
  '51027_12    cpu-128     Cu111_H2O_NEB          RUNNING    02:38:17',
  '51028       gpu-a100    MACE_CuO               PENDING    00:00:00',
  '', 'Cu(111) · 界面水    E0 = -362.416273 eV', 'NEB · 界面水        Fmax = 0.0731 eV/Å',
  '', '\x1b[32mresearch@nd2\x1b[0m:~/Cu-Water $ ',
].join('\r\n');

const browser = await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});
async function verify(width,lang,theme) {
  const context = await browser.newContext({serviceWorkers:'block',locale:lang,colorScheme:theme,hasTouch:width===390,
    viewport:{width,height:width===390?844:width===768?940:820}});
  context.setDefaultTimeout(5500);
  const events = [], sockets = [], errors = [];
  let mode = 'normal';
  const page = await context.newPage();
  page.on('pageerror',error => { errors.push(error.message); console.error(error.message); });
  await page.addInitScript(({lang,theme,desktop}) => {
    localStorage.setItem('chemistry.language',lang);
    localStorage.setItem('chemistry.appearance',JSON.stringify({mode:theme,palette:'ocean',fontSize:18}));
    if (desktop) document.addEventListener('DOMContentLoaded',()=>{document.documentElement.dataset.desktop='macos';});
    window.terminalActivity = [];
    if (desktop) window.webkit = {messageHandlers:{chemDesktop:{postMessage:message=>{
      if (message.action === 'terminal-activity') window.terminalActivity.push(message.count);
    }}}};
    Object.defineProperty(navigator,'clipboard',{value:{
      writeText:async value => { window.copied=value; }, readText:async () => window.clip,
    }});
  },{lang,theme,desktop:width===768});
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (url.origin === origin && request.method() === 'GET') {
      if (['/api/hosting/terminal/targets','/api/hosting/sessions/'+sessionId+'/location'].includes(path)) {
        if (url.searchParams.get('queue')==='verified') return route.fulfill({json:{
          targets:[{...job,queue:'verified'},...targets.filter(item=>item.kind==='home')]
        }});
        if (url.searchParams.has('queue')) return route.fulfill({status:409,json:{}});
        if (mode==='error') return route.fulfill({status:403,json:{detail:'fixture'}});
        return route.fulfill({json:{targets:mode==='empty'?[]:targets.filter(row=>path.endsWith('location')||row.kind==='home')}});
      }
      const file = path.startsWith('/assets/') ? path.slice(8) :
        ['/terminal','/terminal/'+sessionId].includes(path) ? 'terminal.html' : '';
      if (file && /^[\w./-]+$/.test(file) && !file.includes('..') && !file.split('/').includes('archive') &&
          existsSync(new URL(file,web))) {
        return route.fulfill({body:readFileSync(new URL(file,web)),contentType:contentTypes[file.split('.').at(-1)]});
      }
    }
    errors.push(request.url());
    return route.abort();
  });
  await context.routeWebSocket('**/*', socket => {
    const url = new URL(socket.url());
    const id = sockets.length;
    if (url.host !== 'chem-terminal.test' || !['/api/hosting/terminal','/api/hosting/sessions/'+sessionId+'/terminal'].includes(url.pathname)) {
      errors.push(socket.url());
      return socket.close();
    }
    sockets.push({id,url,closed:false});
    socket.onClose(() => { sockets[id].closed=true; });
    socket.onMessage(message => events.push({id,...JSON.parse(message)}));
    if (mode === 'delay') return;
    if (mode === 'reject') return socket.send(JSON.stringify({error:'主机或目录已更改，请从工作区重新打开。'}));
    socket.send(JSON.stringify({status:'connected'}));
    const host = url.searchParams.get('host');
    const path = url.searchParams.get('directory');
    socket.send(Buffer.from(sample.replace('research@nd2','research@'+host).replace('~/Cu-Water',path)));
  });
  const el = selector => page.locator(selector).first();
  const click = selector => el(selector).click();
  const show = selector => el(selector).waitFor({state:'visible'});
  const hidden = selector => el(selector).waitFor({state:'hidden'});
  const typed = id => events.filter(e=>e.id===id&&e.type==='input').map(e=>e.data).join('');
  const sizes = id => events.filter(e=>e.id===id&&e.type==='resize');
  const until = async test => {
    for (let i=0;i<80;i++) {
      if (test()) return;
      await page.waitForTimeout(30);
    }
    assert.fail(String(test));
  };
  const screen = async name => {
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(90);
    if (screenshots) await page.screenshot({path:join(screenshots,[name,width,theme,lang].join('-')+'.png')});
    const overflow = await page.evaluate(() => [document.documentElement,...document.querySelectorAll(
      '.terminal-window>header,#terminal,.terminal-tools,.terminal-status,.terminal-choices,#terminal-retry,#terminal-search,dialog[open]'
    )].filter(node=>node.clientWidth&&node.scrollWidth-node.clientWidth>1).map(node=>[node.id||node.tagName,node.scrollWidth-node.clientWidth]));
    assert.deepEqual(overflow,[],name+' overflow');
  };
  const paste = value => el('.terminal-pane:not([hidden]) textarea').evaluate((input,value)=>{
    const data = new DataTransfer();
    data.setData('text/plain',value);
    input.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
  },value);
  const connected = async () => {
    await show('#connection[data-phase=connected]');
    await page.waitForFunction(()=>document.querySelector('.terminal-pane:not([hidden]) .xterm-rows')?.textContent.includes('-362.416273'));
  };
  try {
    await page.goto(origin+terminalURL({sessionId,...job}));
    await show('#terminal-directories button[aria-pressed=true]');
    await click('#terminal-hosts button[aria-pressed=true]');
    assert.equal(await el('#terminal-directories button[aria-pressed=true] code').textContent(),job.directory);
    await screen('picker');
    assert.equal(sockets.length,0);
    await click('#terminal-connect');
    await connected();
    await until(()=>sizes(0).length>0);
    assert.equal(sockets[0].url.searchParams.get('directory'),job.directory);
    assert.equal(await el('#target').textContent(),job.directory);
    assert.equal(typed(0),'');
    await screen('connected');
    await page.keyboard.type('test');
    await page.keyboard.press('Control+c');
    await until(()=>typed(0)==='test\x03');
    await click('#terminal-find');
    await el('#find-text').fill('界面水');
    assert.equal(await el('#find-count').textContent(),'2 / 2');
    await click('#find-previous');
    assert.equal(await el('#find-count').textContent(),'1 / 2');
    await click('#copy-terminal');
    assert.equal(await page.evaluate(()=>window.copied),'界面水');
    await screen('search');
    await click('#find-close');
    await click('#copy-location');
    assert.equal(await page.evaluate(()=>window.copied),job.directory);
    await paste('one\ntwo\n');
    await show('#terminal-paste');
    await screen('paste');
    assert.equal(typed(0),'test\x03');
    await click('#paste-cancel');
    await paste('test\x1b[201~');
    await hidden('#terminal-paste');
    assert.equal(typed(0),'test\x03');
    await page.evaluate(()=>{window.clip='one\ntwo\n';});
    await click('#paste-terminal');
    await click('#paste-trim');
    assert.equal(await el('#paste-text').inputValue(),'one\ntwo');
    await click('#paste-confirm');
    await until(()=>typed(0)==='test\x03one\rtwo');
    const initial = sizes(0).at(-1);
    await click('#font-increase');
    await until(()=>sizes(0).at(-1).cols<initial.cols||sizes(0).at(-1).rows<initial.rows);
    await click('#font-decrease');
    await click('#font-reset');
    const saved = await page.evaluate(()=>window.chemistryTheme.read());
    assert.equal(saved.terminalSize,14);
    assert.equal(saved.fontSize,18);
    assert.equal(saved.palette,'ocean');
    await page.evaluate(() => window.chemistryTheme.save({terminalSize:18,codeFont:'Menlo'}));
    await page.waitForFunction(()=>document.querySelector('#font-reset').textContent==='18 px');
    await click('#font-reset');
    await page.waitForFunction(()=>document.querySelector('#font-reset').textContent==='14 px');
    await page.evaluate(async lang => (await import('/assets/components/i18n.mjs')).setLanguage(lang==='en'?'zh-CN':'en'), lang);
    assert.equal(await el('#connection').textContent(),lang==='en'?'已连接':'Connected');
    await page.evaluate(async lang => (await import('/assets/components/i18n.mjs')).setLanguage(lang),lang);
    await click('#new-terminal');
    await el('#terminal-directories button[aria-pressed=true]').press('ArrowDown');
    assert.equal(await el('#terminal-directories button[aria-pressed=true] code').textContent(),job.directory);
    await el('#terminal-hosts button[aria-pressed=true]').press('End');
    assert.equal(await el('#terminal-hosts button[aria-pressed=true]').textContent(),'nd3');
    assert.equal(sockets.length,1);
    await click('#terminal-connect');
    await connected();
    assert.equal(sockets[1].url.searchParams.get('host'),'nd3');
    assert.equal(typed(1),'');
    await screen('tabs');
    await click('.terminal-tab:first-child [role=tab]');
    await click('#clear-terminal');
    await page.waitForFunction(()=>!document.querySelector('.terminal-pane:not([hidden]) .xterm-rows').textContent.includes('-362.416273'));
    assert.equal(typed(0),'test\x03one\rtwo');
    await click('.terminal-tab:last-child [role=tab]');
    await connected();
    await click('#disconnect');
    await click('#confirm-cancel');
    assert.equal(sockets[1].closed,false);
    await click('#disconnect');
    await click('#confirm-action');
    await until(()=>sockets[1].closed);
    await screen('disconnected');
    await click('#reconnect');
    await connected();
    assert.equal(sockets.length,3);
    assert.equal(typed(2),'');
    await click('.terminal-tab:last-child .terminal-close');
    await click('#confirm-action');
    await until(()=>sockets[2].closed);
    assert.equal(sockets[0].closed,false);
    await click('#disconnect');
    await click('#confirm-action');
    await until(()=>sockets[0].closed);
    if (width===768) {
      const counts=await page.evaluate(()=>window.terminalActivity);
      assert.ok(counts.includes(2));
      assert.equal(counts.at(-1),0);
    }
    await page.goto(origin+'/terminal?host=removed');
    await show('#terminal-hosts button');
    assert(await el('#terminal-connect').isDisabled());
    mode='reject';
    await click('#terminal-hosts button');
    await click('#terminal-connect');
    await show('#terminal-error:not(:empty)');
    assert.equal(sockets.at(-1).url.pathname,'/api/hosting/terminal');
    assert.equal(sockets.at(-1).url.searchParams.get('directory'),'~/');
    await screen('rejected');
    mode='empty';
    await click('#change-location');
    await hidden('#terminal-connect');
    await screen('empty');
    mode='error';
    await click('#refresh-targets');
    await show('#terminal-prompt[data-error]');
    mode='delay';
    await click('#refresh-targets');
    await click('#terminal-hosts button');
    await click('#terminal-connect');
    await show('#connection[data-phase=connecting]');
    await until(()=>sockets.length===5);
    await click('#disconnect');
    await until(()=>sockets.at(-1).closed);
    mode='normal';
    await page.goto(origin+terminalURL({host:job.host,queue:'verified'}));
    await show('#terminal-directories button[aria-pressed=true]');
    assert.equal(await el('#terminal-directories button[aria-pressed=true] code').textContent(),job.directory);
    assert.equal(sockets.length,5);
    await screen('queue-job');
    await click('#terminal-connect');
    await connected();
    assert.equal(sockets.at(-1).url.searchParams.get('queue'),'verified');
    assert.equal(sockets.at(-1).url.searchParams.get('directory'),job.directory);
    await click('#disconnect');
    await click('#confirm-action');
    await until(()=>sockets.at(-1).closed);
    await page.goto(origin+terminalURL({host:job.host,queue:'expired'}));
    await show('#terminal-prompt[data-error]');
    await hidden('#terminal-connect');
    assert.equal(sockets.length,6);
    assert.deepEqual(errors,[]);
    console.log('PASS',width,lang,theme,'connections',sockets.length);
  } catch(error) {
    if (screenshots) await page.screenshot({path:join(screenshots,'failure-'+width+'.png')});
    console.log('Page',width,errors,(await el('body').innerText()).slice(0,410));
    throw error;
  } finally {
    await context.close();
  }
}
try {
  await verify(1280,'zh-CN','light');
  await verify(768,'zh-CN','dark');
  await verify(390,'en','dark');
} finally {
  await browser.close();
}
