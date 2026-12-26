/* Export the decoded frame, never the viewport's repeated atoms or camera transform. */
(function(root) {
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const parser=node?require('./parser.js'):root.StructureParser;
  const elements=new Set(parser.elements.slice(1));
  const masks={all:1,selected:2,visible:4};
  const extensions={extxyz:'.extxyz',xyz:'.xyz',vasp:'.vasp'};
  const invalidChars=/[\x00-\x1f\x7f-\x9f<>:"/\\|?*]/;
  const encoder=new TextEncoder();

  function filename(stem,format) {
    const suffix=extensions[format];
    if(!Object.hasOwn(extensions,format))throw Error('不支持的结构导出格式');
    if(stem.toLowerCase().endsWith(suffix))stem=stem.slice(0,-suffix.length);
    if(!stem||stem.trim()!==stem||stem.startsWith('.')||stem.endsWith('.')||invalidChars.test(stem)||
        /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(stem))
      throw Error('请输入有效的文件名，避免路径、首尾空格和首尾句点。');
    if(encoder.encode(stem+suffix).length>220)throw Error('文件名过长，请缩短后重试。');
    return stem+suffix;
  }
  function suggestedStem(name,number) {
    // Leave room for a long frame number, extension and multibyte characters.
    const base=(name||'').split(/[\\/]/).pop().replace(/\.gz$/i,'').replace(/\.[^.]+$/,'');
    let stem='';
    for(const char of base){
      if(stem.length>=60)break;
      stem+=invalidChars.test(char)?'_':char;
    }
    return (stem.replace(/^[.\s]+|[.\s]+$/g,'')||'structure')+'-f'+number;
  }
  function validVector(v) {
    return v?.length===3&&Number.isFinite(v[0])&&Number.isFinite(v[1])&&Number.isFinite(v[2]);
  }
  function hasVolume(cell) {
    if(cell?.length!==3||!cell.every(validVector))return false;
    const [[a,b,c],[d,e,f],[g,h,i]]=cell;
    const determinant=a*(e*i-f*h)-b*(d*i-f*g)+c*(d*h-e*g);
    return Number.isFinite(determinant)&&Math.abs(determinant)>1e-10;
  }

  // One byte per source atom. Copy only membership so a later selection change
  // cannot alter this export. Image selections map back to the same source row.
  function capture(source,{display,selected=[],visible=[],number=1}={}) {
    const length=source?.atoms?.length;
    if(!length||!Number.isSafeInteger(number)||number<1)throw Error('请先打开结构');
    if(display&&display.atoms.length!==length)throw Error('显示坐标与当前帧不匹配，请重新打开导出。');
    const flags=new Uint8Array(length),counts={all:0,selected:0,visible:0};
    for(let i=0;i<length;i++){
      if(source.atoms[i].virtual)continue;
      flags[i]=masks.all;
      counts.all++;
    }
    for(const [scope,indices] of [['selected',selected],['visible',visible]]){
      for(const i of indices){
        if(!Number.isInteger(i)||i<0||i>=length)throw Error('原子范围已变化，请重新打开导出。');
        if(flags[i]&&!(flags[i]&masks[scope])){
          flags[i]|=masks[scope];
          counts[scope]++;
        }
      }
    }
    return {source,display,number,flags,counts};
  }

  function properties(frame,count) {
    const fields=Array.from(frame.fields?.values()||[]);
    // PDB/mmCIF frames expose their identity on each atom instead of a Properties table.
    if(!fields.length&&frame.protein){
      for(const [key,name] of [['id','id'],['sourceId','source_id'],['name','atom_name'],
          ['residue','residue'],['resid','residue_id'],['chain','chain']]){
        if(frame.atoms.some(a=>a[key]!=null&&a[key]!==''))fields.push({key,name,type:'S',width:1});
      }
    }
    const names=new Set(['pos','species','Z']);
    for(const {name,width,type,data,key} of fields){
      if(!name||names.has(name)||/[\s:"'\\=]/.test(name)||!['R','I','L','S'].includes(type)||
          !Number.isSafeInteger(width)||width<1||(!key&&data?.length!==width*frame.atoms.length))
        throw Error('原子属性列无效，无法安全导出。');
      names.add(name);
    }
    // A row number is not an MD identifier. Retain it under a distinct
    // property when exporting part of an otherwise unlabelled frame.
    if(count!==frame.atoms.length&&!['id','atom_id','identifier','source_index'].some(key=>names.has(key)))
      fields.push({name:'source_index',type:'I',width:1,rowNumber:true});
    return fields;
  }

  function extHeader(frame,fields,count,origin) {
    const {cell,info={}}=frame;
    const pbc=frame.pbc||[!!cell,!!cell,!!cell];
    if((cell&&(cell.length!==3||!cell.every(validVector)))||pbc.length!==3||
        !pbc.every(p=>typeof p==='boolean'||p===0||p===1))throw Error('无效晶胞');
    const header=[];
    if(cell)header.push('Lattice="'+cell.map(v=>v.join(' ')).join(' ')+'"');
    header.push('Properties=species:S:1:pos:R:3'+fields.map(f=>':'+f.name+':'+f.type+':'+f.width).join(''));
    header.push('pbc="'+Array.from(pbc,p=>p?'T':'F').join(' ')+'"');
    if(origin.some(v=>v!==0))header.push('cell_origin="'+origin.join(' ')+'"');
    // Preserve units and simulation time. Never attach a whole system's energy
    // or stress to a fragment. Do not leak free-form comments or file paths.
    for(const [key,value] of Object.entries(info)){
      if(!/^[a-z_][\w.-]*$/i.test(key)||/^(?:lattice|properties|pbc|cell_origin)$/i.test(key))continue;
      const text=String(value).trim();
      const numeric=text.length&&text.split(/\s+/).every(v=>Number.isFinite(Number(v)));
      if((numeric&&(count===frame.atoms.length||/^(?:step|time|timestep)$/i.test(key)))||
          (/^(?:source_format|[\w.-]+_units?|units?)$/i.test(key)&&!/[\\\r\n"]/.test(text)))
        header.push(key+'="'+text+'"');
    }
    return header.join(' ');
  }
  function propertyValue(value,type) {
    if(type==='S'){
      const text=String(value??'');
      // ASE splits rows on whitespace even inside quotes. Escape embedded
      // spaces so a label cannot shift an adjacent scientific property.
      return text&&!/[\s"'\\]/.test(text)?text:JSON.stringify(text).replace(/\s/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
    }
    if(Number.isNaN(value)&&(type==='R'||type==='I'||type==='L'))return 'NaN';
    if(type==='L'&&(value===0||value===1))return value?'T':'F';
    if((type==='I'&&Number.isSafeInteger(value))||(type==='R'&&Number.isFinite(value)))return String(value);
    throw Error('原子属性值无效，无法安全导出。');
  }

  function selectiveMask(frame) {
    const fields=frame.fields;
    if(!fields?.size)return null;
    const field=fields.get('move_mask')||fields.get('selective_dynamics');
    if(!field||field.type!=='L'||(field.width!==3&&field.width!==1))return null;
    if(field.data?.length!==field.width*frame.atoms.length)return null;
    return field;
  }

  // Stable species grouping for VASP in two linear passes, with no atom copies.
  function poscar(data,mask,count) {
    const {source,flags,number}=data;
    if(!hasVolume(source.cell))throw Error('POSCAR 需要三维晶胞。');
    const groups=new Map();
    for(let i=0;i<flags.length;i++)if(flags[i]&mask){
      const {elem}=source.atoms[i];
      if(!groups.has(elem))groups.set(elem,{count:0});
      groups.get(elem).count++;
    }
    const order=new Uint32Array(count);
    let start=0;
    for(const group of groups.values()){group.next=start;start+=group.count;}
    for(let i=0;i<flags.length;i++)if(flags[i]&mask)order[groups.get(source.atoms[i].elem).next++]=i;
    const selective=selectiveMask(source);
    const lines=['Atom Lens frame '+number,'1.0',...source.cell.map(v=>v.join(' ')),
      [...groups.keys()].join(' '),[...groups.values()].map(g=>g.count).join(' ')];
    if(selective)lines.push('Selective dynamics');
    lines.push('Cartesian');
    return {header:lines.join('\n'),order,selective};
  }

  // Yield bounded blocks to keep the controls responsive during large exports.
  function* blocks(data,{format='extxyz',scope='all',coordinates='source'}={}) {
    const {source,display,number,flags,counts}=data;
    if(!Object.hasOwn(extensions,format))throw Error('不支持的结构导出格式');
    if(!Object.hasOwn(masks,scope)||!counts[scope])throw Error('所选范围内没有可导出的原子。');
    const frame=coordinates==='source'?source:coordinates==='display'?display:null;
    if(!frame)throw Error('显示坐标与当前帧不匹配，请重新打开导出。');
    const count=counts[scope],mask=masks[scope],origin=source.origin||[0,0,0];
    if(!validVector(origin))throw Error('晶胞原点无效');
    const fields=format==='extxyz'?properties(source,count):[];
    const vasp=format==='vasp'?poscar(data,mask,count):null;
    const header=vasp?vasp.header:count+'\n'+(format==='extxyz'?extHeader(source,fields,count,origin):
      'Atom Lens frame '+number+' | Angstrom');
    const rows=[header],length=vasp?count:flags.length;
    // LAMMPS origins are stored separately from the cell-relative coordinates.
    // Plain XYZ has no cell, so restore its source-space translation explicitly.
    const [ox,oy,oz]=format==='xyz'?origin:[0,0,0];
    let chars=0,done=0;
    for(let j=0;j<length;j++){
      const i=vasp?vasp.order[j]:j;
      if(!(flags[i]&mask))continue;
      const atom=source.atoms[i],point=frame.atoms[i];
      if(!point||point.elem!==atom.elem||point.id!==atom.id||point.serial!==atom.serial)
        throw Error('显示坐标与当前帧不匹配，请重新打开导出。');
      if(!elements.has(atom.elem))throw Error('存在无法写入目标格式的元素，请下载源文件。');
      const x=point.x+ox,y=point.y+oy,z=point.z+oz;
      if(!Number.isFinite(x)||!Number.isFinite(y)||!Number.isFinite(z))throw Error('原子坐标无效，无法导出。');
      let row=(vasp?'':atom.elem+' ')+x+' '+y+' '+z;
      if(vasp?.selective){
        const {width,data:maskData}=vasp.selective;
        if(width===3){
          for(let k=0;k<3;k++){
            const value=maskData[i*3+k];
            if(value!==0&&value!==1)throw Error('原子属性值无效，无法安全导出。');
            row+=value?' T':' F';
          }
        }else{
          const value=maskData[i];
          if(value!==0&&value!==1)throw Error('原子属性值无效，无法安全导出。');
          row+=value?' T T T':' F F F';
        }
      }
      for(const f of fields)for(let k=0;k<f.width;k++){
        const value=f.rowNumber?i+1:f.key?atom[f.key]:f.data[i*f.width+k];
        row+=' '+propertyValue(value,f.type);
      }
      rows.push(row);chars+=row.length;done++;
      if(rows.length>=4096||chars>=262144||done===count){
        yield {text:rows.join('\n')+'\n',done,count};
        rows.length=0;chars=0;
      }
    }
  }

  function serialize(data,options) {
    return Array.from(blocks(data,options),block=>block.text).join('');
  }

  if(node){module.exports={capture,serialize,blocks,hasVolume,filename,suggestedStem};return;}

  const get=id=>document.getElementById('structure-'+id);
  const dialog=get('dialog'),form=get('form'),format=get('format'),scope=get('scope');
  const coordinates=get('coordinates'),name=get('name'),save=get('save'),cancel=get('cancel');
  const options=get('options'),result=get('result'),progress=get('progress'),receipt=get('receipt');
  const originalButton=document.getElementById('source-download');
  const originalNote='保留原始格式和压缩。按打开时的文件长度下载。';
  let session,receiptTimer;

  function current(job) {
    return session===job&&job.generation===readGeneration&&job.doc===doc&&dialog.open;
  }
  function report(text,error=false) {
    result.setAttribute('role',error?'alert':'status');
    result.textContent=text;
  }
  function updatePreview() {
    if(!session||session.original||session.busy)return;
    const {data}=session,{source,number,counts}=data;
    const count=counts[scope.value];
    get('summary').textContent='第 '+number+' 帧 · '+count.toLocaleString()+' 个原子 · Å';
    const suffix=extensions[format.value];
    get('extension').textContent=name.value.toLowerCase().endsWith(suffix)?'':suffix;
    const notes=[];
    if(format.value==='xyz')notes.push('仅保存元素和坐标，不含晶胞或原子属性。');
    else if(format.value==='vasp')notes.push(selectiveMask(source)
      ?'按元素分组，保留 Selective dynamics 原子固定约束，写入三维周期晶胞和笛卡尔坐标。'
      :'按元素分组，写入三维周期晶胞和笛卡尔坐标，不含其他原子属性。');
    else notes.push(source.cell?'保留晶胞、周期边界和已有的原子属性。':'保留已有的原子属性。');
    if(!hasVolume(source.cell))notes.push('POSCAR 需要三维晶胞。');
    if(source.origin?.some(v=>v!==0)&&format.value!=='xyz')
      notes.push(format.value==='extxyz'?'坐标相对晶胞原点，原点另存为 cell_origin。':'坐标相对晶胞原点。');
    if(coordinates.value==='display')notes.push('包含当前的坐标处理（如 Wrap），不含相机旋转。');
    if(counts.all!==source.atoms.length||session.repeated)notes.push('不含虚拟位点或周期副本。');
    get('note').replaceChildren(...notes.map(text=>{
      const line=document.createElement('span');line.textContent=text;return line;
    }));
    let problem='';
    try{filename(name.value,format.value);}catch(error){problem=error.message;}
    name.setAttribute('aria-invalid',String(!!problem));
    if(!count)problem='所选范围内没有可导出的原子。';
    save.disabled=!!problem;
    report(problem,!!problem);
  }

  function notify(path) {
    clearTimeout(receiptTimer);
    receipt.replaceChildren(document.createTextNode('已开始下载'));
    if(path){
      const label=document.createElement('span');
      label.dataset.noI18n='';
      label.textContent=' · '+path.split(/[\\/]/).pop();
      receipt.append(label);
    }
    receipt.hidden=false;
    receiptTimer=setTimeout(()=>{receipt.hidden=true;},3500);
  }
  function transferProgress(job,bytes,total) {
    if(!current(job)||job.cancelled)return;
    if(bytes>=total){
      job.finishing=true;
      cancel.disabled=true;
    }
    progress.max=total;
    progress.value=bytes;
    const units=['B','KiB','MiB','GiB','TiB'];
    const level=Math.min(units.length-1,Math.floor(Math.log2(total)/10));
    const size=n=>(n/1024**level).toFixed(level?1:0);
    report(size(bytes)+' / '+size(total)+' '+units[level]);
  }
  async function prepare(job) {
    const parts=[],settings={format:format.value,scope:scope.value,coordinates:coordinates.value};
    let last=performance.now();
    for(const {text,done,count} of blocks(job.data,settings)){
      parts.push(text);
      if(performance.now()-last<24||done===count)continue;
      progress.max=count;progress.value=done;
      report('正在整理原子… '+Math.floor(100*done/count)+'%');
      await new Promise(resolve=>setTimeout(resolve,0));
      if(!current(job)||job.cancelled)return null;
      last=performance.now();
    }
    return parts.length===1?parts[0]:new Blob(parts);
  }
  async function transfer() {
    const job=session;
    if(!job||job.busy)return;
    if(!current(job)){dialog.close();return;}
    job.busy=true;
    job.cancelled=job.finishing=false;
    options.disabled=save.disabled=true;
    save.hidden=job.original;
    progress.hidden=false;progress.removeAttribute('value');
    report('正在保存…');
    try{
      const onProgress=(bytes,total)=>transferProgress(job,bytes,total);
      let response;
      if(job.original){
        response=await StructureDownloads.saveOriginal(onProgress);
      }else{
        const target=filename(name.value,format.value);
        const text=await prepare(job);
        if(!current(job)||job.cancelled){dialog.close();return;}
        if(frameIndex+1!==job.data.number||frameData!==job.data.source)
          throw Error('当前帧已变化，请重新打开导出。');
        response=await StructureDownloads.saveStructure(target,text,onProgress);
      }
      if(current(job)){
        if(!response.cancelled)notify(response.path);
        dialog.close();
      }
    }catch(error){
      if(current(job)){
        if(job.cancelled)dialog.close();
        else report(error.message,true);
      }
    }finally{
      if(session===job){
        job.busy=false;
        progress.hidden=true;
        options.disabled=cancel.disabled=save.disabled=save.hidden=false;
        if(!current(job)){session=null;dialog.close();}
        else if(job.original)save.textContent='重试';
      }
    }
  }
  function dismiss() {
    if(!session?.busy){dialog.close();return;}
    if(session.cancelled||session.finishing)return;
    session.cancelled=true;
    cancel.disabled=true;
    report('正在取消…');
    StructureDownloads.cancel();
  }
  function open(original) {
    if(session?.busy||dialog.open||!doc||!frameData)return;
    const sourceName=StructureDownloads.sourceName();
    const job={original,doc,generation:readGeneration};
    if(!original){
      stop();
      const scene=views?.scene;
      if(scene?.options.sourceFrame!==frameData)throw Error('显示坐标与当前帧不匹配，请重新打开导出。');
      job.data=capture(frameData,{display:scene.frame,number:frameIndex+1,selected:selection,visible:views.visibleIndices});
      job.repeated=scene.options.repeat?.some(v=>v>1);
      format.value='extxyz';
      format.querySelector('[value="vasp"]').disabled=!hasVolume(frameData.cell);
      const {counts}=job.data;
      for(const item of scope.options)item.disabled=!counts[item.value];
      scope.value=counts.selected?'selected':'all';
      coordinates.value='source';
      name.value=suggestedStem(sourceName,job.data.number);
    }
    session=job;
    receipt.hidden=progress.hidden=true;
    options.hidden=save.hidden=original;
    options.disabled=save.disabled=cancel.disabled=false;
    save.textContent='保存…';
    get('title').textContent=original?'下载源文件':'导出结构';
    get('summary').toggleAttribute('data-no-i18n',original);
    report('');
    if(original){
      get('summary').textContent=sourceName;
      get('note').textContent=originalNote;
    }else updatePreview();
    dialog.showModal();
    if(original)transfer();
  }
  document.getElementById('export-menu').addEventListener('toggle',event=>{
    if(!event.currentTarget.open)return;
    originalButton.disabled=!StructureDownloads.sourceName()||!doc||!frameData;
    get('export').disabled=!doc||!frameData;
  });
  for(const button of [originalButton,get('export')])button.addEventListener('click',()=>{
    try{open(button===originalButton);}catch(error){status(error.message,true);}
  });
  form.addEventListener('submit',event=>{event.preventDefault();if(!save.disabled)transfer();});
  form.addEventListener('input',updatePreview);
  form.addEventListener('change',updatePreview);
  cancel.addEventListener('click',dismiss);
  dialog.addEventListener('cancel',event=>{event.preventDefault();dismiss();});
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    if(session?.busy)dismiss();
    else session=null;
  });
})(globalThis);
