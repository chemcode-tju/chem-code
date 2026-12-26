'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {inflateSync}=require('node:zlib');
const {Animation}=require('../../src/chemistry_agent/web/structure/animation.js');
const {crc32}=require('../../src/chemistry_agent/web/structure/snapshot.js');
const settings={start:0,end:5,stride:2,fps:25,speed:.5};
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=','base64');

test('APNG copies complete frames, preserves exact time intervals and emits valid sequence numbers',async()=>{
  const animation=new Animation(settings,6);
  for(let i=0;i<3;i++)animation.add(png);
  const output=animation.finish();
  assert.equal(output.type,'image/apng');
  const buffer=Buffer.from(await output.arrayBuffer()),types=[];
  let sequence=0,pixels;
  for(let p=8;p<buffer.length;){
    const length=buffer.readUInt32BE(p);
    const kind=buffer.toString('ascii',p+4,p+8);
    const data=buffer.subarray(p+8,p+8+length);
    assert.equal(buffer.readUInt32BE(p+8+length),crc32(buffer.subarray(p+4,p+8+length)));
    if(kind==='acTL')assert.equal(data.readUInt32BE(0),3);
    if(kind==='fcTL'||kind==='fdAT')assert.equal(data.readUInt32BE(0),sequence++);
    if(kind==='fcTL'){
      assert.equal(data.readUInt16BE(20)/data.readUInt16BE(22),.16);
      assert.equal(data.readUInt32BE(4),1);
      assert.equal(data.readUInt32BE(8),1);
    }
    if(kind==='IDAT')pixels=inflateSync(data);
    if(kind==='fdAT')assert.deepEqual(inflateSync(data.subarray(4)),pixels);
    types.push(kind);p+=12+length;
  }
  assert.deepEqual(types,['IHDR','acTL','fcTL','IDAT','fcTL','fdAT','fcTL','fdAT','IEND']);
});

test('animation rejects invalid ranges, oversized output and partial or resized frames',()=>{
  for(const patch of [{start:-1},{end:6},{end:1,start:2},{stride:0},{fps:0},{speed:0},{fps:130}]){
    assert.throws(()=>new Animation({...settings,...patch},6),/帧范围/);
  }
  assert.throws(()=>new Animation({...settings,end:3000},3001),/1000/);
  const job=new Animation(settings,6);
  job.add(png);
  const changed=Buffer.from(png);changed.writeUInt32BE(2,16);
  assert.throws(()=>job.add(changed),/尺寸/);
  assert.throws(()=>job.add(png.subarray(0,20)),/数据无效/);
  assert.throws(()=>job.finish(),/数据无效/);
  job.size=128*1024*1024;
  assert.throws(()=>job.add(png),/128 MiB/);
});
