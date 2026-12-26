/* A column contract shared by the inspector, renderer, charts and MCP.
 * Raw names remain case-sensitive. A colon selects a component, @ prefixes
 * computed fields. Values refer to the input coordinates, never the camera. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const spatial=node?require('./spatial.js'):root.StructureSpatial;
  const metrics=node?require('./metrics.js'):root.StructureMetrics;
  const geometry=node?require('./geometry.js'):root.StructureGeometry;
  const finite=Number.isFinite;
  const numeric=value=>{
    const token=String(value).trim().replace(/,$/,'').replace(/[dD]/,'e');
    return token===''?NaN:Number(token);
  };
  const axes=['x','y','z'];
  const rawKey=name=>name.startsWith('@')?'@'+name:name;
  const component=(width,k)=>width===3?axes[k]:String(k+1);
  const builtin=[
    ['@element','元素','S'],['@index','序号','I'],['@position','坐标','R',3,'Å'],
    ['@cn','配位数','I'],['@gained','新增邻居','I'],['@lost','失去邻居','I'],
    ['@deltaCN','配位变化','I'],['@displacement','位移','R',3,'Å']
  ];
  const catalogs=new WeakMap();
  function catalog(frame){
    if(catalogs.has(frame))return catalogs.get(frame);
    const fields=[];
    for(const {name,width,type} of frame.fields?.values()||[]){
      const unit=frame.info?.[name+'_unit']||frame.info?.[name+'_units']||'';
      fields.push({key:rawKey(name),label:name,type,width,unit,source:'atom'});
    }
    const names=new Map(fields.map(f=>[f.key,f]));
    for(const [name,label,type] of [['mass','质量','R'],['charge','电荷','R'],['type','类型','S'],
      ['residue','残基','S'],['chain','链','S'],['name','原子名','S'],['b','B factor','R']]){
      if((!names.has(name)||type==='R'&&names.get(name).type==='S')&&
        frame.atoms.some(a=>a[name]!=null&&a[name]!==''&&(type==='S'||finite(a[name]))))
        fields.push({key:'@atom/'+name,label,width:1,type,source:'metadata',unit:name==='mass'?'u':name==='charge'?'e':''});
    }
    for(const [key,label,type,width=1,unit=''] of builtin)
      fields.push({key,label,type,width,unit,source:'derived'});
    for(const [name,value] of Object.entries(frame.info||{})){
      if(!['pbc','Lattice','Properties','properties','cell_origin'].includes(name)&&finite(numeric(value)))
        fields.push({key:'@frame/'+name,label:name,type:'R',width:1,unit:frame.info[name+'_unit']||frame.info[name+'_units']||'',source:'frame'});
    }
    catalogs.set(frame,fields);
    return fields;
  }
  function describe(frame,key){
    if(typeof key!=='string')return null;
    const [base,part,extra]=key.split(':');
    if(extra!==undefined)return null;
    const field=catalog(frame).find(f=>f.key===base);
    if(!field)return null;
    let k=null;
    if(part!==undefined&&part!=='norm'){
      k=field.width===3&&axes.includes(part)?axes.indexOf(part):Number(part)-1;
      if(!Number.isInteger(k)||k<0||k>=field.width)return null;
    }
    if((field.type==='S'&&part==='norm')||(field.width===1&&part))return null;
    return {...field,base,key,component:k,category:field.type==='S'};
  }
  function describeKey(frame,key){
    const def=describe(frame,key);
    if(!def)return key;
    const suffix=def.width===1?'':def.component==null?' |·|':' · '+component(def.width,def.component);
    return def.label+suffix+(def.unit?' ('+def.unit+')':'');
  }
  function canonical(frame,key){
    const def=key&&describe(frame,key);
    if(!def)return key;
    return def.component==null?def.base:def.base+':'+component(def.width,def.component);
  }
  const validCells=new WeakMap();
  function periodic(frame){
    if(!frame.cell||!frame.pbc?.some(Boolean)||frame.protein&&!frame.protein.md)return false;
    if(!validCells.has(frame)){
      // Some otherwise usable XYZ files carry a zero placeholder lattice.
      // Avoid making atom selection fail by enabling MIC automatically.
      try{geometry.basis(frame.cell,frame.pbc);validCells.set(frame,true);}
      catch{validCells.set(frame,false);}
    }
    return validCells.get(frame);
  }
  function image(frame,on=periodic(frame)){
    if(!on)return v=>v;
    if(!frame.cell||!frame.pbc?.some(Boolean))throw Error('缺少周期晶胞');
    return geometry.nearestImage(frame.cell,frame.pbc);
  }
  const indices=frame=>frame.atoms.map((_,i)=>i);

  // Count *identities* lost or gained, including multiplicity for primitive
  // cells. No artificial change when a stable atom ID crosses a cell face.
  const neighborCache=new WeakMap();
  function neighbors(frame,cutoff,elem='*',pbc=periodic(frame)){
    if(!(finite(cutoff)&&cutoff>0&&cutoff<=100))throw Error('截断半径无效');
    if(pbc&&(!frame.cell||!frame.pbc?.some(Boolean)))throw Error('缺少周期晶胞');
    const key=JSON.stringify([cutoff,elem,pbc]);
    const cached=neighborCache.get(frame);
    if(cached?.key===key)return cached;
    const include=a=>!a.virtual&&(elem==='*'||elem===a.elem);
    const grid=spatial.grid(frame,cutoff,include,pbc?frame.pbc:[]);
    const counts=new Int32Array(frame.atoms.length);
    for(let i=0;i<counts.length;i++)if(!frame.atoms[i].virtual)grid.visit(i,()=>counts[i]++);
    const value={key,counts,grid};
    neighborCache.set(frame,value);return value;
  }
  function changes(frame,reference,cutoff,elem='*',pbc=periodic(frame)){
    if(!reference)throw Error('请先设置参考结构');
    const order=metrics.correspondence(frame,reference,indices(frame));
    const then=neighbors(reference,cutoff,elem,pbc),now=neighbors(frame,cutoff,elem,pbc);
    const gained=new Int32Array(order.length),lost=new Int32Array(order.length),delta=new Int32Array(order.length);
    for(const [i,k] of order.entries()){
      if(frame.atoms[i].virtual)continue;
      const before=new Map();
      then.grid.visit(k,j=>before.set(j,(before.get(j)||0)+1));
      now.grid.visit(i,j=>{
        const id=order[j],n=before.get(id)||0;
        if(n)before.set(id,n-1);else gained[i]++;
      });
      delta[i]=now.counts[i]-then.counts[k];lost[i]=gained[i]-delta[i];
    }
    return {'@gained':gained,'@lost':lost,'@deltaCN':delta};
  }
  function pool(frame,context={}){
    const cache=new Map(),{cutoff=3.05,neighbor='*',reference}=context;
    const n=frame.atoms.length;
    const get=key=>{
      if(cache.has(key))return cache.get(key);
      const def=describe(frame,key);
      if(!def)throw Error('本帧没有这个属性 · '+key);
      const {base,width,component:k,category}=def;
      let data;
      const source=frame.fields?.get(base.startsWith('@@')?base.slice(1):base);
      if(def.source==='atom')data=source.data;
      else if(def.source==='frame')data=[numeric(frame.info[base.slice(7)])];
      else if(def.source==='metadata'){
        const name=base.slice(6);
        data=category?frame.atoms.map(a=>a[name]):Float64Array.from(frame.atoms,a=>a[name]??NaN);
      }
      else if(base==='@element')data=frame.atoms.map(a=>a.elem);
      else if(base==='@index')data=Float64Array.from(frame.atoms,(_,i)=>i+1);
      else if(base==='@position'){
        data=metrics.coordinates(frame,indices(frame));
      }else if(base==='@cn')data=neighbors(frame,cutoff,neighbor,context.periodic).counts;
      else if(base==='@displacement'){
        data=context.displacement;
        if(data===null)throw Error('请先匹配参考结构中的原子');
        if(!data&&reference){
          const mapping=metrics.correspondence(frame,reference,indices(frame));
          const nearest=image(frame,context.periodic);
          const shift=axes.map((_,k)=>(frame.origin?.[k]??0)-(reference.origin?.[k]??0));
          data=new Float64Array(n*3);
          for(let i=0;i<n;i++){
            const a=frame.atoms[i],b=reference.atoms[mapping[i]];
            data.set(nearest([a.x-b.x+shift[0],a.y-b.y+shift[1],a.z-b.z+shift[2]]),3*i);
          }
        }
        if(!data)throw Error('请先设置参考结构');
      }else{
        if(!cache.has('changes:'))cache.set('changes:',changes(frame,reference,cutoff,neighbor,context.periodic));
        data=cache.get('changes:')[base];
      }
      let values=data;
      if(width!==1){
        if(category&&k===null)throw Error('请选择字符串分量');
        values=category?new Array(n):new Float64Array(n);
        for(let i=0;i<n;i++){
          if(k!==null)values[i]=data[i*width+k];
          else{
            let sum=0;
            for(let j=0;j<width;j++)sum+=data[i*width+j]**2;
            values[i]=Math.sqrt(sum);
          }
        }
      }
      const item={...def,data,values};cache.set(key,item);return item;
    };
    return {get,frame};
  }

  const ramps={
    viridis:[0x440154,0x46327e,0x365c8d,0x277f8e,0x1fa187,0x4ac16d,0xa0da39,0xfde725],
    coolwarm:[0x315caa,0x689fda,0xb6d8ef,0xe8e6dc,0xf3b590,0xdc694e,0xa71936],
    magma:[0x130d34,0x481078,0x842681,0xc53e72,0xf96e5a,0xfeb078,0xfcfdbf],
    gray:[0x252933,0xf2f4f6]
  };
  const classes=[0x268780,0xc67528,0x5e72c4,0xbb5787,0x73a44b,0x9158af,0x108abb,0xd54a35,0x947343,0x607787,
    0x926955,0x57b1a4,0xe0ae45,0x9392d3,0xd78b9a,0x9dbb41,0xc087bf,0x6cb8dd,0xf2895e,0x647440];
  function categoryColor(value,assigned){
    if(assigned.has(value))return assigned.get(value);
    let hash=2166136261;
    for(const ch of value)hash=Math.imul(hash^ch.codePointAt(0),16777619);
    // Reserve distinct colors for common classes across the whole trajectory.
    // Never retain an unbounded set of labels (e.g. string atom identifiers).
    if(assigned.size<classes.length){
      const used=new Set(assigned.values());
      let k=(hash>>>0)%10;
      while(used.has(classes[k]))k=(k+1)%(assigned.size<10?10:classes.length);
      assigned.set(value,classes[k]);
      return classes[k];
    }
    hash=Math.imul(hash^(hash>>>16),0x7feb352d);
    return ((hash^(hash>>>15))&0xbfbfbf)+0x202020;
  }
  const clamp=t=>Math.max(0,Math.min(1,t));
  function ramp(name,t){
    const stops=ramps[name]||ramps.viridis;
    const x=clamp(t)*(stops.length-1),k=Math.min(stops.length-2,Math.floor(x)),a=stops[k],b=stops[k+1];
    let rgb=0;
    for(let shift=0;shift<=16;shift+=8){
      const start=a>>shift&255,end=b>>shift&255;
      rgb|=Math.round(start+(end-start)*(x-k))<<shift;
    }
    return rgb;
  }
  function domain(values,spec={},atoms){
    let min=Infinity,max=-Infinity,count=0;
    for(let i=0;i<values.length;i++){
      const x=values[i];if(!finite(x)||atoms?.[i]?.virtual)continue;
      if(x<min)min=x;if(x>max)max=x;count++;
    }
    if(!count)throw Error('本帧没有有效数值');
    const palette=spec.palette&&spec.palette!=='auto'?spec.palette:(spec.min??min)<0&&(spec.max??max)>0?'coolwarm':'viridis';
    if(palette==='coolwarm'&&spec.min==null&&spec.max==null&&min<0&&max>0){
      max=Math.max(-min,max);min=-max;
    }
    min=spec.min??min;max=spec.max??max;
    if(!finite(min)||!finite(max)||max<min)throw Error('请检查属性范围');
    return {min,max,count,palette};
  }
  function maskFor(field,rule){
    const {min,max,equals}=rule;
    if(field.source==='frame')throw Error('请选择逐原子属性');
    if(field.category&&(min!=null||max!=null))throw Error('分类属性请按类别筛选');
    if(!field.category&&equals!=null)throw Error('数值属性请按范围筛选');
    if((min??-Infinity)>(max??Infinity))throw Error('请检查属性范围');
    return Uint8Array.from(field.values,v=>field.category?
      v!=null&&(equals==null||String(v)===String(equals)):finite(v)&&v>=(min??-Infinity)&&v<=(max??Infinity));
  }
  function map(frame,settings,context={}){
    const n=frame.atoms.length,source=pool(frame,{...context,cutoff:settings.cutoff??context.cutoff,neighbor:settings.neighbor??context.neighbor});
    const output={errors:[]};
    for(const name of ['filter','color','size','vector']){
      const spec=settings[name];
      if(!spec?.field)continue;
      try{
        const data=source.get(spec.field);
        if(data.source==='frame')throw Error('请选择逐原子属性');
        if(name==='filter'){output.mask=maskFor(data,spec);continue;}
        if(name==='vector'){
          if(data.category||data.width!==3||data.component!==null)throw Error('请选择三分量矢量');
          output.vector={...spec,data:data.data};continue;
        }
        if(data.category){
          if(name==='size')throw Error('请选择数值属性');
          const categories=new Map(),assigned=context.classColors??new Map();
          // Stable even when two files list the very same sites in reverse.
          if(assigned.size<classes.length){
            const batch=new Set();
            for(const v of data.values)if(v!=null&&v!==''){
              batch.add(String(v));if(batch.size>=classes.length)break;
            }
            for(const key of [...batch].sort())categoryColor(key,assigned);
          }
          output.colors=Int32Array.from(data.values,v=>{
            if(v==null||v==='')return -1;
            const name=String(v),color=categoryColor(name,assigned);
            if(categories.size<classes.length)categories.set(name,color);
            return color;
          });
          const only=settings.filter?.field===spec.field?settings.filter.equals:null;
          if(only!=null&&!categories.has(only))categories.set(only,categoryColor(only,assigned));
          output.legend={categories:new Map([...categories].sort(([a],[b])=>a.localeCompare(b))),field:spec.field,only};continue;
        }
        const limits=domain(data.values,name==='size'?{...spec,palette:'viridis'}:spec,frame.atoms);
        const unit=x=>limits.min===limits.max?.5:clamp((x-limits.min)/(limits.max-limits.min));
        if(name==='color'){
          output.colors=Int32Array.from(data.values,x=>finite(x)?ramp(limits.palette,unit(x)):0x90959f);
          output.legend={...limits,field:spec.field};
        }else{
          const small=spec.small??.5,large=spec.large??1.65;
          if(!(small>0&&large>=small&&large<=10))throw Error('请检查尺寸范围');
          output.sizeDomain=limits;
          output.sizes=Float32Array.from(data.values,x=>finite(x)?small+(large-small)*unit(x):1);
        }
      }catch(error){
        output.errors.push(error.message);
        // A missing field must never silently turn a selective filter into "all".
        if(name==='filter')output.mask=new Uint8Array(n);
      }
    }
    return output;
  }
  const api={catalog,describe,describeKey,canonical,component,numeric,periodic,image,neighbors,changes,pool,domain,maskFor,map,ramp,ramps,indices};
  if(node)module.exports=api;else root.StructureFields=api;
})(typeof window!=='undefined'?window:globalThis);
