import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {curvePoints,curveTable} from '../src/chemistry_agent/web/material-table.mjs';

const papa = createRequire(import.meta.url)('../src/chemistry_agent/web/vendor/papaparse/papaparse.min.js');
const table = (text,truncated=false,name='preview.csv')=>curveTable(papa,name,{text,truncated});

test('quoted headers keep units, source order and duplicate abscissae',()=>{
  const data = table('\uFEFF"t, time (fs)",ΔE [eV],state\n3,−2.0D-4,ok\n2,.5,ok\n2,1e-3,ok\n');
  assert.deepEqual(data.columns,[{index:0,label:'t, time (fs)'},{index:1,label:'ΔE [eV]'}]);
  assert.deepEqual(curvePoints(data,0,1),[
    {number:2,x:3,y:-0.0002,start:true},
    {number:3,x:2,y:0.5,start:false},
    {number:4,x:2,y:0.001,start:false},
  ]);
});

test('empty and invalid values split the trace, without adding zeros',()=>{
  const data = table('x\ty\n1\t2\n2\t\n3\t0\n4\t11eV\n5\t-5\n\n7\t5\n8\tNaN\n9\tInfinity\n10\t1e-999\n',
    false,'MD.TSV');
  assert.deepEqual(curvePoints(data,0,1).map(({x,y,start})=>[x,y,start]),[
    [1,2,true],[3,0,true],[5,-5,true],[7,5,true],
  ]);
  assert.equal(curvePoints(data,0,1).at(-1).y,5);
  assert.deepEqual(curvePoints(table('a,b\n1,\n,2\n'),0,1),[]);
});

test('single column, missing header and quoted line breaks keep table row numbers',()=>{
  const data = table('1\n\n3\n-5');
  assert.deepEqual(curvePoints(data,-1,0).map(p=>[p.x,p.y]),[[1,1],[3,3],[4,-5]]);
  const mixed = table('"note\ncontinued",1\nnext,2\n');
  assert.deepEqual(curvePoints(mixed,-1,1).map(p=>p.x),[1,2]);
  const duplicate = table('E,E,\n1,2,3');
  assert.equal(new Set(duplicate.columns.map(c=>c.label)).size,3);
  assert.deepEqual(table('type,name\nCu,surface\n').columns,[]);
  assert.deepEqual(table('').columns,[]);
});

test('discard the incomplete final sample, never extend a truncated excerpt',()=>{
  const data = table('step,E\n1,-1.32\n2,-123',true);
  assert.deepEqual(curvePoints(data,0,1).map(p=>p.y),[-1.32]);
  assert.equal(table('step,E\n1,2\n',true).values.length,1);
  assert.equal(table('step,E\n1,2\n2,"3\n',true).values.length,1);
  assert.throws(()=>table('step,E\n1,2\n2,"3'),/引号/);
  const many = table(Array.from({length:320},(_,i)=>i+','+(i*2)).join('\n'),true);
  assert.equal(many.values.length,300);
  assert.equal(curvePoints(many,0,1).at(-1).x,299);
  assert.equal(table('1,'.repeat(99)+'1').columns.length,80);
});
