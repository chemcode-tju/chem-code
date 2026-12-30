/* The inspector pins atom identities, not the transient selection. A click on
 * a different atom, a seek or a change of camera never clears either layer. */
(function(root){
  'use strict';
  const el=id=>document.getElementById('lab-'+id),quick=document.getElementById('trail-selection');
  const {ui,fmt,hex}=StructureLabCharts;
  const val=id=>el(id).value,number=id=>el(id).valueAsNumber;
  const set=(id,value)=>{el(id).value=value;};
  const note=(id,value)=>{if(el(id).textContent!==value)el(id).textContent=value;};
  const gradient='linear-gradient(to right,'+StructurePaths.ramp.map(hex).join(',')+')';
  const elementKey='element/';
  function menu(id,choices,value){
    const options=choices.map(([key,label])=>new Option(label,key));
    el(id).replaceChildren(...options);set(id,value);
  }
  function empty(target,message){
    const line=document.createElement('div');line.className='lab-empty';line.textContent=ui(message);
    target.replaceChildren(line);
  }
  function row(target,values,click){
    const node=document.createElement(click?'button':'div');
    node.className='lab-readout'+(click?'':' lab-caption');
    if(click){node.onclick=click;node.title=ui('点击选中这个原子');}
    for(const text of values){
      const cell=document.createElement('span');cell.textContent=text;
      cell.title=text;node.append(cell);
    }
    target.append(node);return node;
  }
  async function copy(id,text){
    const button=el(id),previous=button.textContent;
    button.textContent=ui(await StructureAnalysis.copy(text));
    clearTimeout(button.restore);
    button.original??=previous;
    button.restore=setTimeout(()=>{button.textContent=button.original;button.original=null;},1400);
  }
  class MotionSurface{
    constructor(lab){
      this.lab=lab;this.app=lab.app;
      el('path-gradient').style.background=gradient;
      quick.onclick=()=>{lab.open('paths');this.drawPath();};
      this.bindTimeline();
      el('path-focus').onclick=()=>{
        if(!lab.trail)return;
        lab.trail={...lab.trail,focus:!lab.trail.focus};
        lab.changed();this.fit();
      };
      el('trails').onclick=()=>{
        if(lab.busy==='trails'){lab.cancel();return;}
        if(!this.app.selection.length&&!lab.trail){this.app.views.setMode('select');return;}
        this.drawPath();
      };
      for(const id of ['path-mode','path-color','path-radius','path-context'])el(id).onchange=()=>{
        if(!el('path-radius').validity.valid||!val('path-radius'))set('path-radius',lab.trail?.radius??.065);
        if(!lab.trail)return;
        lab.trail={...lab.trail,...this.style(lab.trail.selected.length)};
        lab.changed();
        if(id==='path-context')this.fit();
      };
      for(const id of ['from','to','stride','path-pbc','path-site'])el(id).onchange=()=>{
        if(lab.busy==='trails')lab.cancel();
        if(lab.trail)this.drawPath(true);
      };
      el('clear-paths').onclick=()=>{
        if(lab.busy==='trails')lab.cancel();
        this.setTrail(null);lab.changed();this.app.views.fit();
      };
      el('path-csv').onclick=()=>copy('path-csv',StructurePaths.csv(lab.trail));
      el('path-obj').onclick=()=>lab.guard(async()=>{
        const trail=lab.trail,text=StructurePaths.obj(trail,lab.data?.trail);
        return copy('path-obj',text);
      });
      el('surface-csv').onclick=()=>copy('surface-csv',StructureSASA.csv(this.app.frame,lab.data.surface.result,this.app.index));
      el('surface-toggle').onclick=()=>{
        if(lab.surface){lab.surface=null;lab.changed();this.app.views.fit();}
        else this.activateSurface(true);
      };
      for(const id of ['surface-scope','occlusion','surface-side','surface-pbc','probe-radius','samples']){
        el(id).onchange=()=>{
          if(id==='surface-scope')this.group=null;
          this.invalidateCurve();
          if(lab.surface)this.activateSurface(true);else lab.draw();
        };
      }
      for(const id of ['shell','surface-atoms','opacity']){
        el(id).addEventListener(id==='opacity'?'input':'change',()=>{
          if(!lab.surface){this.surfaceControls();return;}
          lab.surface={...lab.surface,options:{...lab.surface.options,...this.surfaceStyle()}};
          lab.changed();
          if(id!=='opacity')this.app.views.fit();
        });
      }
      el('surface-pick').onclick=()=>{
        const {indices,free}=lab.data.surface.result;
        this.app.select(indices.filter(i=>free[i]>0));
      };
      el('use-selection').onclick=()=>{
        set('surface-scope','selected');this.group=null;
        this.invalidateCurve();this.activateSurface(true);
      };
      el('surface-plot').onclick=()=>{
        set('kind','sasaSeries');lab.open('plot');lab.run();
      };
      el('sasa-link').onclick=()=>lab.open('surface');
    }
    clear(){
      this.group=this.visits=this.sites=null;quick.hidden=true;
      for(const id of ['path-rows','surface-rows'])el(id).replaceChildren();
    }
    setup(frame,elements,pbc){
      for(const id of ['surface-pbc','path-pbc']){
        el(id).checked=pbc;el(id).disabled=!pbc;
      }
      const metal=['Cu','Ag','Pt','Au','Pd','Ni'].find(s=>elements.some(([e])=>e===s));
      menu('path-context',[['*','全部原子'],['none','仅跟踪原子'],...elements.map(([e])=>[e,'+ '+e])],'*');
      this.defaultSite=metal||'';
      menu('path-site',[['','无'],...elements],this.defaultSite);
      const water=frame.atoms.some(a=>a.kind==='water');
      const scopes=[['all','全部原子'],['selected','已选原子'],['heavy','重原子']];
      if(water)scopes.push(['solute','排除已标记的水']);
      if(frame.protein)scopes.push(['protein','蛋白质'],['backbone','主链'],['ca','Cα']);
      menu('surface-scope',[...scopes,...elements.map(([e])=>[elementKey+e,e])],water&&frame.atoms.some(a=>!a.virtual&&a.kind!=='water')?'solute':'all');
      const sides=[['all','全部方向']];
      for(const k of [2,1,0]){
        const axis=frame.cell?'abc'[k]+'*':'XYZ'[k];
        sides.push(['top'+k,(k===2?ui('上侧')+' ':'')+'+'+axis],['bottom'+k,(k===2?ui('下侧')+' ':'')+'−'+axis]);
      }
      menu('surface-side',sides,'all');
      set('path-mode','full');set('path-color','auto');set('path-radius',.065);
      set('occlusion','isolated');set('probe-radius',1.4);set('samples',960);
      set('shell','solid');set('opacity',.42);set('surface-atoms','all');
    }
    selection(){
      const n=this.app.selection.length;
      quick.hidden=!n||n>64||this.lab.store?.count<2;
      quick.disabled=!!this.lab.busy;
    }
    style(n){
      const color=val('path-color');
      return {trailMode:val('path-mode'),colorBy:color==='auto'?(n===1?'time':'atom'):color,
        radius:number('path-radius'),contextElement:val('path-context'),focus:!!this.lab.trail?.focus};
    }
    drawPath(pinned=false){
      const lab=this.lab;
      return lab.guard(async()=>{
        const prior=lab.trail;
        const ids=prior&&(pinned||!this.app.selection.length)?
          StructureMetrics.correspondence(prior.source,this.app.frame,prior.selected):this.app.selection.slice();
        if(!lab.store.complete&&!el('to').dataset.manual)throw Error('正在索引轨迹…');
        const spec={kind:'trails',first:number('from'),last:number('to'),step:number('stride'),
          periodic:el('path-pbc').checked,siteElement:val('path-site')||undefined,...this.style(ids.length)};
        await lab.analyze(spec,ids);
      });
    }
    setTrail(trail){
      this.lab.trail=trail||null;
      if(!trail){
        // An explicit clear also removes the prior analysis range and style.
        set('from',1);set('to',this.lab.store.count);el('to').dataset.manual='';set('stride',1);
        set('path-site',this.defaultSite);set('path-context','*');el('path-pbc').checked=!el('path-pbc').disabled;
        set('path-mode','full');set('path-color','auto');set('path-radius',.065);
        return;
      }
      set('from',trail.first);set('to',trail.last);set('stride',trail.step);
      el('to').dataset.manual='yes';el('path-pbc').checked=trail.periodic;
      set('path-mode',trail.trailMode);set('path-color',trail.colorBy);
      set('path-radius',trail.radius);set('path-context',trail.contextElement);set('path-site',trail.siteElement||'');
    }
    fit(){
      const {views}=this.app,paths=this.lab.data?.trail;
      if(!this.lab.trail?.focus||!paths?.length){views.fit();return;}
      const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
      for(const {extent} of paths)for(const p of extent)for(let k=0;k<3;k++){
        min[k]=Math.min(min[k],p[k]-2.1);max[k]=Math.max(max[k],p[k]+2.1);
      }
      views.fit(views.panes[views.active],{min,max});
    }
    bindTimeline(){
      const canvas=el('visits');
      const hit=e=>{
        const trail=this.lab.trail;
        if(!trail?.sites)return null;
        const count=trail.frames.length,lanes=Math.min(3,trail.sites.length-this.offset);
        const k=Math.max(0,Math.min(lanes-1,Math.floor(e.offsetY*lanes/canvas.clientHeight)));
        const i=Math.max(0,Math.min(count-1,Math.round(e.offsetX*(count-1)/canvas.clientWidth)));
        return {trail,k:k+this.offset,i};
      };
      const jump=index=>{this.app.stop();this.app.go(index);};
      canvas.onclick=e=>{
        const h=hit(e);if(h){this.siteLegend(h.k);jump(h.trail.frames[h.i]);}
      };
      canvas.onpointermove=e=>{
        const h=hit(e);if(!h)return;
        const {i,k,trail}=h,s=trail.sites[k][i];
        this.siteLegend(k);
        if(s)note('trail-info',ui('帧')+' '+(trail.frames[i]+1)+' · '+trail.siteElement+' #'+s.atom+' · '+fmt(s.distance)+' Å');
      };
      canvas.onpointerleave=()=>{if(this.lab.trail)this.drawPaths();};
      canvas.onkeydown=e=>{
        const trail=this.lab.trail;if(!trail?.sites||!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
        e.preventDefault();e.stopPropagation();
        const row=this.visits.strips[this.lane]||this.visits.strips[0],last=row.length-1;
        let i=Math.max(0,this.lab.data?.trail?.[0]?.sample??0);
        if(e.key==='Home'||e.key==='End')i=e.key==='Home'?0:last;
        else{
          const step=e.key==='ArrowRight'?1:-1,key=row[i];
          while(i+step>=0&&i+step<=last&&row[i]===key)i+=step;
        }
        jump(trail.frames[i]);
      };
    }
    siteLegend(k){
      if(!this.visits||k===this.lane)return;
      this.lane=k;
      const {trail}=this.lab,{colors,lanes}=this.visits,source=trail.selected[k];
      const legend=el('site-legend'),atom=trail.source.atoms[source];
      const title=document.createElement('strong');
      title.textContent=atom.elem+' #'+(source+1)+' → '+trail.siteElement;
      legend.replaceChildren(title);
      // Each percentage has a single identified atom as denominator.
      // A row click selects another group of three when many atoms are pinned.
      const entries=lanes[k],hasIds=atom.id!=null;
      for(const [key,count] of entries.slice(0,4)){
        const tag=document.createElement('span');
        tag.className='lab-name';tag.style.setProperty('--mark',colors.get(key));
        const prefix=hasIds?'ID ':'#';
        tag.textContent=prefix+key+' '+Math.round(count*100/trail.frames.length)+'%';
        tag.title=prefix+key+' · '+count+' / '+trail.frames.length;
        legend.append(tag);
      }
      if(entries.length>4)legend.append('…');
      if(k<this.offset||k>=this.offset+3){
        this.offset=Math.floor(k/3)*3;
        this.timeline();
      }
    }
    timeline(){
      const {trail}=this.lab,canvas=el('visits');
      el('site-timeline').hidden=!trail?.sites;
      if(!trail?.sites){this.sites=this.visits=null;return;}
      if(this.sites!==trail.sites){
        this.sites=trail.sites;this.visits=StructurePaths.visits(trail);
        this.offset=0;this.lane=-1;this.siteLegend(0);
      }
      const strips=this.visits.strips.slice(this.offset,this.offset+3);
      canvas.style.setProperty('--strip-height',Math.max(15,strips.length*11)+'px');
      const {colors}=this.visits,scale=window.devicePixelRatio||1;
      const w=canvas.width=Math.round(canvas.clientWidth*scale),h=canvas.height=Math.round(canvas.clientHeight*scale);
      if(!w||!h)return;
      const ctx=canvas.getContext('2d'),rows=strips.length;
      strips.forEach((strip,k)=>{
        const y=Math.round(k*h/rows),end=Math.round((k+1)*h/rows)-(k<rows-1?2:0);
        for(let x=0;x<w;x++){
          ctx.fillStyle=colors.get(strip[Math.round((strip.length-1)*x/w)]);ctx.fillRect(x,y,1,end-y);
        }
      });
      const cursor=this.lab.data?.trail?.[0]?.sample;
      if(cursor>=0&&this.app.index<trail.last){
        const x=Math.round((w-1)*cursor/(trail.frames.length-1));
        ctx.fillStyle='#0008';ctx.fillRect(x-2,0,5,h);
        ctx.fillStyle='#fff';ctx.fillRect(x-1,0,3,h);
      }
    }
    drawPaths(){
      const lab=this.lab,{trail,busy,store}=lab,n=this.app.selection.length,loading=!store.complete&&!el('to').dataset.manual;
      const target=el('path-rows'),tracking=busy==='trails';
      this.selection();
      for(const id of ['path-csv','path-obj','clear-paths'])el(id).disabled=!trail;
      el('path-obj').disabled=!lab.data?.trail?.some(track=>track.path.length>=2);
      el('trails').disabled=!tracking&&(!!busy||store.count<2||n>64||loading);
      note('trails',ui(tracking?'取消':!trail&&!n?'选择原子':trail?'更新路径':'绘制路径'));
      note('trail-info',tracking?lab.progress:loading?ui('正在索引轨迹…'):trail?
        trail.frames.length+' '+ui('个采样点'):n?ui('已选原子')+' · '+n:'');
      el('path-focus').disabled=!trail;
      el('path-focus').setAttribute('aria-pressed',String(!!trail?.focus));
      el('path-span').hidden=!trail;
      this.timeline();
      if(!trail){
        empty(target,store.complete&&store.count<2?'轨迹线至少需要两帧':n>64?'轨迹线需要选择 1–64 个原子':
          n?'绘制后可取消选择，路径会保留':'选中原子后可绘制轨迹线');
        return;
      }
      const {times,timeUnit,frames,siteElement}=trail,live=lab.data?.trail;
      const ps=times&&timeUnit==='fs'&&times[times.length-1]-times[0]>=1000;
      const time=i=>times?fmt(times[i]/(ps?1000:1))+(ps?' ps':timeUnit?' '+timeUnit:''):ui('帧')+' '+(frames[i]+1);
      note('path-start',time(0));note('path-end',time(frames.length-1));
      el('path-gradient').style.background=trail.colorBy==='time'?gradient:'var(--border)';
      const rows=document.createDocumentFragment();
      row(rows,[ui('原子'),ui('路程 (Å)'),ui('净位移 (Å)'),...(siteElement?[ui('最近邻')+' '+siteElement]:[])]);
      trail.selected.forEach((source,k)=>{
        const entry=live?.[k],i=entry?.i??source,atom=trail.source.atoms[source];
        const site=entry?.site;
        const item=row(rows,[atom.elem+' #'+(i+1),fmt(trail.lengths[k]),fmt(trail.displacement[k]),
          ...(siteElement?[site?'#'+site.atom+' · '+fmt(site.distance)+' Å':'—']:[])],
          ()=>{this.siteLegend(k);if(entry)this.app.select([entry.i]);});
        if(atom.id!=null)item.firstChild.title+=' · ID '+atom.id;
        if(site?.id!=null)item.lastChild.title+=' · ID '+site.id;
        if(trail.colorBy==='atom'){
          item.firstChild.className='lab-name';
          item.firstChild.style.setProperty('--mark',hex(StructurePaths.palette[k%StructurePaths.palette.length]));
        }
      });
      target.replaceChildren(rows);
    }
    invalidateCurve(){
      const lab=this.lab;
      if(lab.busy==='sasaSeries')lab.cancel(false);
      if(lab.result?.kind==='sasaSeries')lab.result=lab.plotContext=null;
    }
    surfaceStyle(){
      const shell=val('shell')!=='off';
      return {shell,wireframe:val('shell')==='wire',opacity:number('opacity'),
        atoms:!shell&&val('surface-atoms')==='none'?'all':val('surface-atoms')};
    }
    surfaceSpec(){
      const scope=val('surface-scope'),element=scope.startsWith(elementKey)?scope.slice(elementKey.length):undefined;
      return {scope:element||scope==='solute'?'all':scope,element,excludeWater:scope==='solute',
        side:val('surface-side').replace(/[012]$/,''),axis:val('surface-side')==='all'?2:Number(val('surface-side').slice(-1)),
        periodic:el('surface-pbc').checked,probe:number('probe-radius'),points:number('samples'),
        environment:val('occlusion'),...this.surfaceStyle()};
    }
    ids(){
      if(val('surface-scope')!=='selected')return [];
      if(!this.group)this.group={source:this.app.frame,selected:this.app.selection.slice()};
      if(!this.group.selected.length){this.group=null;throw Error('请先选择要分析的原子');}
      return StructureMetrics.correspondence(this.group.source,this.app.frame,this.group.selected);
    }
    activateSurface(fit){
      const lab=this.lab;
      return lab.guard(()=>{
        const options=this.surfaceSpec(),source=this.app.frame;
        let selected;
        try{
          selected=this.ids();
          StructureSASA.parameters(source,options);StructureSASA.targets(source,options,selected);
        }catch(error){
          // Never report the previous area next to a different, invalid scope.
          if(lab.surface){lab.surface=null;lab.changed();}
          throw error;
        }
        lab.surface={options,source,selected,cacheKey:{}};
        lab.changed();if(fit)this.app.views.fit();
      });
    }
    setSurface(recipe){
      const lab=this.lab;
      this.invalidateCurve();
      lab.surface=recipe||null;this.group=null;
      if(!recipe)return;
      const {options:s,selected,source}=recipe;
      const scope=s.scope??'all';
      if(scope==='selected')this.group={selected,source};
      const key=s.element&&s.element!=='*'?elementKey+s.element:s.excludeWater?'solute':scope;
      // A compound selection sent by MCP is reproduced as pinned IDs.
      if((s.element&&scope!=='all')||s.excludeWater&&(s.element||scope!=='all')||
          !Array.from(el('surface-scope').options).some(o=>o.value===key)){
        this.group={source,selected:StructureSASA.targets(source,s,selected)};set('surface-scope','selected');
      }else set('surface-scope',key);
      set('surface-side',!s.side||s.side==='all'?'all':s.side+(s.axis??2));
      set('occlusion',s.environment??'isolated');set('probe-radius',s.probe??1.4);
      if(s.points&&!Array.from(el('samples').options).some(o=>+o.value===s.points))
        el('samples').add(new Option(String(s.points),String(s.points)));
      set('samples',s.points??960);el('surface-pbc').checked=s.periodic??StructureFields.periodic(source);
      set('shell',s.shell===false?'off':s.wireframe?'wire':'solid');set('opacity',s.opacity??.42);
      set('surface-atoms',s.atoms??'all');
    }
    surfaceControls(){
      const all=val('surface-scope')==='all',off=val('shell')==='off';
      el('occlusion').disabled=all;el('opacity').disabled=off;
      if(off&&val('surface-atoms')==='none')set('surface-atoms','all');
      el('surface-atoms').options[2].disabled=off;
    }
    drawSurface(){
      this.surfaceControls();
      const lab=this.lab,result=lab.data?.surface?.result,rows=el('surface-rows');
      note('surface-toggle',ui(lab.surface?'关闭表面':'计算表面'));
      el('surface-toggle').setAttribute('aria-pressed',String(!!lab.surface));
      el('surface-pick').disabled=!result?.exposed;
      el('surface-csv').disabled=!result;
      el('surface-plot').disabled=lab.store.count<2||!!lab.busy;
      el('use-selection').hidden=!this.app.selection.length;
      note('area',result?result.total.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})+' Å²':'—');
      note('exposed',result?ui('暴露原子')+' · '+result.exposed+' / '+result.indices.length:'');
      if(!result||!result.exposed){
        empty(rows,result?'当前探针下没有暴露的采样点':'探针中心沿范德华球外侧移动，得到可及表面与面积');
        return;
      }
      const top=result.indices.filter(i=>result.free[i]>0).sort((i,j)=>result.areas[j]-result.areas[i]).slice(0,50);
      const fragment=document.createDocumentFragment();
      for(const i of top){
        const item=row(fragment,[this.app.frame.atoms[i].elem+' #'+(i+1),'',result.areas[i].toFixed(2)+' Å²'],
          ()=>this.app.select([i]));
        const bar=item.children[1];bar.className='lab-meter';
        const rate=(100*result.free[i]/result.points).toFixed(1)+'%';
        bar.style.setProperty('--value',rate);bar.title=ui('暴露比例')+' · '+rate;
      }
      rows.replaceChildren(fragment);
    }
    legend(span){
      const {surface,trail}=this.lab.data||{};
      if(trail?.length){
        const item=span('');item.dataset.page='paths';
        const mark=document.createElement('i');
        const timed=trail[0].byTime;
        mark.className=timed?'lab-layer-ramp':'lab-layer-dot';
        mark.style.background=timed?gradient:hex(trail[0].color);
        item.append(mark,ui('路径')+' · '+trail.length);
      }
      if(surface){
        const item=span('SASA '+surface.result.total.toFixed(2)+' Å²');
        item.dataset.page='surface';
      }
    }
  }
  root.StructureMotionSurface=MotionSurface;
})(window);
