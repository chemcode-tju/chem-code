/* Pair explicit metadata with the current trajectory. FrameStore owns the decoded-frame cache. */
const StructurePaired = (() => {
  async function storeFor(source, note) {
    const store = new StructureTrajectory.FrameStore('preview.extxyz',source);
    await store.get(0);
    return {store,note};
  }


  // Read only explicit, self-contained text topologies. Never follow paths,
  // run a preprocessor, or infer parameters from a force field on the host.
  async function topology(main,includes) {
    const files=[main,...includes],sources=new Map(),seen=new Set();
    if(files.reduce((sum,file)=>sum+file.size,0)>16*1024*1024)throw Error('TOP / ITP 总大小超过 16 MiB。');
    for(const file of files) {
      if(sources.has(file.name))throw Error('请勿选择同名的 TOP / ITP 文件。');
      sources.set(file.name,await file.text());
    }
    const types=new Map(),molecules=new Map(),counts=[];
    let section='',current=null;
    function parse(name) {
      if(seen.has(name))throw Error('TOP 重复包含文件 '+name);
      seen.add(name);
      for(const raw of sources.get(name).split(/\r?\n/)){
        const line=raw.split(';',1)[0].trim();
        if(!line)continue;
        const include=line.match(/^#\s*include\s+"([^/\\"]+\.itp)"$/i);
        if(include){
          if(!sources.has(include[1]))throw Error('请同时选择 '+include[1]);
          parse(include[1]);
          continue;
        }
        if(line.startsWith('#')||line.endsWith('\\'))throw Error('请使用已预处理的 TOP 文件，或只选择 GRO。');
        const header=line.match(/^\[\s*(\w+)\s*\]$/);
        if(header){section=header[1].toLowerCase();continue;}
        const tokens=line.split(/\s+/);
        if(section==='atomtypes'){
          // [bond_type] and [atomic_number] are optional. Mass, charge and
          // particle type are always the three columns before LJ parameters.
          const index=tokens.length-5;
          if(index<1||index>3||types.has(tokens[0]))throw Error('TOP 原子类型定义无效或重复。');
          const number=index>=2&&/^\d+$/.test(tokens[index-1])?Number(tokens[index-1]):null;
          types.set(tokens[0],{number,mass:Number(tokens[index]),charge:Number(tokens[index+1])});
        }else if(section==='moleculetype'){
          if(molecules.has(tokens[0]))throw Error('TOP 分子类型重复。');
          current=[];molecules.set(tokens[0],current);
        }else if(section==='atoms'){
          const [nr,type,resid,residue,atomName]=tokens,defaults=types.get(type);
          const charge=tokens.length>=7?Number(tokens[6]):defaults?.charge;
          const mass=tokens.length>=8?Number(tokens[7]):defaults?.mass;
          if(!current||Number(nr)!==current.length+1||!atomName||tokens.length<6||!Number.isFinite(charge)
             ||!Number.isFinite(mass)||mass<0||tokens.length>8)
            throw Error('TOP 需要连续的原子序号和明确的电荷、质量。');
          current.push({name:atomName,type,resid,residue,number:defaults?.number,charge,mass});
        }else if(section==='molecules'){
          counts.push([tokens[0],Number(tokens[1])]);
        }
      }
    }
    parse(main.name);
    const atoms=[];
    let moleculeId=0;
    for(const [name,count] of counts){
      const molecule=molecules.get(name);
      if(!molecule?.length||!Number.isSafeInteger(count)||count<0||atoms.length+count*molecule.length>1000000)
        throw Error('TOP 分子类型或数量无效。');
      // Residue numbers in a TOP are local to a molecule template. Distinguish
      // its copies while retaining the residue numbering of the GRO coordinates.
      for(let i=0;i<count;i++){
        moleculeId++;
        for(const atom of molecule)atoms.push({...atom,molecule:moleculeId,symbol:element(atom)});
      }
    }
    if(!atoms.length)throw Error('TOP 缺少 [ molecules ] 中的原子顺序。');
    return {atoms};
  }


  function element(atom) {
    if(StructureParser.virtualWater(atom.name,atom.residue))return 'X';
    const symbol=(atom.number>0 && StructureParser.elements[atom.number]) || StructureLammps.massElement(atom.mass);
    if(!symbol || symbol==='X')throw Error('Cannot resolve topology element for '+(atom.name||atom.mass));
    return symbol;
  }

  async function gro(file, atoms) {
    const fmt='gromacs';
    const source=file.openMD ? await file.openMD(fmt) : new StructureMD.MDSource(file,fmt);
    if(!file.openMD)await source.advance(1);
    source.read=async index=>StructureMD.parseGro(await source.raw(index),atoms);
    source.seriesMany=StructureTrajectory.textBatch(file,source);
    source.seriesText=text=>StructureMD.parseGro(text,atoms);
    return storeFor(source,'GRO + TOP');
  }

  // Standard big-endian XDR TRR (GMX_trn_file). Headers index coordinate
  // frames without transferring velocity/force arrays or later coordinates.
  class TrrSource {
    constructor(file, topology, sourceFormat = 'GROMACS TRR'){
      this.pbc=topology.pbc ?? null;this.file=file;this.atoms=topology.atoms;
      this.symbols=topology.symbols || topology.atoms.map(element);
      this.sourceFormat=sourceFormat;this.frames=[];this.offset=0;this.complete=false;
      this.block=null;
    }
    get count(){return this.frames.length;}
    async header(){
      const pos=this.offset;
      if(!this.block || pos+92>this.block.start+this.block.bytes.byteLength){
        const bytes=await this.file.slice(pos,Math.min(this.file.size,pos+65536)).arrayBuffer();
        this.block={start:pos,bytes};
      }
      const view=new DataView(this.block.bytes,pos-this.block.start);
      if(this.file.frozen && view.byteLength<84){this.complete=true;this.incompleteTail=true;this.offset=this.file.size;return;}
      if(view.byteLength<84 || view.getInt32(0)!==1993 || view.getInt32(4)!==13 || view.getInt32(8)!==12 ||
         String.fromCharCode(...new Uint8Array(view.buffer,view.byteOffset+12,12))!=='GMX_trn_file')throw Error('Invalid TRR header at byte '+pos);
      const sizes=Array.from({length:10},(_,i)=>view.getInt32(24+i*4));
      const n=view.getInt32(64), step=view.getInt32(68);
      if(n!==this.symbols.length || !n)throw Error('TRR/topology atom count mismatch: '+n+' / '+this.symbols.length);
      const [ir,e,box,vir,pres,top,sym,x,v,f]=sizes;
      const width=box?box/9:(x||v||f)/(n*3);
      if(![4,8].includes(width) || sizes.some(s=>s<0) || ir||e||top||sym ||
         [box,vir,pres].some(s=>s && s!==9*width) || [x,v,f].some(s=>s && s!==n*3*width))throw Error('Unsupported TRR block layout');
      const start=pos+76+2*width;
      this.offset=start+sizes.reduce((a,b)=>a+b,0);
      if(this.offset>this.file.size){
        if(this.file.frozen){this.complete=true;this.incompleteTail=true;this.offset=this.file.size;return;}
        throw Error('Truncated TRR frame at step '+step);
      }
      this.complete=this.offset===this.file.size;
      if(x){
        StructureTrajectory.addSimulationStep(this,step);
        this.frames.push({step,width,start,box,coords:start+box+vir+pres,n,velocity:v,force:f});
      }
    }
    async advance(limit=256){
      if(this.file.trrIndex){
        const result=await this.file.trrIndex(this.offset,limit);
        if(result.nextOffset<=this.offset&&!result.eof)throw Error('Invalid TRR index progress');
        for(const frame of result.frames){
          if(frame.n!==this.symbols.length)throw Error('TRR/topology atom count mismatch: '+frame.n+' / '+this.symbols.length);
          StructureTrajectory.addSimulationStep(this,frame.step);
          this.frames.push(frame);
        }
        this.offset=result.nextOffset;this.complete=result.eof;
        return;
      }
      for(let i=0;i<limit&&!this.complete;i++)await this.header();
    }
    async read(index){
      const {step,width,start,box,coords,n,velocity=0,force=0}=this.frames[index];
      // TRR stores time (ps) and lambda directly before the data blocks.
      // Read these scalars with the requested frame, including remote
      // indexes which carry only the file offsets and step numbers.
      const vectors=coords+n*3*width;
      const bytes=await this.file.slice(start-2*width,vectors+velocity+force).arrayBuffer();
      const time=width===4?new DataView(bytes).getFloat32(0):new DataView(bytes).getFloat64(0);
      const data=new DataView(bytes,2*width);
      const number=offset=>{
        const value=(width===4?data.getFloat32(offset):data.getFloat64(offset))*10;
        if(!Number.isFinite(value))throw Error('Non-finite TRR coordinate or cell');
        return value;
      };
      const lattice=Array.from({length:box/width},(_,i)=>number(i*width));
      const hasCell=lattice.some(x=>x!==0);
      if(this.pbc?.some(Boolean) && !hasCell)throw Error('Periodic TRR frame is missing its cell');
      const pbc=this.pbc || (hasCell?[true,true,true]:[false,false,false]);
      const atoms=this.atoms.map((atom,i)=>({...atom,id:i+1,elem:this.symbols[i],position:[0,1,2].map(j=>number(coords-start+(3*i+j)*width))}));
      const info={source_format:this.sourceFormat,step};
      if(Number.isFinite(time)){info.time=time;info.time_unit='ps';}
      const extra=[];
      for(const [name,size,offset,unit] of [['velocity',velocity,vectors,'nm/ps'],['forces',force,vectors+velocity,'kJ/(mol nm)']]){
        if(!size)continue;
        info[name+'_unit']=unit;
        extra.push({name,width:3,read:(a,i,k)=>{
          const p=offset-start+(3*i+k)*width;
          return width===4?data.getFloat32(p):data.getFloat64(p);
        }});
      }
      return StructureParser.serializeFrame(atoms,hasCell?[lattice.slice(0,3),lattice.slice(3,6),lattice.slice(6,9)]:null,pbc,info,extra);
    }
  }

  async function open(primary, companions) {
    const file=primary.file, bySuffix=suffix=>companions.filter(f=>f.name.toLowerCase().endsWith(suffix));
    if(primary.format==='gromacs' && companions.length){
      const tops=bySuffix('.top'),includes=bySuffix('.itp');
      if(tops.length!==1 || companions.length!==1+includes.length)throw Error('Select one GRO, one TOP, and its local ITP includes');
      const {atoms}=await topology(tops[0],includes);
      return gro(file,atoms);
    }
    async function readBinaryTopology(label) {
      let symbols,particleMetadata,pdbTemplate,note,sourceFormat;
      const pbc=null;
      if(bySuffix('.tpr').length)throw Error('浏览器不解析 TPR，请选择对应的 GRO 或单模型 PDB。');
      if(companions.length===1&&bySuffix('.pdb').length){
        const pdb=await StructureProtein.open(companions[0],'proteindatabank');
        try{
          if(pdb.store.count!==1)throw Error('请选择只包含一个模型的 PDB 拓扑');
          pdbTemplate=(await pdb.store.get(0)).frame;
          particleMetadata=pdbTemplate.atoms;
          symbols=particleMetadata.map(a=>a.elem);
          note=`${label} + PDB`;sourceFormat=`GROMACS ${label} + PDB`;
        }finally{pdb.store.dispose();}
      }else if(bySuffix('.gro').length===1&&companions.every(f=>/\.(gro|top|itp)$/i.test(f.name))&&bySuffix('.top').length<=1&&(!bySuffix('.itp').length||bySuffix('.top').length)){
        const companion=bySuffix('.gro')[0];
        const groSource=companion.openMD?await companion.openMD('gromacs'):new StructureMD.MDSource(companion,'gromacs');
        if(!companion.openMD)await groSource.advance(1);
        const atoms=bySuffix('.top').length?(await topology(bySuffix('.top')[0],bySuffix('.itp'))).atoms:null;
        const text=StructureMD.parseGro(await groSource.raw(0),atoms);
        particleMetadata=new StructureParser.StructureDocument('preview.extxyz',text).frame(0).atoms;
        symbols=particleMetadata.map(atom=>atom.elem);
        note=atoms?`${label} + GRO + TOP`:`${label} + GRO · 元素按 GRO 原子名识别`;
        sourceFormat=atoms?`GROMACS ${label} + GRO + TOP`:`GROMACS ${label} + GRO`;
      }else throw Error(`请选择 ${label} 和对应的 GRO 或单模型 PDB。`);
      return {symbols,particleMetadata,pdbTemplate,pbc,note,sourceFormat};
    }
    if(primary.format==='trr'){
      const topo=await readBinaryTopology('TRR');
      const source=new TrrSource(file,{atoms:topo.particleMetadata,symbols:topo.symbols,pbc:topo.pbc},topo.sourceFormat);
      source.pdbTemplate=topo.pdbTemplate;
      while(!source.complete&&!source.count)await source.advance(1);
      if(!source.count)throw Error('No coordinate frames in TRR');
      return storeFor(source,topo.note+' · 二进制轨迹需与拓扑原子顺序一致');
    }
    if(primary.format==='xtc'){
      const topo=await readBinaryTopology('XTC');
      const source=new StructureXtc.Source(file,topo.symbols,topo.pbc,topo.particleMetadata,topo.sourceFormat);
      source.pdbTemplate=topo.pdbTemplate;
      await source.advance(1);
      if(!source.count)throw Error('No complete coordinate frames in XTC');
      return storeFor(source,topo.note+' · 二进制轨迹需与拓扑原子顺序一致');
    }
    return null;
  }
  return {open};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=StructurePaired;
