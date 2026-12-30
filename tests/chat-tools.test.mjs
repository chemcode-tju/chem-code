import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {buildTurns} from "../src/chemistry_agent/web/core.mjs";
import {withDraft,canMark} from "../src/chemistry_agent/web/chat-tools.mjs";
import {asHTML,asMarkdown,exportableTurns} from "../src/chemistry_agent/web/chat-export.mjs";
import {fields,fillPrompt} from "../src/chemistry_agent/web/chat-prompts.mjs";
import {quotation} from "../src/chemistry_agent/web/chat-marks.mjs";
import {matchText} from "../src/chemistry_agent/web/chat-search.mjs";

const require=createRequire(import.meta.url);
globalThis.markdownit=require("../src/chemistry_agent/web/vendor/markdown-it.min.js");
globalThis.katex=require("../src/chemistry_agent/web/vendor/katex/katex.min.js");
globalThis.texmath=require("../src/chemistry_agent/web/vendor/texmath/texmath.js");

test("highlight literal query terms without replacing or interpreting user markup",()=>{
  assert.equal(matchText("Cu[1] <img> 0.1 + x", "cu[1] +"),"<mark>Cu[1]</mark> &lt;img&gt; 0.1 <mark>+</mark> x");
  assert.equal(matchText("verbatim <s>", "  "),"verbatim &lt;s&gt;");
  assert.equal(matchText("x|y ?? (*.*)","?? x|y (*.*)"),"<mark>x|y</mark> <mark>??</mark> <mark>(*.*)</mark>");
});
test("parameters are ordered and deduplicated, replacement stays literal",()=>{
  const source="{{结构}} / {{ 力 }} / {{结构}} / {{E}}";
  assert.deepEqual(fields(source),["结构","力","E"]);
  assert.equal(fillPrompt(source,new Map([["结构","$& {{E}}"],["力","0.03 eV/Å"]])),
    "$& {{E}} / 0.03 eV/Å / $& {{E}} / {{E}}");
});
test("only an unchanged explicit abbreviation can replace part of a draft",()=>{
  const value="保留\n//词\n后续";
  const range={value,start:3,end:6};
  assert.equal(withDraft(value,"填入",range),"保留\n填入\n后续");
  assert.equal(withDraft(value+"已改","填入",range),value+"已改\n\n填入");
  assert.equal(withDraft("我的草稿","附上"),"我的草稿\n\n附上");
  assert.equal(quotation("A\r\n\nB"),"> A\n> \n> B\n\n");
});
test("assistant highlights and transcript exports skip internal traces and attachment envelopes",()=>{
  const turns=buildTurns([
    {role:"user",content:"问题\n\n<user_provided_reference>\nHIDDEN\n</user_provided_reference>"},
    {role:"assistant",content:"HIDDEN",tool_calls:[{id:"1",function:{name:"trace"}}]},
    {role:"tool",content:"HIDDEN"},
    {role:"assistant",content:"−1.28 eV",reasoning_content:"HIDDEN"},
    {role:"assistant",content:"HIDDEN",task_event:"hidden:1"},
  ]);
  assert.ok(canMark(turns[0]));
  assert.ok(!canMark(turns[1]));
  assert.ok(!canMark({answer:"still streaming"}));
  assert.deepEqual(exportableTurns(turns),[{question:"问题",answer:"−1.28 eV",through:4}]);
});
test("HTML exports use MathML, no external embeds, scripts or executable links",()=>{
  const rows=[{title:"A<svg>",note:"</aside><script>hack</script>",tag:"<b>",
    text:"$E=mc^2$ **0.046 eV/Å**\n\n![label](https://model.test/p.png) [link](https://model.test)\n\n<script>alert(1)</script>"}];
  const html=asHTML("</title>",rows);
  assert.doesNotMatch(html,/<script|<img|<svg|<a\s|https:\/\/model\.test/i);
  assert.match(html,/default-src 'none'/);
  assert.match(html,/<math\b/);
  assert.match(html,/<strong>0\.046 eV\/Å<\/strong>/);
  assert.match(html,/&lt;script&gt;/);
});
test("Markdown keeps source equations and puts multi-line notes in a quote",()=>{
  const text="$E_0$ = −12.6 eV\n\n| A | B |\n|---|---|\n| 1 | 2 |";
  const md=asMarkdown("验证",[{title:"条目",note:"首行\n第二行",project:"Cu",text}]);
  assert.ok(md.includes("> 首行\n> 第二行"));
  assert.ok(md.endsWith(text+"\n"));
});
