/* Read only the opening snapshot, with on-demand frame ranges and bounded caching. */
const StructureBrowserTrajectory = (() => {
  const MiB = 1024 * 1024;
  const blockSize = 2 * MiB;
  const maxBlocks = 128;
  const playbackCache = {maxFrames:160, maxBytes:256 * MiB, readAhead:72};
  function open({name, url}, signal) {
    const endpoint = new URL(url, location.origin);
    if (endpoint.origin !== location.origin || endpoint.pathname !== '/api/file-browser/trajectory') {
      throw Error('轨迹读取地址无效');
    }
    if (typeof name !== 'string' || !name) throw Error('轨迹文件名无效');
    let snapshot, openedSize;
    async function request(offset, length, {priority = 'auto', transfer, ...query} = {}) {
      signal?.throwIfAborted();
      const target = new URL(endpoint);
      for (const [key, value] of Object.entries({offset, length, ...query})) {
        target.searchParams.set(key, value);
      }
      if (snapshot) target.searchParams.set('snapshot', snapshot);
      const requestSignal=transfer&&signal&&AbortSignal.any?AbortSignal.any([signal,transfer]):transfer||signal;
      const response = await fetch(target, {signal:requestSignal, priority, credentials:'same-origin', redirect:'error'});
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw Error(detail?.error?.message || '轨迹读取失败。');
      }
      return response;
    }
    function verifySnapshot(size,version) {
      if(!Number.isSafeInteger(size)||size<1||typeof version!=='string'||!version)
        throw Error('分段读取返回无效数据');
      if(snapshot!==undefined&&(size!==openedSize||version!==snapshot))
        throw Error('读取期间文件已改变，请重新打开。');
    }
    async function readBlock(start,length,options) {
      const response=await request(start,length,options);
      const size=Number(response.headers.get('X-Trajectory-Size'));
      const version=response.headers.get('X-Trajectory-Snapshot');
      verifySnapshot(size,version);
      const blob=await response.blob();
      signal?.throwIfAborted();
      if(blob.size!==Math.min(length,size-start))throw Error('轨迹数据块不完整。');
      snapshot=version;openedSize=size;
      return blob;
    }
    // Export the exact opening boundary, even if a running simulation appended data.
    const original = {
      get size(){return openedSize;},
      async read(start,length,transfer) {
        const block=await readBlock(start,length,{transfer});
        if(block.size!==length)throw Error('轨迹数据块不完整。');
        return block;
      }
    };
    const vasp = /^XDATCAR(?:$|[._-])|\.xdatcar$/i.test(name);
    if (vasp || /\.(?:xyz|extxyz)$/i.test(name)) {
      const spans = [];
      const headers = new Map();
      let offset = 0;
      let headerOffset = 0;
      let rangeSource;
      // Validate the whole batch before committing a new cursor. Truncated,
      // repeated or mismatched responses must not poison the live frame index.
      function verifyBatch(batch,first) {
        verifySnapshot(batch?.size,batch?.snapshot);
        const {size,nextOffset,spans,rangeFallback}=batch;
        if(!Array.isArray(spans)||!Number.isSafeInteger(nextOffset)||nextOffset<offset||nextOffset>size||
            (rangeFallback?(!vasp||spans.length):nextOffset===offset)||
            (first&&!rangeFallback&&(!spans.length||typeof batch.text!=='string'))||
            (vasp&&(!Number.isSafeInteger(batch.headerOffset)||batch.headerOffset<0||batch.headerOffset>nextOffset)))
          throw Error('分段读取返回无效数据');
        let previous=offset;
        for(const span of spans) {
          if(!Array.isArray(span))throw Error('分段读取返回无效数据');
          const [start,end,head,stop,step]=span;
          if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<previous||end<=start||end>nextOffset||
              (vasp&&(!Number.isSafeInteger(head)||!Number.isSafeInteger(stop)||head<0||stop<=head||stop>start||
                (step!==null&&!Number.isSafeInteger(step)))))throw Error('分段读取返回无效数据');
          previous=end;
        }
      }
      async function headerFor(index) {
        if (!vasp) return '';
        const [, , start, end] = spans[index];
        if (!headers.has(start)) {
          const pending = readBlock(start,end-start,{priority:'high'}).then(blob=>blob.text());
          headers.set(start,pending);
          pending.catch(()=>{if(headers.get(start)===pending)headers.delete(start);});
          while (headers.size>64) headers.delete(headers.keys().next().value);
        }
        return headers.get(start);
      }
      function addStep(step) {
        const previous = source.ionicSteps.at(-1);
        if (step !== null && previous != null && step <= previous) {
          source.segmentStart = source.ionicSteps.length;
        }
        source.ionicSteps.push(step);
      }
      function extendRanges(from) {
        rangeSource.ionicSteps.slice(from).forEach(addStep);
        source.complete = rangeSource.complete;
        if(source.complete&&rangeSource.incompleteTail)source.incompleteTail=true;
      }
      async function advanceRanges() {
        const from = rangeSource.count;
        await rangeSource.advance();
        extendRanges(from);
      }
      async function resumeRanges(size, first) {
        const file = rangedFile(name, size, null, readBlock, signal);
        rangeSource = new StructureTrajectory.LocalSource(file, 'XDATCAR');
        if (!first) {
          rangeSource.resumeVasp(offset, await headerFor(spans.length - 1));
          await advanceRanges();
          return;
        }
        await rangeSource.initialize();
        extendRanges(0);
        return rangeSource.read(0);
      }
      const source = {
        get count() {return spans.length + (rangeSource?.count ?? 0);},
        complete:false,
        scanDelay:0,
        ...(vasp ? {ionicSteps:[],segmentStart:0} : {}),
        async advance(first = false) {
          if (rangeSource) return advanceRanges();
          // Make the first playable batch available quickly, then switch to
          // the larger server-side scan batches for the rest of the timeline.
          const length = first ? 256 * 1024 : spans.length === 1 ? 4 * MiB : 8 * MiB;
          const response = await request(offset, length, {
            index:true, first, priority:first?'high':'low', ...(vasp ? {header_offset:headerOffset} : {}),
          });
          const batch = await response.json();
          signal?.throwIfAborted();
          verifyBatch(batch,first);
          snapshot = batch.snapshot;
          openedSize = batch.size;
          offset = batch.nextOffset;
          if (vasp) {
            if (batch.rangeFallback === true) return resumeRanges(batch.size, first);
            headerOffset = batch.headerOffset;
            for (const [, , , , step] of batch.spans) addStep(step);
            if (first) {
              const header = batch.text.match(/^(?:[^\n]*\n){7}(?:[ \t]*s[^\n]*\n)?/i)?.[0];
              if (header) headers.set(batch.spans[0][2], header);
            }
          }
          spans.push(...batch.spans);
          source.complete = offset === batch.size;
          if(source.complete&&batch.incompleteTail===true)source.incompleteTail=true;
          return batch.text;
        },
        async read(index) {
          if (index >= spans.length) return rangeSource.read(index - spans.length);
          const [start, end] = spans[index];
          const [header,text] = await Promise.all([
            headerFor(index),
            readBlock(start,end-start,{priority:'high'}).then(blob=>blob.text()),
          ]);
          return header+text;
        },
        async seriesMany(index,count) {
          const indices=[],result=[];
          let bytes=0;
          for(let cursor=index;cursor<index+count&&cursor<spans.length;cursor++){
            const [start,end,headerStart,headerEnd]=spans[cursor];
            bytes+=end-start+(vasp?headerEnd-headerStart:0);
            if(bytes>1024*1024)break;
            indices.push(cursor);
          }
          if(indices.length)await this.readMany(indices,(cursor,text)=>{result[cursor-index]=text;});
          return result;
        },
        async readMany(indices, onFrame) {
          const batches=[];
          const rangeIndices=[];
          let batch;
          for(const index of indices) {
            if (index >= spans.length) {
              rangeIndices.push(index - spans.length);
              continue;
            }
            const [start,end]=spans[index];
            // Keep each read close to the requested frames, including at a large stride.
            if(!batch || end - batch.start > 4 * MiB || start - batch.end > 512 * 1024) {
              batch={start,end,indices:[]};
              batches.push(batch);
            }
            batch.end=end;
            batch.indices.push(index);
          }
          async function readBatch({start,end,indices:frames}) {
            const blob=await readBlock(start,end-start);
            // A ready batch is playable immediately, even while its neighbor is loading.
            await Promise.all(frames.map(async index=>{
              const [begin,stop]=spans[index];
              const [header,text] = await Promise.all([
                headerFor(index),blob.slice(begin-start,stop-start).text(),
              ]);
              onFrame(index,header+text);
            }));
          }
          for(let cursor=0;cursor<batches.length;cursor+=2) {
            const results=await Promise.allSettled(batches.slice(cursor,cursor+2).map(readBatch));
            if(results.some(result=>result.status==='rejected'))break;
          }
          if (rangeIndices.length) {
            await rangeSource.readMany(rangeIndices, (index, text) => onFrame(spans.length + index, text));
          }
        },
      };
      return {name, original, async openIndexed() {
        const text = await source.advance(true);
        const store = new StructureTrajectory.FrameStore(vasp?'XDATCAR':name, source, playbackCache);
        store.put(0, text);
        return store;
      }};
    }

    return {name, original, async initialize() {
      const bootstrap = /\.(?:lammpstrj|dump)$/i.test(name) ? blockSize : 64 * 1024;
      const prefix=await readBlock(0,bootstrap,{priority:'high'});
      return rangedFile(name,openedSize,prefix,readBlock,signal);
    }};
  }

  function rangedFile(name, size, prefix, readBlock, signal) {
    // Formats scanned by the browser share aligned blocks with playback.
    const cached = new Map();
    const pending = new Map();
    if (prefix?.size === Math.min(blockSize, size)) {
      cached.set(0, prefix);
      prefix = null;
    }
    signal?.addEventListener('abort',()=>{
      prefix=null;
      cached.clear();pending.clear();
    },{once:true});
    function block(start, priority = 'auto') {
      if (cached.has(start)) {
        const blob = cached.get(start);
        cached.delete(start);
        cached.set(start, blob);
        return Promise.resolve(blob);
      }
      if (!pending.has(start)) {
        const length = Math.min(blockSize, file.size - start);
        const task = readBlock(start,length,{priority}).then(blob => {
          signal?.throwIfAborted();
          if (start === 0) prefix = null;
          cached.set(start, blob);
          while (cached.size > maxBlocks) cached.delete(cached.keys().next().value);
          return blob;
        }).finally(() => pending.delete(start));
        pending.set(start, task);
      }
      return pending.get(start);
    }
    const file = {
      name,
      size,
      frozen:true,
      playbackCache,
      slice(start, end) {
        if (prefix && end <= prefix.size) return prefix.slice(start, end);
        async function part() {
          const stop = Math.min(end, file.size);
          if (stop <= start) return new Blob();
          const parts = [];
          let offset = Math.floor(start / blockSize) * blockSize;
          while (offset < stop) {
            const blob = await block(offset, 'high');
            parts.push(blob.slice(Math.max(0, start - offset), stop - offset));
            offset += blockSize;
          }
          return parts.length === 1 ? parts[0] : new Blob(parts);
        }
        return {blob:part, text:async () => (await part()).text(), arrayBuffer:async () => (await part()).arrayBuffer()};
      },
      stream() {
        let offset=0;
        return new ReadableStream({
          async pull(controller) {
            if(offset>=file.size){controller.close();return;}
            const end=Math.min(offset+blockSize,file.size);
            const bytes=await file.slice(offset,end).arrayBuffer();
            controller.enqueue(new Uint8Array(bytes));offset=end;
          },
        });
      },
      async warm(start, end) {
        let offset = Math.floor(start / blockSize) * blockSize;
        const stop = Math.min(end, file.size);
        while (offset < stop) {
          await Promise.all([offset, offset + blockSize].filter(position=>position < stop).map(position=>block(position)));
          offset += blockSize * 2;
        }
      },
      text() {return file.slice(0, file.size).text();},
    };
    return file;
  }
  function companion(trajectory,name,signal) {
    if(typeof name!=='string'||/[\\/\0]/.test(name)||!/\.(?:pdb|gro)$/i.test(name)
       ||!trajectory.topologies?.includes(name))throw Error('拓扑文件名无效');
    const target=new URL(trajectory.url,location.origin);
    const path=target.searchParams.get('path')||'';
    if(!/\.(?:xtc|trr)$/i.test(path)||target.searchParams.get('source')?.startsWith('attachment:'))
      throw Error('拓扑文件地址无效');
    target.searchParams.set('path',path.slice(0,path.lastIndexOf('/')+1)+name);
    return open({name,url:target.href},signal);
  }
  return {open,companion};
})();
