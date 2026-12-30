// Real app and API, in-memory RPC over stdin/stdout. No TCP server or live user profiles.
import {spawn} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

export const {chromium}=createRequire(import.meta.url)('playwright');
const base=new URL('../',import.meta.url), web=new URL('frontend/',base);
export const site='https://chats.test';
const contentTypes={css:'text/css',mjs:'application/javascript',js:'application/javascript',
  html:'text/html',svg:'image/svg+xml',woff2:'font/woff2'};
const child=spawn('python',['tests/chat_branch_fixture.py'],{
  cwd:fileURLToPath(base),stdio:['pipe','pipe','inherit'],
  env:{PATH:process.env.PATH,LANG:'en_US.UTF-8',PYTHONDONTWRITEBYTECODE:'1',
    CHEM_SANDBOX_TEST:'1',PYTHONPATH:fileURLToPath(new URL('src/',base))},
});
const pending=new Map();
const server=new Promise((resolve,reject)=>pending.set(0,{resolve,reject}));
let sequence=0;
createInterface({input:child.stdout}).on('line',text=>{
  const response=JSON.parse(text);
  pending.get(response.id)?.resolve(response);
  pending.delete(response.id);
});
const done=new Promise(resolve=>child.on('close',code=>{
  for (const {reject} of pending.values()) reject(Error('Fixture stopped '+code));
  resolve(code);
}));
function rpc(path,method='GET',body) {
  const id=++sequence;
  return new Promise((resolve,reject)=>{
    pending.set(id,{resolve,reject});
    child.stdin.write(JSON.stringify({id,path,method,body})+'\n');
  });
}

const writes=[],errors=[],unexpected=[];
let loseResponse=false, delayed;
function holdResponse(path,method='POST') {
  const ready=Promise.withResolvers(), resume=Promise.withResolvers();
  delayed={path,method,ready,resume};
  return {ready:ready.promise,release:resume.resolve};
}
async function serve(route) {
  const req=route.request(), url=new URL(req.url()), path=url.pathname;
  if (url.origin!==site) {unexpected.push(url.origin);return route.abort();}
  if (["/","/settings","/memory","/research"].includes(path) || path.startsWith("/assets/")) {
    const settings = path === "/settings" && url.searchParams.get("embed") === "1";
    const asset = path.startsWith("/assets/") ? path.slice(8) : settings ? "settings.html" : "index.html";
    const file = new URL(asset,web);
    if (!/^[\w/.-]+$/.test(asset) || asset.includes('..') || asset.split('/').includes('archive') ||
        !file.href.startsWith(web.href) || !existsSync(file)) return route.abort();
    return route.fulfill({body:readFileSync(file),contentType:contentTypes[asset.split('.').at(-1)] || 'application/octet-stream'});
  }
  const method=req.method(), body=req.postDataJSON();
  const reply=(json={},status=200)=>route.fulfill({json,status});
  if (method!=='GET') writes.push({path,body});
  if (path==='/auth/status') return reply({enabled:false,user:null});
  if (path.endsWith('/stream')) return route.fulfill({contentType:'text/event-stream',body:'event: settled\ndata: {}\n\n'});
  if (/^\/(?:sessions(?:\/|$)|health$|chat\/requests$|api\/chat\/activity$|api\/chat-tools\/)/.test(path)) {
    const response=await rpc(path+url.search,method,body);
    if (method===delayed?.method && path===delayed.path) {
      const {ready,resume}=delayed;
      ready.resolve();
      await resume.promise;
      delayed=null;
    }
    if (method==='POST' && path.endsWith('/branches') && response.status===201 && loseResponse) {
      loseResponse=false;
      return reply({error:{message:'Lost response'}},503);
    }
    return reply(response.json,response.status);
  }
  if (method!=='GET') {unexpected.push(method+' '+path);return reply({},400);}
  const agent={id:'local-builtin',instance_id:'local-builtin',host_id:'local',name:'Chem Agent',backend:'builtin',model:'deepseek-flash',permission:'user',enabled:true};
  if (path==='/api/projects') return reply([]);
  if (path.endsWith('/memories')) return reply({items:[], truncated:false});
  if (path==='/api/hosting') return reply({hosts:[{id:'local',name:'本机',enabled:true}],agents:[agent]});
  if (path.endsWith('/models')) return reply({configured:true,models:[{id:'deepseek-flash'}]});
  if (path.endsWith('/approvals') || path==='/api/chat/attention') return reply({items:[]});
  if (path.startsWith('/api/agents/')) return reply(agent);
  if (path.startsWith('/api/workspaces/')) return reply({files:[]});
  return reply();
}

export {server,rpc,serve,errors,unexpected,writes,holdResponse};
export function loseBranchResponse() { loseResponse=true; }
export async function closeFixture(browser) {
  delayed?.resume.resolve();
  await browser?.close();
  child.stdin.end();
  if (await done) throw Error('Chat fixture failed');
}
