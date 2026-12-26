/* The public analysis contract uses one-based frame and atom numbers. Raw
 * data and DOM objects never cross the bridge; results are paginated. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const F=node?require('./fields.js'):root.StructureFields;
  const L=node?require('./layers.js'):root.StructureLayers;
  const G=node?require('./geometry.js'):root.StructureGeometry;
  const S=node?require('./series.js'):root.StructureSeries;
  const SASA=node?require('./sasa.js'):root.StructureSASA;
  const M=node?require('./metrics.js'):root.StructureMetrics;
  const C=node?require('./context.js'):root.StructureContext;
  const W=node?require('./water-ions.js'):root.StructureWaterIons;
  const D=node?require('./density.js'):root.StructureDensity;
  const {frameCounts}=node?require('./trajectory-store.js'):root.StructureTrajectory;
  const translate=s=>node?require('./i18n.js').translate(s):root.StructureI18n.translate(s,'en');
  const real=(frame,i)=>frame.atoms[i]&&!frame.atoms[i].virtual;
  const one=i=>i+1;
  // One-frame queries and bounded ranges work even while the rest of the
  // trajectory is being indexed. Never scan a long run just to read frame 1.
  function requiredFrames(args,current=1){
    const spec=args.analysis;
    const series=['property','geometry','trails','rdf','rmsd','rmsf','sasaSeries'].includes(spec?.kind);
    if(args.indexAll||series&&spec.last==null)return Infinity;
    return Math.max(args.frame??current,spec?.reference??1,series?spec.last:1);
  }
  const bounded=value=>typeof value==='string'?value.slice(0,256):value;
  function page(items,args,max=1024){
    const offset=args.offset??0,limit=Math.min(max,args.limit??Math.min(128,max));
    return {total:items.length,offset,items:items.slice(offset,offset+limit)};
  }
  function select(frame,rule={},context={}){
    if(rule.clear)return [];
    if(rule.indices&&rule.ids)throw Error('Choose atom indices or IDs, not both.');
    let order;
    if(rule.indices)order=rule.indices.map(n=>n-1);
    else if(rule.ids){
      const ids=M.idMap(frame.atoms);
      if(!ids)throw Error('This structure has no atom IDs.');
      const lookup=new Map([...ids].map(([key,index])=>[String(key),index]));
      order=rule.ids.map(id=>lookup.get(String(id)));
    }else order=M.scope(frame,'all');
    if(order.some(i=>!Number.isSafeInteger(i)||!real(frame,i)))throw Error('Invalid atom index or ID.');
    if(rule.ids||rule.indices)if(new Set(order).size!==order.length)throw Error('Repeated atom index or ID.');
    const checks=[['elements','elem'],['chains','chain'],['residues','residue'],['residueIds','resid'],['names','name']]
      .filter(([key])=>rule[key]).map(([key,prop])=>[new Set(rule[key]),prop]);
    let mask;
    if(rule.filter){
      const data=F.pool(frame,{...context,...rule}).get(rule.filter.field);
      if(data.source==='frame')throw Error('A per-atom field is required for filtering.');
      mask=F.maskFor(data,rule.filter);
    }
    const hits=order.filter(i=>(!mask||mask[i])&&checks.every(([set,prop])=>set.has(String(frame.atoms[i][prop]??''))));
    return rule.expand?C.expand(frame,hits,rule.expand):hits;
  }
  function describe(frame,fieldOffset=0){
    const counts=new Map(),chains=new Set();
    for(const a of frame.atoms){
      if(a.virtual)continue;
      counts.set(a.elem,(counts.get(a.elem)||0)+1);
      if(a.chain!=null&&a.chain!=='')chains.add(String(a.chain));
    }
    const list=F.catalog(frame);
    const columns=list.slice(fieldOffset,fieldOffset+128).map(d=>({...d,label:bounded(d.source==='atom'||d.source==='frame'?d.label:translate(d.label)),
      unit:bounded(d.unit),key:bounded(d.key)}));
    return {atomCount:frame.atoms.length,elements:Object.fromEntries(counts),cell:frame.cell||null,pbc:frame.pbc,
      origin:frame.origin,coordinates:'Å',time:S.timeOf(frame),protein:!!frame.protein,chains:[...chains].slice(0,128),
      volume:frame.volume?.blocks.map(({label,unit,shape,min,max,integral})=>({label,unit,shape,min,max,integral})),
      fieldCount:list.length,fieldOffset,fields:columns};
  }
  function inspect(frame,ids,args,context={}){
    const rows=page(ids,args,256);
    const source=F.pool(frame,context);
    const columns=(args.fields||[]).map(k=>source.get(k));
    const atoms=rows.items.map(i=>{
      const {elem,id,name,chain,residue,resid,x,y,z}=frame.atoms[i];
      const position=[x,y,z].map((v,k)=>v+(frame.origin?.[k]??0));
      const values=columns.map(d=>{
        if(d.source==='frame')return d.values[0];
        if(d.width===3&&d.component==null&&d.key===d.base)return Array.from(d.data.slice(3*i,3*i+3),bounded);
        return bounded(d.values[i]);
      });
      return {index:i+1,element:elem,id:bounded(id),name:bounded(name),chain:bounded(chain),residue:bounded(residue),
        residueId:bounded(resid),position,values};
    });
    return {...describe(frame,args.fieldOffset),matched:rows.total,offset:rows.offset,columns:args.fields||[],atoms};
  }
  function pack(result,args){
    const {kind,label,axisName,axisUnit,unit,samples,dr,bulk,pair}=result;
    if(kind==='trails'){
      const sample=page(result.frames,args,Math.max(1,Math.floor(2048/result.points.length)));
      const slice=p=>p.slice(sample.offset,sample.offset+sample.items.length);
      return {kind,unit:'Å',sampleStride:result.stride,step:result.step,periodic:result.periodic,
        atoms:result.selected.map(one),total:sample.total,offset:sample.offset,frames:sample.items.map(one),
        times:result.times&&slice(result.times),timeUnit:result.timeUnit,paths:result.points.map(slice),
        lengths:result.lengths,displacement:result.displacement,siteElement:result.siteElement,
        sites:result.sites?.map(list=>slice(list).map(s=>s&&({...s,id:bounded(s.id)})))};
    }
    const {items,total,offset}=page(result.values,args);
    const stats={valid:0,min:Infinity,max:-Infinity,mean:0};
    for(const v of result.values)if(Number.isFinite(v)){
      stats.valid++;stats.mean+=(v-stats.mean)/stats.valid;
      stats.min=Math.min(stats.min,v);stats.max=Math.max(stats.max,v);
    }
    const rms=result.metricsResult;
    const fit=rms?{reference:rms.external?'external':rms.ref+1,scope:rms.measure,mode:rms.mode,
      align:rms.align,fitAtoms:rms.fit,pbcMode:rms.periodic||'raw',breaks:rms.breaks||0}:undefined;
    return {kind,label:translate(label),field:result.field,op:result.op,category:result.category,axisName:translate(axisName),axisUnit,unit,samples,dr,bulk,pair,stats,total,offset,fit,
      axis:result.axis.slice(offset,offset+items.length),values:items,frames:result.frames?.slice(offset,offset+items.length).map(one)};
  }
  function alignment(options,frame,ids){
    return {mode:options.mode||'raw',match:options.match||'identity',periodic:options.periodic??false,
      scope:options.scope||'all',source:frame,selected:ids.slice(),pairs:options.pairs?.map(([a,b])=>[a-1,b-1])};
  }
  async function query(store,args,hooks={}){
    const frameNumber=args.frame??1;
    const frame=(await store.get(frameNumber-1)).frame;
    const spec=args.analysis,kind=spec?.kind;
    const ref=async()=>hooks.reference||(await store.get((spec?.reference??1)-1)).frame;
    const needsReference=[args.selection?.filter?.field,...(args.fields||[])].some(k=>/^@(displacement|gained|lost|deltaCN)(:|$)/.test(k));
    const context={reference:needsReference?await ref():hooks.reference,cutoff:spec?.cutoff,neighbor:spec?.neighbor,periodic:spec?.periodic};
    const ids=args.selection?select(frame,args.selection,context):hooks.selected??M.scope(frame,'all');
    if((spec?.scope==='selected'||spec?.align==='selected')&&(!args.selection&&!hooks.selected||!ids.length))
      throw Error('A selected group requires a non-empty selection.');
    // A streaming/conversion store can use an internal parser name such as preview.extxyz.
    const meta={name:bounded(hooks.sourceName||store.name),frame:frameNumber,...frameCounts(store),matched:ids.length};
    if(!spec)return {...meta,...inspect(frame,ids,args,context)};
    const entries=(items,extra={})=>({...meta,kind,...extra,...page(items,args)});
    if(kind==='sasa'){
      const scope=spec.scope??(args.selection?'selected':'all');
      const result=SASA.analyze(frame,{...spec,scope},ids);
      const {indices,unit,exposed,probe,points,radii,periodic,environment}=result;
      const sample=page(indices,args,512);
      await hooks.plot?.({kind,result},ids,scope);
      return {...meta,kind,area:result.total,unit,exposed,probe,points,radii,periodic,environment,side:result.side,axis:result.axis,
        total:sample.total,offset:sample.offset,items:sample.items.map(i=>SASA.row(frame,result,i))};
    }
    if(kind==='neighbors'){
      const {cutoff=3.05,neighbor='*',periodic}=spec;
      const reference=await ref();
      const changes=F.changes(frame,reference,cutoff,neighbor,periodic);
      const {counts,grid}=F.neighbors(frame,cutoff,neighbor,periodic);
      const sample=page(ids,args,128);
      const items=sample.items.map(i=>{
        const neighbors=[];
        grid.visit(i,(j,d2)=>{if(neighbors.length<64)neighbors.push({atom:j+1,distance:Math.sqrt(d2)});});
        return {atom:i+1,count:counts[i],gained:changes['@gained'][i],lost:changes['@lost'][i],delta:changes['@deltaCN'][i],
          neighbors,truncated:neighbors.length<counts[i]};
      });
      return {...meta,kind,cutoff,neighbor,unit:'Å',total:sample.total,offset:sample.offset,items};
    }
    if(kind==='alignment'){
      const fit=L.align(frame,await ref(),alignment({...spec,mode:spec.mode||'rigid'},frame,ids));
      const sample=page(ids,args);
      return {...meta,kind,unit:'Å',count:fit.count,rmsd:fit.rmsd,total:sample.total,offset:sample.offset,
        items:sample.items.map(i=>({atom:i+1,referenceAtom:fit.mapping[i]>=0?fit.mapping[i]+1:null,
          displacement:Array.from(fit.displacement.slice(3*i,3*i+3))}))};
    }
    if(kind==='water'){
      const {entries:sites,counts,ignored}=W.analyze(frame,{cutoff:spec.cutoff,scope:args.selection?new Set(ids):null});
      return entries(sites.map(({kind,index,oxygens,hydrogens,delta,gap})=>({kind,atom:index+1,
        oxygens:oxygens.map(one),hydrogens:hydrogens.map(one),delta,gap})),{counts,ignored});
    }
    if(kind==='section'){
      if(!spec.section)throw Error('A plane definition is required.');
      const coordinateSpace=spec.coordinateSpace??(hooks.displayFrame?'display':'source');
      if(coordinateSpace==='display'&&!hooks.displayFrame)throw Error('Display coordinates require a mounted viewer session.');
      const positions=coordinateSpace==='display'?hooks.displayFrame(frame):coordinateSpace==='wrapped'?G.wrap(frame):frame;
      const {mask,normal,level}=L.section(positions,spec.section);
      return entries(ids.filter(i=>mask[i]).map(one),{normal,level,coordinateSpace,unit:'Å'});
    }
    if(kind==='volume'){
      const channel=spec.channel??1,axis=spec.axis??2,block=frame.volume?.blocks[channel-1];
      if(!block)throw Error('No such volume channel.');
      const profile=D.profile(block,frame.cell,axis);
      return entries(Array.from(profile.values,(value,i)=>({position:i*profile.step,value})),
        {unit:block.unit,distanceUnit:'Å',label:block.label,channel,axis,integral:block.integral});
    }
    if(kind==='contacts'){
      if(!ids.length||!args.selection&&!hooks.selected)throw Error('Select central atoms for the contact search.');
      const local=C.environment(frame,{source:frame,seeds:ids,radius:spec.cutoff??5,water:true});
      if(!local)throw Error('No local environment.');
      const items=frame.protein?local.contacts.map(({seed,index,distance})=>({seed:one(seed),atom:one(index),distance})):
        Array.from(local.members,one);
      return entries(items,{unit:'Å',members:local.members.size,cutoff:spec.cutoff??5});
    }
    if(['trails','geometry'].includes(kind)&&!args.selection&&!hooks.selected)throw Error('Provide the atom selection in measurement order.');
    const rms=kind==='rmsd'||kind==='rmsf';
    const standard=rms&&frame.protein?(M.scope(frame,'ca').length?'ca':'backbone'):'all';
    const scope=spec.scope??(args.selection?'selected':standard);
    const reconnect=!!(frame.protein?.md&&F.periodic(frame));
    if(spec.pbcMode==='whole'&&!reconnect)throw Error('Whole-chain RMS requires periodic protein MD.');
    const periodic=rms?(spec.pbcMode==='raw'?false:spec.pbcMode??spec.periodic??(reconnect?'whole':false)):spec.periodic;
    const result=await S.analyze(store,frame,ids,{...spec,scope,periodic,axis:kind==='sasaSeries'?spec.axis:spec.timeAxis,
      alignment:spec.mode&&kind==='property'?alignment(spec,frame,ids):undefined},hooks);
    await hooks.plot?.(result,ids,scope);
    return {...meta,...pack(result,args)};
  }
  const api={select,query,inspect,pack,describe,alignment,requiredFrames,frameCounts};
  if(node)module.exports=api;else root.StructureQuery=api;
})(typeof window!=='undefined'?window:globalThis);
