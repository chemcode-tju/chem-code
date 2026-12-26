/* Browser downloads use the already-opened file or authenticated, bounded
 * snapshot ranges. Neither file paths nor raw data go through parent RPC. */
(function(root){
  'use strict';
  let active=null;
  function sourceName(){return originalPick?.name||'';}
  function originalName(input){
    let name=input.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g,'_').replace(/^[. ]+|[. ]+$/g,'')||'structure';
    // A custom dump name can end in an executable suffix. Save its bytes
    // as plain text, preserving known structure names and compound suffixes.
    if(!/^(?:POSCAR|CONTCAR|XDATCAR|CHG|CHGCAR|CHGDIFF|AECCAR[012]|PARCHG|LOCPOT|ELFCAR|dump|data)(?:[_ -][A-Za-z0-9_+-]+)*$|\.(?:(?:ext)?xyz|dump|lammpstrj)(?:\.gz)?$|\.(?:vasp|traj|gro|data|lmp|lammps|trr|xtc|pdb|cif|mmcif|chg|chgcar|chgdiff|parchg|locpot|elfcar|txt)$/i.test(name))
      name+='.txt';
    if(/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name))name='_'+name;
    const encoder=new TextEncoder();
    if(encoder.encode(name).length>220){
      const tail=name.match(/(?:\.[a-z0-9]+)?(?:\.gz)?$/i)[0];
      name='structure'+tail;
    }
    return name;
  }
  function download(name,blob) {
    const link=document.createElement('a');
    const url=URL.createObjectURL(blob);
    link.href=url;link.download=name;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
    return {path:name};
  }
  function cancel(){active?.abort();}
  async function saveOriginal(progress) {
    if(active)throw Error('已有文件正在保存');
    const file=originalPick;
    if(!file)throw Error('请先打开结构');
    const name=originalName(file.name);
    if(file instanceof Blob)return download(name,file);
    const {size,read}=file.original;
    if(!Number.isSafeInteger(size)||size<1)throw Error('无效的导出分块');
    if(size>256*1024*1024)throw Error('文件过大，请使用文件面板下载。');
    const task=active=new AbortController();
    try{
      const chunks=[];
      for(let offset=0;offset<size;){
        const length=Math.min(4*1024*1024,size-offset);
        const blob=await read(offset,length,task.signal);
        if(task.signal.aborted||originalPick!==file)return {cancelled:true};
        if(blob.size!==length)throw Error('轨迹数据块不完整。');
        chunks.push(blob);offset+=length;progress?.(offset,size);
      }
      return download(name,new Blob(chunks,{type:'application/octet-stream'}));
    }catch(error){
      if(task.signal.aborted||originalPick!==file)return {cancelled:true};
      throw error;
    }finally{if(active===task)active=null;}
  }
  function saveStructure(name,text) {
    if(!(typeof text==='string'||text instanceof Blob)||typeof name!=='string'||originalName(name)!==name||
       !/\.(?:xyz|extxyz|vasp)$/i.test(name))throw Error('无效的结构文件名');
    return download(name,text instanceof Blob?text:new Blob([text],{type:'text/plain;charset=utf-8'}));
  }
  root.StructureDownloads={download,saveOriginal,saveStructure,cancel,sourceName};
})(globalThis);
