import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {chooseTarget, pasteIssue, terminalMatches} from '../src/chemistry_agent/web/terminal-core.mjs';
import {chatTerminal,terminalURL} from '../src/chemistry_agent/web/terminal-link.mjs';

const {Terminal} = createRequire(import.meta.url)('../src/chemistry_agent/web/vendor/xterm/xterm.js');

test('job links carry a reference only and local working paths never follow a remote monitor',()=>{
  const target={host:'nd2',directory:'/work/demo',queue:'ref',kind:'job'};
  assert.equal(terminalURL(target),'/terminal?host=nd2&queue=ref');
  assert.equal(chooseTarget([target],{host:'nd2',queue:'ref'}),target);
  assert.equal(chooseTarget([target],{host:'nd2',queue:'missing'}),undefined);
  assert.equal(chooseTarget([target],{host:'nd3',queue:'ref'}),undefined);
  const hint={host_id:'local',directory:'/Users/demo',monitor_host:'nd2'};
  assert.equal(chatTerminal('id',hint),'/terminal/id?host=nd2');
  assert.equal(chatTerminal('id',{...hint,monitor_host:'auto'}),'/terminal/id');
  assert.equal(chatTerminal('id',{host_id:'nd3',directory:'/work',monitor_host:'nd2'}),
    '/terminal/id?host=nd3&directory=%2Fwork');
});

test('a link cannot add arbitrary folders, connect automatically or select a different host', () => {
  const targets = [
    {host:'nd2',kind:'session',directory:'/work/a & b'},
    {host:'nd3',kind:'job',directory:'/work/a & b'},
    {host:'nd3',kind:'home',directory:'~/'},
  ];
  const url = terminalURL({sessionId:'chat',...targets[1],run:'ignored'});
  assert.equal(url,'/terminal/chat?host=nd3&directory=%2Fwork%2Fa+%26+b');
  assert.equal(terminalURL(targets[1]),'/terminal?host=nd3');
  assert.equal(terminalURL({sessionId:'chat',host:'local',directory:'/private'}),'/terminal/chat');
  assert.equal(terminalURL(),'/terminal');
  assert.equal(chooseTarget(targets),targets[0]);
  assert.equal(chooseTarget(targets,{host:'nd3'}),targets[2]);
  assert.equal(chooseTarget(targets,{host:'nd3',directory:'/work/a & b'}),targets[1]);
  assert.equal(chooseTarget(targets,{host:'nd3',directory:'~/.ssh'}),undefined);
  assert.equal(chooseTarget(targets,{host:'unknown'}),undefined);
  assert.equal(chooseTarget(targets,{directory:'/work/a & b'}),undefined);
});

test('paste validation rejects control sequences, misleading direction and excessive UTF-8 bytes', () => {
  for (const value of ['', 'abc\x1b[201~', '\x7f', '\x03', 'a\u202eb', '界'.repeat(11000)]) {
    assert.ok(pasteIssue(value));
  }
  for (const value of ['a\tb', 'one\ntwo\r\n', '界'.repeat(10000)]) assert.equal(pasteIssue(value),'');
});

test('terminal search tracks display cells, wrapped CJK, combining accents and literal punctuation', async () => {
  const term = new Terminal({cols:8,rows:8});
  try {
    await new Promise(done => term.write('1234567界面测试\r\nA[1].(A)\r\nabc水e\u0301Z\r\nAB AB',done));
    const find = query => terminalMatches(term.buffer.active,term.cols,query);
    assert.deepEqual(find('7界面'),[{row:0,col:6,length:6}]);
    assert.deepEqual(find('界面'),[{row:1,col:0,length:4}]);
    assert.deepEqual(find('[1].(a)'),[{row:2,col:1,length:7}]);
    assert.deepEqual(find('水e\u0301Z'),[{row:3,col:3,length:4}]);
    assert.deepEqual(find('ab '),[{row:4,col:0,length:3}]);
    assert.equal(find('测.*').length,0);
    assert.equal(find('').length,0);
  } finally {
    term.dispose();
  }
});
