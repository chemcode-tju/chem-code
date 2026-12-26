/* Browser-only File drops have no host path. Stream locally with two sliding
 * windows: playback behind the scanner must never reset its inflate stream. */
(function(root){
  'use strict';
  const windowBytes=4*1024*1024;
  class WindowReader {
    constructor(file){
      this.file=file;
      this.chunks=[];
      this.offset=0;
      this.reader=null;
      this.done=false;
    }
    get start(){return this.chunks[0]?.start??this.offset;}
    close(){
      this.reader?.cancel().catch(()=>{});
      this.reader=null;
      this.chunks=[];
      this.offset=0;
      this.done=false;
    }
    async read(start,end){
      if(start<this.start)this.close();
      if(!this.reader)this.reader=this.file.blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
      const output=new Uint8Array(end-start);
      const copy=chunk=>{
        const from=Math.max(start,chunk.start),to=Math.min(end,chunk.start+chunk.bytes.length);
        if(to>from)output.set(chunk.bytes.subarray(from-chunk.start,to-chunk.start),from-start);
      };
      for(const chunk of this.chunks)copy(chunk);
      // One lookahead distinguishes exact chunk boundaries from a final line
      // without a newline. Bytes already in the window can be revisited.
      while(!this.done&&this.offset<=end){
        let part;
        try{part=await this.reader.read();}
        catch{throw Error('gzip 文件损坏或校验失败，请检查原始轨迹。');}
        if(this.file.closed)throw Error('结构文件已关闭');
        if(part.done){
          this.done=true;
          this.file.size=this.offset;
          break;
        }
        const chunk={start:this.offset,bytes:part.value};
        this.offset+=chunk.bytes.length;
        copy(chunk);
        this.chunks.push(chunk);
        while(this.chunks.length>1&&this.offset-this.chunks[1].start>=windowBytes)this.chunks.shift();
      }
      return this.offset>=end?output.buffer:output.buffer.slice(0,Math.max(0,this.offset-start));
    }
  }
  class GzipFile {
    constructor(blob){
      if(typeof DecompressionStream!=='function'||typeof blob.stream!=='function')
        throw Error('当前浏览器不支持流式解压，请先解压轨迹。');
      this.name=blob.name;this.blob=blob;this.frozen=blob.frozen===true;
      this.size=Number.MAX_SAFE_INTEGER; // discovered on the first forward pass
      this.scan=new WindowReader(this);this.playback=new WindowReader(this);
      this.pending=Promise.resolve();this.closed=false;
    }
    slice(start,end){
      if(!Number.isSafeInteger(end)||start<0||end<start||end>this.size)throw Error('无效文件偏移。');
      const arrayBuffer=()=>{
        const task=this.pending.then(()=>{
          if(this.closed)throw Error('结构文件已关闭');
          return (start>=this.scan.start?this.scan:this.playback).read(start,end);
        });
        this.pending=task.catch(()=>{});
        return task;
      };
      return {arrayBuffer,text:async()=>new TextDecoder().decode(await arrayBuffer())};
    }
    close(){this.closed=true;this.scan.close();this.playback.close();}
  }
  if(typeof module!=='undefined'&&module.exports)module.exports=GzipFile;
  else root.StructureGzipFile=GzipFile;
})(typeof window!=='undefined'?window:globalThis);
