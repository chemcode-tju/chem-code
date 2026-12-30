/* Sample an indexed trajectory without retaining decoded frames. The viewer,
 * a mounted MCP session and the local batch reader use exactly this code.
 * Public ranges are one based and inclusive. Internal atom indices are zero based. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const fields=node?require('./fields.js'):root.StructureFields;
  const layers=node?require('./layers.js'):root.StructureLayers;
  const selection=node?require('./selection.js'):root.StructureSelection;
  const metrics=node?require('./metrics.js'):root.StructureMetrics;
  const geometry=node?require('./geometry.js'):root.StructureGeometry;
  const spatial=node?require('./spatial.js'):root.StructureSpatial;
  const sasa=node?require('./sasa.js'):root.StructureSASA;
  const paths=node?require('./paths.js'):root.StructurePaths;
  const finite=Number.isFinite;

  function range(store,spec){
    if(store.complete===false&&spec.last==null)throw Error('正在索引轨迹…');
    const {first=1,last=store.count,step=1}=spec;
    if(![first,last,step].every(Number.isSafeInteger)||first<1||first>last||last>store.count||step<1)
      throw Error('请检查起止帧和步长');
    return {first:first-1,last:last-1,step,count:1+Math.floor((last-first)/step)};
  }
  function timeOf(frame){
    const info=frame.info||{};
    for(const key of ['time_ps','time_fs','time_ns','time','Time','TIME']){
      if(info[key]==null||String(info[key]).trim()==='')continue;
      const time=fields.numeric(info[key]);
      if(!finite(time))continue;
      const unit=key.split('_')[1]||info.time_unit||info.time_units||(/^GROMACS /.test(info.source_format||'')?'ps':'');
      return {time,unit};
    }
    return {time:NaN,unit:''};
  }
  function reduce(field,subset,op='mean',mask,category){
    if(field.category&&op!=='count')throw Error('分类属性仅支持计数');
    if(category!=null&&!field.category)throw Error('请选择分类属性');
    const values=field.values;
    if(field.source==='frame')return values[0];
    let count=0,sum=0,minimum=Infinity,maximum=-Infinity;
    const n=subset?subset.length:values.length;
    for(let j=0;j<n;j++){
      const i=subset?subset[j]:j,x=values[i];
      if(mask&&!mask[i])continue;
      if(field.category){
        if(x!=null&&x!==''&&(category==null||String(x)===category))count++;
        continue;
      }
      if(!finite(x))continue;
      count++;sum+=op==='rms'?x*x:x;
      if(x<minimum)minimum=x;
      if(x>maximum)maximum=x;
    }
    if(op==='count')return count;
    if(!count)return NaN;
    switch(op){
      case 'min':return minimum;
      case 'max':return maximum;
      case 'sum':return sum;
      case 'rms':return Math.sqrt(sum/count);
      case 'mean':return sum/count;
      default:throw Error('不支持的统计方法');
    }
  }
  function radialLimit(frame){
    if(!fields.periodic(frame)||!frame.pbc.every(Boolean))return null;
    return .5/Math.max(...geometry.basis(frame.cell).reciprocal.map(v=>Math.hypot(...v)));
  }

  // Bin directed A->B pairs. Average normalized shells per snapshot so NPT
  // trajectories use their instantaneous volume. No bulk g(r) for open cells.
  class Radial {
    constructor(source,spec){
      const {a='*',b='*',bins=100,rMax=5,periodic=fields.periodic(source)}=spec;
      if(!(finite(rMax)&&rMax>0&&rMax<=100&&Number.isInteger(bins)&&bins>=1&&bins<=4096))
        throw Error('请检查最大半径和分箱数');
      this.a=a;this.b=b;this.bins=bins;this.periodic=periodic;this.rMax=rMax;
      this.bulk=!!(periodic&&source.pbc?.every(Boolean)&&source.cell);
      this.values=new Float64Array(bins);this.n=0;
      this.axis=Array.from(this.values,(_,k)=>(k+.5)*rMax/bins);
    }
    add(frame,subset){
      const {a,b,bins,rMax,periodic,bulk}=this;
      if(periodic&&(!frame.cell||!frame.pbc?.some(Boolean)||bulk!==frame.pbc.every(Boolean)))throw Error('周期边界发生变化');
      let volume=0;
      if(bulk){
        const limit=radialLimit(frame);
        if(!limit||rMax>limit+1e-10)throw Error('最大半径超过半晶胞高度 · '+(Math.floor(limit*1000)/1000)+' Å');
        const [x,y,z]=frame.cell;
        volume=Math.abs(layers.dot(x,layers.cross(y,z)));
      }
      const matches=(atom,element)=>!atom.virtual&&(element==='*'||atom.elem===element);
      const include=atom=>matches(atom,b);
      let na=0,nb=0,overlap=0;
      for(const atom of frame.atoms)if(include(atom))nb++;
      const grid=spatial.grid(frame,rMax,include,periodic?frame.pbc:[]);
      const counts=new Float64Array(bins);
      const tally=(j,d2)=>{
        // Half-open intervals [r, r+dr), including coincident distinct atoms.
        const k=Math.floor(Math.sqrt(d2)*bins/rMax);
        if(k<bins)counts[k]++;
      };
      for(let s=0;s<(subset?.length??frame.atoms.length);s++){
        const i=subset?subset[s]:s,atom=frame.atoms[i];
        if(!matches(atom,a))continue;
        na++;if(include(atom))overlap++;
        grid.visit(i,tally);
      }
      const pairs=na*nb-overlap;
      if(!na||!nb||(bulk&&!pairs))throw Error('没有匹配的原子对');
      for(let i=0;i<bins;i++){
        const shell=4*Math.PI/3*(rMax/bins)**3*((i+1)**3-i**3);
        this.values[i]+=bulk?counts[i]*volume/(pairs*shell):counts[i]/na;
      }
      this.n++;
    }
    result(){
      return {kind:'rdf',label:this.bulk?'g(r)':'每个中心的邻居数',bulk:this.bulk,
        axis:this.axis,axisName:'r',axisUnit:'Å',unit:'',samples:this.n,
        values:Array.from(this.values,v=>v/this.n),pair:[this.a,this.b],dr:this.rMax/this.bins};
    }
  }

  const geometryLabels=['','','距离','夹角','二面角'];
  async function analyze(store,source,selected,spec,hooks={}){
    const {kind='property',field,scope='all',category,op=category!=null?'count':'mean',periodic=fields.periodic(source)}=spec;
    const {first,last,step,count}=range(store,spec);
    const pathCount=count+Number((last-first)%step!==0);
    const isMetric=kind==='rmsd'||kind==='rmsf';
    if(!['property','geometry','trails','rdf','rmsd','rmsf','sasaSeries'].includes(kind))throw Error('不支持的分析类型');
    if(kind==='geometry'&&!(selected.length>=2&&selected.length<=4))throw Error('请按顺序选择 2–4 个原子');
    const atomScope=['geometry','trails'].includes(kind)?'selected':scope;
    const subset=atomScope==='all'&&!isMetric?null:metrics.scope(source,atomScope,selected);
    if(subset&&(!subset.length||subset.some(i=>!source.atoms[i])))throw Error('没有可用的分析原子');
    const idMap=subset?metrics.idMap(source.atoms):null;
    const mapTo=frame=>subset?metrics.correspondence(source,frame,subset,idMap):null;
    const radial=kind==='rdf'?new Radial(source,spec):null;
    const trail=kind==='trails'?new paths.Trail(source,subset,pathCount,{...spec,periodic}):null;
    const needsRef=isMetric||[field,spec.filter?.field].some(key=>/^@(displacement|gained|lost|deltaCN)(:|$)/.test(key));
    let reference=hooks.reference,metric,measure,align;
    if(needsRef&&!reference){
      const index=(spec.reference??1)-1;
      if(!Number.isSafeInteger(index)||index<0||index>=store.count)throw Error('请检查参考帧');
      reference=(await store.get(index)).frame;
    }
    if(isMetric){
      measure=mapTo(reference);
      align=spec.align&&spec.align!=='same'&&spec.align!==scope?metrics.correspondence(source,reference,metrics.scope(source,spec.align,selected),idMap):measure;
      if((spec.mode||'rigid')==='rigid'&&align.length<3)throw Error('刚体拟合至少需要 3 个原子，请扩大拟合组或改用仅平移');
      metric=new metrics.Analysis(reference,{measure,align,mode:spec.mode||'rigid',periodic:spec.periodic??false});
    }
    let label=kind==='geometry'?geometryLabels[selected.length]:isMetric?'RMSD':field;
    let unit=kind==='geometry'?(selected.length===2?'Å':'°'):isMetric?'Å':'';
    const frames=[],values=[],times=[];
    let lastYield=Date.now(),definition,filterDefinition;
    const changed=(a,b)=>a&&['width','source','type','unit'].some(k=>a[k]!==b[k]);
    // Path lengths and changes of periodic image are evaluated at file
    // resolution. Always keep the requested endpoint, even off-stride.
    const increment=trail?1:step;
    const end=trail?last:first+(count-1)*step;
    const read=store.seriesReader?.(end,increment)??(i=>store.get(i));
    for(let index=first;index<=end;index+=increment){
      hooks.frame?.(index);
      if(hooks.cancelled?.())throw Error('已取消');
      const {frame}=await read(index);
      if(hooks.cancelled?.())throw Error('已取消');
      const ids=isMetric?null:mapTo(frame);
      if(trail){
        // Walk even unsampled frames before decimation. A sampled jump of
        // several cells otherwise changes the direction of the trajectory.
        const keep=(index-first)%(step*trail.stride)===0||index===end;
        trail.add(frame,ids,index,keep,keep?timeOf(frame):null);
      }else if(radial)radial.add(frame,ids);
      else{
        let value=NaN;
        if(kind==='sasaSeries'){
          const options={...spec,periodic,scope:ids?'selected':'all'};
          value=sasa.analyze(frame,options,ids??[]).total;unit='Å²';label='SASA';
        }else if(metric)value=metric.add(frame);
        else if(kind==='geometry')value=selection.measurement(frame.atoms,ids,fields.image(frame,periodic));
        else if(fields.describe(frame,field)&&(!spec.filter?.field||fields.describe(frame,spec.filter.field))){
          const context={reference,periodic,cutoff:spec.cutoff,neighbor:spec.neighbor};
          if(spec.alignment&&[field,spec.filter?.field].some(key=>/^@displacement(:|$)/.test(key)))
            context.displacement=layers.align(frame,reference,spec.alignment).displacement;
          const pool=fields.pool(frame,context),data=pool.get(field);
          if(changed(definition,data))throw Error('属性类型或单位发生变化');
          definition=data;label=data.label+(data.width>1?(data.component==null?' |·|':' · '+fields.component(data.width,data.component)):'');
          unit=op==='count'&&data.source!=='frame'?'':data.unit;
          let mask=null;
          if(spec.filter?.field){
            const filterData=pool.get(spec.filter.field);
            if(changed(filterDefinition,filterData))throw Error('筛选属性类型或单位发生变化');
            filterDefinition=filterData;
            mask=fields.maskFor(filterData,spec.filter);
          }
          if(frame.atoms.some(a=>a.virtual))mask=Uint8Array.from(frame.atoms,(a,i)=>!a.virtual&&(!mask||mask[i]));
          value=reduce(data,ids,op,mask,category);
        }
        frames.push(index);values.push(finite(value)?value:null);times.push(timeOf(frame));
      }
      if(Date.now()-lastYield>35||index===end){
        if(trail)hooks.progress?.(index-first+1,end-first+1);
        else hooks.progress?.(Math.floor((index-first)/step)+1,count);
        if(index!==end)await new Promise(resolve=>setTimeout(resolve,0));
        lastYield=Date.now();
      }
    }
    if(trail)return trail.result();
    if(radial)return radial.result();
    if(!values.some(finite))throw Error('没有有效数据点');
    const timed=(spec.timeAxis??spec.axis)!=='frame'&&times.every(({time,unit},k)=>finite(time)&&unit===times[0].unit&&(!k||time>times[k-1].time));
    let metricsResult;
    if(metric){
      const model=store.source?.modelNumbers;
      const periodic=spec.periodic===true?'nearest':spec.periodic||'';
      metricsResult={reference,ids:measure,frames,rmsd:values,rmsf:metric.fluctuations(),model:!!model,
        axis:timed?times.map(t=>t.time):frames.map(i=>model?.[i]??i+1),timed,timeUnit:timed?times[0].unit:'',
        breaks:metric.breaks,ref:(spec.reference??1)-1,external:!!hooks.reference,fit:metric.mode==='raw'?0:align.length,periodic,
        mode:metric.mode,stride:step,measure:scope,align:spec.align||'same'};
      if(kind==='rmsf')return {kind,label:'RMSF',unit,values:metricsResult.rmsf,samples:metric.n,
        axis:measure.map(i=>i+1),axisName:'参考原子',axisUnit:'',atoms:measure,metricsResult};
    }
    return {kind,field,label,unit,category,frames,values,samples:frames.length,metricsResult,
      op:kind==='property'&&definition?.source!=='frame'?op:undefined,
      axis:timed?times.map(t=>t.time):frames.map(i=>i+1),axisName:timed?'时间':'帧',axisUnit:timed?times[0].unit:'',timed};
  }
  function csv(result){
    const {frames,axis,values,timed,kind}=result;
    const key=result.category==null?result.field:result.field+'='+result.category;
    const name=result.op?result.op+'('+key+')':result.field||result.label;
    const head=kind==='rdf'?['r_A',result.bulk?'g(r)':'neighbors_per_center_per_bin']:kind==='rmsf'?['reference_atom','RMSF_A']:
      ['frame',...(timed?['time'+(result.axisUnit?'_'+result.axisUnit:'')]:[]),name+(result.unit?' ['+result.unit+']':'')];
    const quote=value=>'"'+String(value).replace(/^[\t\r\n =+@-]/,m=>"'"+m).replace(/"/g,'""')+'"';
    const lines=[head.map(quote).join(',')];
    for(let i=0;i<axis.length;i++)lines.push([...(frames?[frames[i]+1]:[]),...(timed||!frames?[axis[i]]:[]),values[i]??''].join(','));
    return lines.join('\n')+'\n';
  }
  const api={range,timeOf,reduce,radialLimit,analyze,csv};
  if(node)module.exports=api;else root.StructureSeries=api;
})(typeof window!=='undefined'?window:globalThis);
