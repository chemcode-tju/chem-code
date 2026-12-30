// Desktop shell with a simulated local service. Never pass requests to the network.
import {readFileSync} from "node:fs";

const origin = "https://chem-appearance.test";
const web = new URL("../frontend/", import.meta.url);
const types = { html:"text/html", css:"text/css", js:"text/javascript", mjs:"text/javascript",
  svg:"image/svg+xml", woff2:"font/woff2", json:"application/json" };
const agent = { id:"local-builtin", instance_id:"local-builtin", name:"Chem Agent", backend:"builtin",
  host_id:"local", enabled:true, model:"test" };
const hosts = [{id:"local", name:"Local", transport:"local", enabled:true}];
const live = {id:"nd2",checked:1749801190,running:7,pending:3,other:0,accounting:true,stale:false};
const stale = {...live,id:"nd3",stale:true,running:1425,error:"查询超时"};
const assistant = {installed:true,running:true,paused:false,wake_enabled:true,interval:60,hosts:[live,stale]};
async function serve(route) {
  const request = route.request();
  const url = new URL(request.url()), path = url.pathname;
  if (url.origin !== origin || request.method() !== "GET") return route.abort();
  if (path.startsWith("/assets/") || ["/", "/settings", "/memory", "/research", "/monitor", "/monitor/tasks", "/monitor/board"].includes(path)) {
    const file = path.startsWith("/assets/") ? path.slice(8) : path === "/settings" ? "settings.html" : "index.html";
    if (!/^[\w/.-]+$/.test(file) || file.includes("..") || file.toLowerCase().split("/").includes("archive")) return route.abort();
    const asset = new URL(file, web);
    if (!asset.href.startsWith(web.href)) return route.abort();
    return route.fulfill({body:readFileSync(asset), contentType:types[file.split(".").at(-1)]});
  }
  const respond = json => route.fulfill({json});
  if (path === "/auth/status") return respond({enabled:false});
  if (path === "/health") return respond({model_configured:true, model:agent.model, agent_backend:"builtin",chat_tools:true});
  if (path === "/api/hosting") return respond({hosts, agents:[agent]});
  if (path === "/api/projects" || path === "/sessions") return respond([]);
  if (path === "/api/chat/activity") return respond({version:1, running:[]});
  if (path.endsWith("/models")) return respond({models:[{id:agent.model}], configured:true});
  if (path === "/api/agents/presets") return respond({items:[]});
  if (path === "/api/agents/settings") return respond({settings:{},backends:[]});
  if (path === "/api/hosting/monitors") return respond({monitors:[],assistant});
  if (path === "/api/environments") return respond({environments:[],monitor_running:true,platform_host:"workspace.test",ssh_choices:[]});
  if (path === "/api/knowledge/plugins") return respond({packages:[]});
  if (path.startsWith("/api/agents/")) return respond(agent);
  return respond({items:[], hosts, workflows:[], projects:[], jobs:[], batches:[], entries:[]});
}

export {origin, serve, live, stale, assistant};
