/* Macromolecular coordinates stay in the viewer. Keep residue labels, bonds
 * and secondary structure all the way from the file to the export pane. */
(function(root) {
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const bonds=node?require('./protein-bonds.js'):root.StructureProteinBonds;
  const context=node?require('./context.js'):root.StructureContext;
  const waters=new Set(['HOH','H2O','WAT','DOD','SOL','TIP3','TIP3P','TIP4','TIP4P','TIP5','TIP5P']);
  const backbone=new Set(['N','CA','C','O','OXT','O1','OT1']);
  // Standard nucleotide names supported by the bundled 3Dmol trace renderer.
  const nucleotides=new Set(['A','C','G','U','T','DA','DC','DG','DT']);
  const sequenceColors=[0x3866c8,0x16a1b4,0x4aa56e,0xeeb441,0xd84251];
  const cartoons=new Set(['cartoon','ribbon','trace']);
  const chainColors=[0x209a9c,0xe89543,0x7165bd,0xcd5879,0x4a86cb,0x85aa42,0x955a41,0xbd77b7];
  const secondary={h:0xd85970,s:0xe1a029,c:0x7798b2};

  function unitCell(cryst) {
    if(!cryst)return null;
    const {a,b,c,alpha,beta,gamma}=cryst;
    if(![a,b,c,alpha,beta,gamma].every(n=>Number.isFinite(n)&&n>0))return null;
    if(a===1&&b===1&&c===1&&alpha===90&&beta===90&&gamma===90)return null; // PDB placeholder
    const rad=Math.PI/180,cos=x=>Math.cos(x*rad),sinG=Math.sin(gamma*rad);
    const cx=c*cos(beta),cy=c*(cos(alpha)-cos(beta)*cos(gamma))/sinG;
    const cz2=c*c-cx*cx-cy*cy;
    if(!(cz2>0&&sinG>0))return null;
    return [[a,0,0],[b*cos(gamma),b*sinG,0],[cx,cy,Math.sqrt(cz2)]];
  }

  const chunkSize=1024*1024;
  const missing=value=>!value||value==='.'||value==='?';
  const unquote=value=>value?.replace(/^(['"])(.*)\1$/,'$2');
  const incomplete=()=>Error('mmCIF 原子坐标表不完整');

  // A conformer belongs to a residue, not to each atom independently. In
  // 1EJG, for instance, PRO A 22 and SER B 22 even have different side chains.
  class ModelRows {
    constructor(){this.lines=[];this.alternates=new Map();}
    add(line,alt,key) {
      if(!missing(alt)){
        let group=this.alternates.get(key);
        if(group && group.alt!==alt) {
          if(alt!=='A')return;
          for(const index of group.indices)this.lines[index]=null;
          group=null;
        }
        if(!group)this.alternates.set(key,group={alt,indices:[]});
        group.indices.push(this.lines.length);
      }
      this.lines.push(line);
    }
    text(){return (this.alternates.size?this.lines.filter(Boolean):this.lines).join('\n');}
  }

  // Store only byte ranges for later models. Retain the first model while
  // indexing to avoid a second transfer of single-model files over SSH.
  class ModelIndex {
    constructor(file) {
      this.file=file;this.models=new Map();this.first=new ModelRows();
      this.header=[];this.links=[];
      this.sequence={scheme:new Map(),unmodeled:[],declared:new Map(),links:[],templates:new Map(),ranges:[]};
    }
    add(key,start,end,atom=true) {
      if(!this.models.has(key))this.models.set(key,{ranges:[],count:0});
      const model=this.models.get(key),last=model.ranges.at(-1);
      if(atom&&++model.count>1000000)throw Error('单个模型超过 100 万条原子坐标。');
      if(last?.end===start)last.end=end;
      else model.ranges.push({start,end});
      return key===this.models.keys().next().value?this.first:null;
    }
    async read(index) {
      let rows=index===0?this.first:null;
      if(rows)this.first=null;
      else {
        rows=new ModelRows();
        for(const {start,end} of this.entries[index].ranges){
          const part={size:end-start,slice:(a,b)=>this.file.slice(start+a,start+b)};
          const lines=new StructureTrajectory.ByteLines(part,chunkSize);
          const loop=this.fields&&new AtomLoop(this.fields);
          for(let line; (line=await lines.next());){
            if(loop)loop.consume(line,()=>rows);
            else pdbRow(rows,line.text);
          }
          if(loop?.row.length)throw incomplete();
        }
      }
      const tail=this.fields?'#':[...this.links,'END'].join('\n');
      return this.header.join('\n')+'\n'+rows.text()+'\n'+tail+'\n';
    }
  }

  function pdbRow(rows,text) {
    if(/^TER\b/.test(text))rows.alternates.clear();
    const alt=/^(ATOM  |HETATM)/.test(text)?text[16]?.trim():'';
    rows.add(text,alt,alt?text.slice(21,27):null);
  }
  async function indexPdb(lines,index) {
    let model=0,inside=false;
    for(let line; (line=await lines.next());){
      const {text,start,end}=line;
      if(/^REMARK\s+THIS IS A SIMULATION BOX\b/i.test(text))index.sequence.simulation=true;
      if(/^(?:LINK  |SSBOND)/.test(text)){
        const label=(pos,name)=>[text[pos+4]?.trim()||'',text.slice(pos,pos+3).trim(),
          text.slice(pos+6,pos+11).trim(),name].join(':');
        const symmetry=[text.slice(59,65),text.slice(66,72)].map(x=>x.trim());
        if(symmetry.every(x=>!x||x==='1555')){
          if(text.startsWith('LINK  ')){
            const key=start=>[text[start+9]?.trim()||'',text.slice(start+5,start+8).trim(),
              text.slice(start+10,start+15).trim(),text.slice(start,start+4).trim()].join(':');
            index.sequence.links.push([key(12),key(42)]);
          }else index.sequence.links.push([label(11,'SG'),label(25,'SG')]);
        }
      }
      if(/^MODEL\s/.test(text)){model=Number(text.slice(5).trim())||model+1;inside=true;continue;}
      if(/^ENDMDL/.test(text)){inside=false;continue;}
      if(/^SEQRES\s/.test(text)){
        const chain=text[11]?.trim()||'',declared=index.sequence.declared;
        if(!declared.has(chain))declared.set(chain,[]);
        declared.get(chain).push(...text.slice(19).trim().split(/\s+/));
        continue;
      }
      if(text.startsWith('REMARK 465')){
        const resid=text.slice(21,27).trim(),name=text.slice(15,18).trim();
        if(name&&/^-?\d+[A-Za-z]?$/.test(resid))index.sequence.unmodeled.push({
          resid,name,chain:text[19]?.trim()||'',model:Number(text.slice(11,14).trim())||null
        });
        continue;
      }
      if(/^(HELIX |SHEET )/.test(text)){
        const helix=text.startsWith('HELIX');
        const start=helix?19:21,end=helix?31:32,offset=helix?2:1;
        const chain=text[start]?.trim()||'';
        if(chain===(text[end]?.trim()||''))index.sequence.ranges.push({
          chain,type:helix?'h':'s',first:text.slice(start+offset,start+offset+5).trim(),
          last:text.slice(end+offset,end+offset+5).trim()
        });
      }
      if(/^(CRYST1|HELIX |SHEET |SSBOND|MODRES)/.test(text)){index.header.push(text);continue;}
      if(/^CONECT/.test(text)&&!inside){index.links.push(text);continue;}
      const atom=/^(ATOM  |HETATM)/.test(text);
      if(!atom&&!/^(TER\b|CONECT)/.test(text))continue;
      const rows=index.add(model,start,end,atom);
      if(rows)pdbRow(rows,text);
    }
    if(!index.models.size)throw Error('没有可用的原子坐标');
  }

  // mmCIF rows may wrap, share a line or use quoted atom names. Offsets must
  // still refer to bytes, including when the preamble contains non-ASCII text.
  const encoder=new TextEncoder();
  class AtomLoop {
    constructor(fields) {
      this.fields=fields;this.row=[];
      const col=key=>fields.indexOf(key);
      this.model=col('pdbx_pdb_model_num');this.alt=col('label_alt_id');
      this.chain=col('label_asym_id');this.seq=col('label_seq_id');this.ins=col('pdbx_pdb_ins_code');
      this.authChain=col('auth_asym_id');this.authSeq=col('auth_seq_id');
      this.fallbacks=['asym_id','seq_id','atom_id','comp_id'].map(s=>[col('auth_'+s),col('label_'+s)])
        .filter(([a,b])=>a>=0&&b>=0);
      this.addId=col('id')<0;this.addGroup=col('group_pdb')<0;
    }
    consume({text,start,end},target) {
      const row=this.row;
      const byteAt=i=>start+encoder.encode(text.slice(0,i)).length;
      for(const token of text.matchAll(/"(?:[^"]|"(?=\S))*"|'(?:[^']|'(?=\S))*'|\S+/g)){
        if(token[0][0]==='#')break;
        if(!row.length)this.start=token.index && text.slice(0,token.index).trim()?byteAt(token.index):start;
        // 3Dmol leaves single quotes on simple identifiers such as 'CA'.
        const value=token[0];
        row.push(value[0]==="'"||value[0]==='"'?value.replace(/^(['"])([\w.+*-]+)\1$/,'$2'):value);
        if(row.length!==this.fields.length)continue;
        if(row[0]!=='TER'){
          const next=token.index+token[0].length;
          const stop=text.slice(next).trim()?byteAt(next):end;
          const rows=target(unquote(row[this.model])||'1',this.start,stop);
          if(rows)this.append(rows,row);
        }
        row.length=0;
      }
    }
    append(rows,row) {
      for(const [auth,label] of this.fallbacks)if(missing(row[auth]))row[auth]=row[label];
      const alt=unquote(row[this.alt]);
      const site=missing(alt)?null:[row[this.authChain]??row[this.chain],row[this.authSeq]??row[this.seq],row[this.ins]].join(':');
      if(this.addId)row.push(String(rows.lines.length+1));
      if(this.addGroup)row.push(this.seq>=0&&missing(row[this.seq])?'HETATM':'ATOM');
      rows.add(row.join(' '),alt,site);
    }
  }
  // Preserve author positions (including insertion codes) separately from
  // the dense polymer order. The scheme can precede or follow _atom_site.
  function addSite(sequence,keys,row){
    const get=k=>unquote(row[keys.indexOf(k)]);
    const pick=(value,fallback='')=>missing(value)?fallback:value;
    const chain=pick(get('pdb_strand_id'),pick(get('asym_id')));
    const name=pick(get('mon_id'),'UNK'),seq=get('seq_id');
    const resid=pick(get('pdb_seq_num'),pick(get('auth_seq_num')))+pick(get('pdb_ins_code'));
    if(!sequence.scheme.has(chain))sequence.scheme.set(chain,[]);
    sequence.scheme.get(chain).push({resid,name,seq});
  }
  // Keep only the chemical and display annotations needed by the viewer.
  // Symmetry mates are not expanded, so links to different images are skipped.
  function annotation(sequence,{kind,keys,row}){
    if(kind==='pdbx_poly_seq_scheme')return addSite(sequence,keys,row);
    const get=key=>{
      const v=unquote(row[keys.indexOf(key)]);
      return missing(v)?'':v;
    };
    if(kind==='chem_comp_bond'){
      const name=get('comp_id'),a=get('atom_id_1'),b=get('atom_id_2');
      if(!name||!a||!b)return;
      if(!sequence.templates.has(name))sequence.templates.set(name,[]);
      sequence.templates.get(name).push([a,b]);
      return;
    }
    const field=(prefix,name)=>get(prefix+'_auth_'+name)||get(prefix+'_label_'+name);
    const position=prefix=>field(prefix,'seq_id')+get('pdbx_'+prefix+'_pdb_ins_code');
    if(kind==='struct_conn'){
      if(!/^(covale|disulf|metalc|modres)/i.test(get('conn_type_id')))return;
      const endpoints=[];
      for(const prefix of ['ptnr1','ptnr2']){
        const symmetry=get(prefix+'_symmetry');
        if(symmetry&&symmetry!=='1_555')return;
        endpoints.push([field(prefix,'asym_id'),field(prefix,'comp_id'),
          position(prefix),field(prefix,'atom_id')].join(':'));
      }
      sequence.links.push(endpoints);
      return;
    }
    const chain=field('beg','asym_id');
    if(chain!==field('end','asym_id'))return;
    if(kind==='struct_conf'&&!/^HELX/i.test(get('conf_type_id')))return;
    sequence.ranges.push({chain,type:kind==='struct_conf'?'h':'s',first:position('beg'),last:position('end')});
  }
  function applyRanges(frame,sequence){
    if(!sequence.ranges.length||!frame.protein)return;
    const chains=context.groups(frame).chains;
    const positions=new Map(),annotated=new Set();
    for(const {chain,first,last,type} of sequence.ranges){
      const residues=chains.get(chain);
      if(!residues)continue;
      if(!positions.has(chain))positions.set(chain,new Map(residues.map((r,i)=>[r.resid,i])));
      const lookup=positions.get(chain),start=lookup.get(first),end=lookup.get(last);
      if(start==null||end==null||start>end)continue;
      if(!annotated.has(chain)){
        for(const r of residues)for(const i of r.indices){
          const a=frame.atoms[i];a.ss='c';a.ssbegin=a.ssend=false;
        }
        annotated.add(chain);
      }
      for(let k=start;k<=end;k++)for(const i of residues[k].indices){
        const a=frame.atoms[i];a.ss=type;a.ssbegin=k===start;a.ssend=k===end;
      }
    }
  }
  async function indexCif(lines,index) {
    const fields=[],cell=[];
    let loop=null,inLoop=false,multiline=false,done=false;
    let table=null;
    function finish(){
      if(table?.scalar&&table.row.length===table.keys.length)annotation(index.sequence,table);
      table=null;
    }
    const target=index.add.bind(index);
    for(let line; (line=await lines.next());){
      let text=line.text.trim();
      if((!loop||done)&&line.text.startsWith(';')){
        if(!multiline&&table){
          table.row.push('?');
          if(!table.scalar&&table.row.length===table.keys.length){
            annotation(index.sequence,table);table.row=[];
          }
        }
        multiline=!multiline;continue;
      }
      if(multiline||!text)continue;
      if(text.startsWith('#')){if(text==='#')finish();continue;}
      if(loop&&/^(?:loop_|stop_|data_|_)/i.test(text))done=true;
      if(done&&/^data_/i.test(text))break;
      const tag=text.match(/^_(pdbx_poly_seq_scheme|chem_comp_bond|struct_conn|struct_conf|struct_sheet_range)\.(\S+)(?:\s+(.*))?$/i);
      if(tag){
        const kind=tag[1].toLowerCase();
        if(table&&kind!==table.kind)finish();
        table??={kind,keys:[],row:[],scalar:false};
        table.keys.push(tag[2].toLowerCase());
        if(tag[3]){table.scalar=true;table.row.push(tag[3]);}
        inLoop=false;continue;
      }
      if(table){
        if(/^(?:loop_|stop_|data_|_)/i.test(text))finish();
        else{
          for(const token of text.match(/"(?:[^"]|"(?=\S))*"|'(?:[^']|'(?=\S))*'|\S+/g)||[]){
            if(token[0]==='#')break;
            table.row.push(token);
            if(!table.scalar&&table.row.length===table.keys.length){
              annotation(index.sequence,table);table.row=[];
            }
          }
          continue;
        }
      }
      if(/^_cell\.(?:length_[abc]|angle_alpha|angle_beta|angle_gamma)\s+/i.test(text))cell.push(text);
      if(done)continue;
      if(!loop){
        if(/^loop_(?:\s|$)/i.test(text)){inLoop=true;text=text.slice(5).trimStart();}
        while(inLoop&&/^_atom_site\./i.test(text)){
          const tag=text.split(/\s+/,1)[0];
          fields.push(tag.slice(11).toLowerCase());
          text=text.slice(tag.length).trimStart();
        }
        if(!text||text.startsWith('#'))continue;
        inLoop=false;
        if(!fields.length)continue;
        if(!fields.includes('label_atom_id'))return false;
        if(!['cartn_x','cartn_y','cartn_z'].every(key=>fields.includes(key)))throw incomplete();
        loop=new AtomLoop(fields);
        const prefix=line.text.slice(0,line.text.trimEnd().length-text.length);
        line={...line,start:line.start+encoder.encode(prefix).length,text};
      }
      if(/^(?:loop_|stop_|data_|_)/i.test(text))throw incomplete();
      loop.consume(line,target);
    }
    finish();
    if(!fields.length)return false;
    if(!loop||loop.row.length||!index.models.size)throw incomplete();
    index.fields=fields;
    const columns=fields.slice();
    if(loop.addId)columns.push('id');
    if(loop.addGroup)columns.push('group_pdb');
    index.header=['data_model',...cell,'loop_',...columns.map(f=>'_atom_site.'+f)];
    return true;
  }

  function decode(text,format,sequence) {
    const cif=format==='cif';
    // Keep explicit CONECT and secondary-structure annotations. 3Dmol's
    // distance pass would run before we resolve 1HH1, MW, etc.
    const parsed=$3Dmol.GLModel.parseMolData(text,format,{keepH:true,altLoc:'*',doAssembly:false,assignBonds:false});
    const atoms=parsed[0];
    if(!atoms?.length||atoms.some(a=>![a.x,a.y,a.z].every(Number.isFinite)))throw Error('没有可用的原子坐标');
    const chains=new Map(),residues=new Map();
    let hasWater=false,hasLigand=false,hasHydrogen=false;
    const columns=cif?Array.from(text.matchAll(/^_atom_site\.(\S+)/gm),m=>m[1]):[];
    const codeIndex=columns.indexOf('pdbx_pdb_ins_code'),idIndex=columns.indexOf('id');
    // HETATM can also describe part of the polymer. For example, 1EMA has
    // four MSE residues and a chromophore without a conventional C-alpha.
    const seqIndex=columns.indexOf('label_seq_id'),modified=new Set();
    if(!cif)for(const [line] of text.matchAll(/^MODRES .+$/gm))
      modified.add([line[16]?.trim(),line.slice(18,23).trim(),line.slice(12,15).trim()].join(':'));
    const lines=cif?text.slice(text.lastIndexOf('_atom_site.')).split('\n'):null;
    const elementIndex=columns.indexOf('type_symbol');
    const boundaries=new Set();
    if(!cif&&text.includes('\nTER')){
      let count=0;
      for(const [record] of text.matchAll(/^(?:ATOM  |HETATM|TER\b)/gm)){
        if(record==='TER')boundaries.add(count);
        else count++;
      }
    }
    let lastWater=null,part=0;
    const segments=new Map();
    for(const [index,a] of atoms.entries()) {
      const fields=cif?lines[index+1].split(' '):null;
      if(boundaries.has(index))part++;
      if(boundaries.size)a.part=part;
      a.chain=(a.chain||'').trim();
      a.resi=Number(a.resi);
      a.icode=(cif?fields[codeIndex]:a.icode)?.trim().replace(/^[.?]$/,'')||'';
      a.name=a.atom||a.elem;
      a.residue=a.resn||'';
      const field=a.pdbline?.slice(12,16);
      a.elem=bonds.element(a.name,a.residue,cif?fields[elementIndex]:a.pdbline?.slice(76,78),a.hetflag,field);
      a.resid=Number.isFinite(a.resi)?String(a.resi)+a.icode:'';
      a.sourceId=cif?fields[idIndex]??index+1:a.serial;
      a.id=[a.chain,a.residue,a.resid,a.name].join(':');
      a.index=index;
      const authorKey=[a.chain,a.resid,a.resn].join(':');
      const polymerSite=a.hetflag&&(cif?!missing(fields[seqIndex]):modified.has(authorKey));
      a.kind=waters.has(a.resn)?'water':polymerSite?'modified':a.hetflag?'ligand':'other';
      if(boundaries.size&&(a.kind==='other'||polymerSite)){
        // Some simulations reuse a blank chain ID and restart numbering
        // after TER. Keep their sequences, picks and bond inference separate.
        if(!segments.has(a.chain))segments.set(a.chain,new Map());
        const parts=segments.get(a.chain);
        if(!parts.has(part))parts.set(part,parts.size);
        if(parts.get(part)){
          a.segment=(a.chain||'?')+'#'+(parts.get(part)+1);
          a.id=[a.segment,a.residue,a.resid,a.name].join(':');
        }
      }
      const key=a.segment?[a.segment,a.resid,a.resn].join(':'):authorKey;
      if(a.kind==='water'){
        hasWater=true;
        if(!lastWater||lastWater.key!==key||lastWater.names.has(a.name))lastWater={key,first:index,names:new Set()};
        lastWater.names.add(a.name);
        a.residueKey='water:'+lastWater.first;
        // Solvent residue numbers in simulation boxes can roll over.
        if(sequence.simulation)a.id+=':'+a.sourceId;
        if(/^(?:MW|M|EP[12]?|LP[12]?)$/i.test(a.name)){a.elem='X';a.virtual=true;a.mass=0;}
      }else lastWater=null;
      if(a.kind==='other'&&/^(NA|CL|ZN|MG|CA|LI|BR|CU|FE)[+-]\d?$/i.test(a.residue)){
        const symbol=a.residue.slice(0,2);
        a.elem=symbol[0].toUpperCase()+symbol[1].toLowerCase();a.kind='ligand';
      }
      if(a.kind==='ligand')hasLigand=true;
      if(bonds.hydrogen(a.elem))hasHydrogen=true;
      if(a.kind!=='other'&&a.kind!=='modified'){a.ss='c';a.ssbegin=a.ssend=false;continue;}
      if(!a.resid)continue;
      if(!residues.has(key))residues.set(key,{atoms:[],ca:false,oxygen:false,nucleic:false});
      const residue=residues.get(key);
      residue.atoms.push(a);
      if(a.atom==='CA'&&a.elem==='C')residue.ca=true;
      if(['O','O1','OT1'].includes(a.atom)&&a.elem==='O')residue.oxygen=true;
      if(nucleotides.has(a.resn)&&(a.atom==='P'||a.atom==="C4'"||a.atom==='C4*'))residue.nucleic=true;
    }
    for(const residue of residues.values()){
      if(!residue.ca&&!residue.nucleic&&!residue.atoms.some(atom=>atom.kind==='modified'))continue;
      const chain=residue.atoms[0].segment??residue.atoms[0].chain;
      if(!chains.has(chain))chains.set(chain,{name:chain,index:chains.size,count:0,oxygen:0});
      const group=chains.get(chain);
      if(residue.nucleic)group.polymer=residue.atoms[0].resn.startsWith('D')?'DNA':'RNA';
      for(const atom of residue.atoms){
        atom.kind=residue.nucleic?'nucleic':residue.ca?'protein':'modified';
        atom.ordinal=group.count;
      }
      group.count++;
      if(residue.oxygen)group.oxygen++;
    }
    const cell=unitCell(parsed.modelData?.[0]?.cryst);
    const groups=[...chains.values()];
    const defaultStyle=atoms.length<=50000&&groups.some(c=>c.oxygen>=2)?'cartoon':'trace';
    const protein=groups.some(c=>c.count>=2)?{chains,hasWater,hasLigand,hasHydrogen,defaultStyle,sequence,
      md:!!sequence.simulation}:null;
    const frame={atoms,cell,pbc:[!!cell,!!cell,!!cell],protein};
    applyRanges(frame,sequence);
    bonds.assign(frame,sequence);
    return frame;
  }

  async function open(file,format) {
    const cif=format==='cif';
    if(cif&&file.convert&&/_atom_site_fract_[xyz]\b/i.test(await file.slice(0,8192).text()))return null;
    // Only small files keep a verbatim source tab. Reuse these bytes for the
    // index as well, so host files need just one request after classification.
    const small=file.size<=chunkSize?new Blob([await file.slice(0,file.size).arrayBuffer()]):null;
    const index=new ModelIndex(small||file);
    const lines=new StructureTrajectory.ByteLines(index.file,chunkSize);
    if(cif){
      if(!await indexCif(lines,index))return null; // conventional crystal CIF uses ASE
    }else await indexPdb(lines,index);
    index.entries=Array.from(index.models.values());
    const modelNumbers=Array.from(index.models.keys(),(key,i)=>Number(key)||i+1);
    const source={count:index.entries.length,complete:true,original:await small?.text(),modelCoordinates:!small,modelNumbers,
      read:i=>index.read(i),decode:part=>decode(part,cif?'cif':'pdb',index.sequence)};
    const store=new StructureTrajectory.FrameStore(file.name,source,{maxFrames:4});
    await store.get(0);
    return {name:file.name,store,note:cif?'mmCIF · Å':'PDB · Å'};
  }

  function colorFor(atom,chain,scheme,elementColor) {
    if(scheme==='element')return elementColor;
    if(scheme==='structure')return secondary[atom.ss]??secondary.c;
    if(scheme==='sequence'){
      const fraction=atom.ordinal/Math.max(1,chain.count-1);
      const stops=sequenceColors;
      const i=Math.min(3,Math.floor(fraction*4)),t=fraction*4-i;
      return [16,8,0].reduce((color,shift)=>{
        const a=(stops[i]>>shift)&255,b=(stops[i+1]>>shift)&255;
        return color|(Math.round(a+(b-a)*t)<<shift);
      },0);
    }
    return chainColors[chain.index%chainColors.length];
  }

  const distance2=(a,b)=>(a.x-b.x)**2+(a.y-b.y)**2+(a.z-b.z)**2;
  // 3Dmol joins adjacent residue numbers even across TER and wrapped boxes.
  // Use contiguous renderer-only chain IDs. Never renumber the source model.
  function segmentCartoons(atoms,rules){
    let current,previous,segment=0,length=0;
    function marker(a){
      if(a.style.stick||a.style.sphere)return;
      const radius=a.style.cartoon.thickness||.34;
      a.style.sphere={radius,color:a.style.cartoon.color};
      rules[a.index].markerRadius=radius;
    }
    function end(){
      if(length===1)marker(previous.anchor);
      length=0;previous=null;
    }
    function flush(){
      if(!current)return;
      const {members,anchor,chain}=current;
      if(!anchor){
        end();
        for(const a of members){marker(a);delete a.style.cartoon;}
        return;
      }
      const nucleic=anchor.kind==='nucleic';
      const style=anchor.style.cartoon;
      if(!nucleic&&style.style!=='trace'&&!members.some(a=>a.atom==='O'&&distance2(a,anchor)<3.6**2)){
        // Missing/hidden carbonyl oxygen cannot define a ribbon plane.
        for(const a of members)a.style.cartoon.style='trace';
      }
      const prev=previous?.anchor;
      if(!prev||chain!==previous.chain||anchor.part!==prev.part||anchor.gapBefore||anchor.kind!==prev.kind||
        anchor.ordinal!==prev.ordinal+1||style.style!==prev.style.cartoon.style||
        style.ribbon!==prev.style.cartoon.ribbon||distance2(anchor,prev)>(nucleic?9.5:5.5)**2){
        end();segment++;
      }
      for(const a of members){
        a.chain=chain+'\x1f'+segment;
        a.reschain=segment;a.resi=anchor.ordinal+1;a.rescode=a.chain+':'+a.resi;
      }
      previous=current;length++;
    }
    for(const a of atoms){
      if(!a.style.cartoon)continue;
      if(!current||current.chain!==a.chain||current.ordinal!==a.ordinal){
        flush();current={chain:a.chain,ordinal:a.ordinal,members:[]};
      }
      current.members.push(a);
      if(a.name===(a.kind==='nucleic'?'P':'CA'))current.anchor=a;
    }
    flush();end();
  }

  function visibleConnectivity(atoms,rules,total){
    const visible=new Array(total);
    for(const a of atoms)visible[a.index]=a;
    for(const a of atoms){
      const targets=[],orders=[];
      let joined=false;
      for(let k=0;k<a.bonds.length;k++){
        const b=visible[a.bonds[k]];
        // A bond across a periodic boundary is real, but a rod spanning
        // the displayed cell is not. Rebuilding the chain restores it.
        if(!b||distance2(a,b)>4**2)continue;
        targets.push(b.index);orders.push(a.bondOrder[k]||1);
        if(b.style.stick)joined=true;
      }
      a.bonds=targets;a.bondOrder=orders;
      if(a.style.stick&&!joined&&!a.style.sphere&&!a.style.cartoon){
        // A water oxygen can lose its last visible bond when H is hidden.
        const radius=Math.max(.19,StructureAppearance.radius(a.elem)*(rules[a.index].scale??1)*.45);
        a.style.sphere={radius,color:a.style.stick.color};
        rules[a.index].markerRadius=radius;
      }
    }
  }

  function prepare(frame,options,rules,selected=[]) {
    const settings=options.protein, {chains}=frame.protein, atoms=[],indices=[],palettes=new Map(),local=options.local;
    const picked=new Set(selected),expanded=new Set();
    if(!local&&picked.size&&picked.size<=128){
      const {at}=context.groups(frame);
      for(const i of picked)if(at[i])for(const k of at[i].indices)expanded.add(k);
    }
    for(const [index,atom] of frame.atoms.entries()){
      const rule=rules[index], kind=atom.kind, chain=chains.get(atom.segment??atom.chain);
      const filtered=settings.chain!==null&&(atom.segment??atom.chain)!==settings.chain;
      const nucleic=kind==='nucleic',polymer=kind==='protein'||nucleic;
      const near=local?.members.has(index),target=local?.centers.has(index);
      const cartoon=polymer&&(local||cartoons.has(rule.style))&&chain.count>1;
      const trace=cartoon&&(nucleic||rule.style==='trace'||chain.oxygen<2);
      const detail=expanded.has(index);
      const isBackbone=trace?atom.name===(nucleic?'P':'CA'):backbone.has(atom.name);
      const hydrogen=bonds.hydrogen(atom.elem);
      if(atom.virtual||!rule.visible||hydrogen&&!settings.hydrogens){rule.visible=false;continue;}
      if(local){
        rule.visible=!!near||(!local.only&&polymer&&isBackbone&&!filtered);
      }else if(filtered || (kind==='water'&&!settings.water) || (kind==='ligand'&&!settings.ligands) ||
        (cartoon&&!settings.sidechains&&!isBackbone&&!detail))rule.visible=false;
      if(!rule.visible)continue;
      if(!palettes.has(rule.palette))palettes.set(rule.palette,StructureAppearance.palette(rule.palette,$3Dmol.elementColors));
      const elementColor=palettes.get(rule.palette)[hydrogen?'H':atom.elem]??0xff1493;
      const color=rule.color??(polymer?colorFor(atom,chain,options.display?.overrides.get(index)?.palette?'element':settings.color,elementColor):
        (kind==='ligand'||kind==='modified')&&atom.elem==='C'?0xc58939:elementColor);
      const style={},radius=StructureAppearance.radius(hydrogen?'H':atom.elem)*(rule.scale??options.scale);
      if(local){
        if(isBackbone&&polymer&&!local.only)style.cartoon={color:0x9baabc,style:trace?'trace':'default',ribbon:!trace,thickness:.17,opacity:.32};
        if(near){
          const accent=target||kind==='ligand'||kind==='modified';
          const marked=picked.has(index)&&!target;
          const localColor=rule.color??(atom.elem==='C'?(marked?0x12b7a6:accent?0xe0993f:0x7d95a1):elementColor);
          const metal=kind==='ligand'&&/^(Zn|Fe|Cu|Mg|Mn|Co|Ni|K|Ca|Na|Cd|Pt|Ag|Au)$/.test(atom.elem);
          const size=hydrogen?.14:kind==='water'?.29:metal||!atom.bonds?.length?Math.max(.4,radius*.48):accent?.26:.16;
          style.sphere={radius:size,color:localColor};
          if(!metal||atom.bonds.length)style.stick={radius:metal?.065:kind==='water'?.085:accent||marked?.17:.115,color:localColor};
          rule.markerRadius=size;
          rule.noRing=picked.size>1;
        }else rule.markerRadius=.25;
      }else if(cartoon) {
        if(isBackbone){
          style.cartoon={color:rule.color??(picked.has(index)?0x13ac9b:color),style:trace?'trace':'default',arrows:!trace,
            ribbon:rule.style==='ribbon',thickness:trace?.34:.4};
        }
        if(settings.sidechains)style.stick={radius:.12,color:rule.color??(isBackbone?color:elementColor)};
        rule.markerRadius=trace?.38:.55;
        if(detail){
          const tint=rule.color??(atom.elem==='C'?0x12a695:elementColor);
          style.stick={radius:.16,color:tint};
          style.sphere={radius:.19,color:tint};
          rule.markerRadius=.19;
        }
        rule.noRing=picked.size>1;
      }else{
        const mode=cartoons.has(rule.style)?'ballstick':rule.style;
        if(mode!=='stick'||!atom.bonds.length)style.sphere={radius:radius*(mode==='sphere'?1:.45),color};
        if(mode!=='sphere')style.stick={radius:mode==='stick'?.16:.11,color};
        rule.markerRadius=style.sphere?.radius??.19;
      }
      // addAtoms remaps the source bond indices for this subset. Cartoon
      // tessellation mutates its working copy, never the frame-store atoms.
      const label=cartoon&&!nucleic&&['O1','OT1'].includes(atom.name)?'O':atom.atom;
      if(rule.sizeFactor){
        if(style.stick)style.stick.radius*=rule.sizeFactor;
        if(style.cartoon)style.cartoon.thickness*=rule.sizeFactor;
      }
      atoms.push({...atom,index,atom:label,chain:atom.segment??atom.chain,hetflag:polymer?false:atom.hetflag,style});indices.push(index);
    }
    segmentCartoons(atoms,rules);
    visibleConnectivity(atoms,rules,frame.atoms.length);
    return {atoms,indices};
  }

  const api={open,prepare,cartoons,secondary,visibleConnectivity};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.StructureProtein=api;
})(typeof window!=='undefined'?window:globalThis);
