import {existsSync,readFileSync} from 'node:fs';

const web=new URL('../frontend/',import.meta.url);
const site='https://inspector.test';
const types={mjs:'text/javascript',js:'text/javascript',css:'text/css',svg:'image/svg+xml',html:'text/html',woff2:'font/woff2'};

// Real Chrome and real UI modules. Only local assets and in-memory fixtures are reachable.
export async function inspectorPage(browser,{width,height,panel,theme,touch,split,testPdf,errors}) {
  const page=await browser.newPage({viewport:{width,height},colorScheme:theme,locale:'zh-CN',hasTouch:touch,serviceWorkers:'block'});
  page.setDefaultTimeout(4500);
  page.on('pageerror',error=>errors.push(error.stack));
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin===site && url.pathname==='/api/file-browser/media' && url.searchParams.get('path')==='report.pdf') {
      return route.fulfill({body:testPdf,contentType:'application/pdf'});
    }
    if(url.origin!==site || !(url.pathname==='/' || url.pathname.startsWith('/assets/'))) return route.abort();
    const asset=url.pathname==='/'?'index.html':url.pathname.slice(8);
    if(!/^[\w./-]+$/.test(asset) || asset.includes('..') || asset.split('/').includes('archive')) return route.abort();
    const file=new URL(asset,web);
    if(!file.href.startsWith(web.href) || !existsSync(file)) return route.abort();
    const contents=readFileSync(file);
    const body=asset==='index.html'?contents.toString().replace(/<script[^>]*>.*?<\/script>/gs,'').replace('auth-checking workspace-shell','workspace-shell inspector-open'):contents;
    return route.fulfill({body,contentType:types[asset.split('.').at(-1)] || 'application/octet-stream'});
  });
  await page.goto(site,{timeout:20000});
  await page.addScriptTag({url:site+'/assets/design/theme.js'});
  await page.evaluate(async ({panel,theme,split})=>{
    window.chemistryTheme.apply({mode:theme,palette:theme==='dark'?'jade':'iris'});
    const $=selector=>document.querySelector(selector);
    // Keep the real inspector and CSS. Replace only the outer app's split resizing.
    document.body.replaceChildren($('#inspector'));
    document.body.classList.add('sidebar-collapsed');
    if(!split) document.body.style.cssText='display:flex;justify-content:flex-end;--inspector:'+panel+'px';
    if(!split) $('#inspector').style.cssText='display:flex;flex-direction:column;position:static;visibility:visible;width:'+panel+'px;min-width:0;height:100dvh;transform:none;';
    await import('/assets/components/choices.mjs');
  },{panel,theme,split});
  return page;
}
