/* One context-sensitive analysis tab for both the desktop and the MCP app.
 * A control edits a declarative recipe. The renderer owns no form state. */
(function(root){
  'use strict';
  const $=id=>document.getElementById(id), el=id=>$('lab-'+id);
  const {ui,fmt,hex}=StructureLabCharts,fields=StructureFields;
  const pages=['map','plot','paths','surface','compare','slice'];
  const keys=['color','size','vector','filter'];
  const on=(id,event,fn)=>el(id).addEventListener(event,fn);
  const val=id=>el(id).value;
  const num=id=>el(id).value===''?undefined:el(id).valueAsNumber;
  const checked=id=>el(id).checked;
  const active=(id,yes)=>el(id).setAttribute('aria-pressed',String(!!yes));
  const set=(id,value)=>{el(id).value=value??'';};
  const note=(id,text)=>{if(el(id).textContent!==text)el(id).textContent=text;};
  const show=(id,yes)=>{el(id).hidden=!yes;};
  const cnKey=k=>/^@(cn|gained|lost|deltaCN)$/.test(k);
  const relative=k=>/^@(gained|lost|deltaCN|displacement)(:|$)/.test(k);
  const choice=(label,value,raw=false)=>{
    const o=new Option(label,value);
    if(raw)o.setAttribute('data-no-i18n','');
    return o;
  };
  function options(field,items){
    const prior=field.value;
    field.replaceChildren(...items.map(([v,name])=>choice(name,v)));
    if(items.some(([v])=>prior===v))field.value=prior;
  }
  function populate(select,frame,role){
    const prior=select.value;
    const raw=role==='vector';
    const groups=new Map(),empty={color:'按元素',filter:'全部原子',vector:'无',size:'默认大小'};
    select.replaceChildren();
    if(empty[role])select.append(choice(empty[role],''));
    for(const def of fields.catalog(frame)){
      if(def.source==='frame'&&role!=='field')continue;
      if(def.type==='S'&&!['color','filter','distribution','field'].includes(role))continue;
      if(raw&&def.width!==3)continue;
      if(role==='color'&&def.key==='@element')continue;
      const name=({atom:'文件属性',metadata:'原子信息',frame:'帧属性',derived:'计算属性'})[def.source];
      if(!groups.has(name)){
        const group=document.createElement('optgroup');group.label=name;groups.set(name,group);
        select.append(group);
      }
      const group=groups.get(name),custom=def.source==='atom'||def.source==='frame';
      const add=(key,suffix='')=>{
        const label=(def.source==='frame'?ui('帧')+' · ':'')+(custom?def.label:ui(def.label))+suffix+(def.unit?' ('+def.unit+')':'');
        group.append(choice(label,key,true));
      };
      if(raw||def.width===1)add(def.key);
      else{
        if(def.type!=='S')add(def.key,' |·|');
        for(let k=0;k<def.width;k++){
          const c=fields.component(def.width,k);
          add(def.key+':'+c,' · '+c);
        }
      }
    }
    if(prior&&[...select.options].some(o=>o.value===prior))select.value=prior;
  }
  class Workbench{
    constructor(panel){
      this.panel=panel;this.app=panel.app;this.generation=0;
      this.page='map';
      for(const button of el('nav').querySelectorAll('button'))button.onclick=()=>this.switch(button.dataset.lab);
      for(const id of keys)on(id,'change',()=>{
        if(id==='color'){set('low','');set('high','');if(val(id))$('cn-enabled').checked=false;}
        if(id==='size')this.sizeRange=null;
        if(id==='filter'){set('min','');set('max','');this.clearCategories();}
        if(val(id)&&(!val('color')||id==='color'))set('distribution',val(id));
        this.changed();
      });
      for(const id of ['palette','low','high','small','large','scale','every','min','max','equals','category','cutoff','neighbor'])
        on(id,'change',()=>this.changed());
      on('change-ref','click',()=>this.switch('compare'));
      on('category','input',()=>{
        clearTimeout(this.categoryTimer);
        this.categoryTimer=setTimeout(()=>this.suggestCategory(),110);
      });
      on('distribution','change',()=>this.draw());
      on('reset','click',()=>{this.setMapping({});this.changed();});
      on('select','click',()=>this.pick('mask'));
      on('freeze','click',()=>{
        if(this.locked()){
          set('low','');set('high','');this.sizeRange=null;set('scale','');
        }else{
          const fixed=StructureFieldRender.freeze(this.mapping(),this.data);
          set('low',fixed.color?.min);set('high',fixed.color?.max);
          this.sizeRange=fixed.size;set('scale',fixed.vector?.scale);
        }
        this.changed();
      });
      on('to-plot','click',()=>{
        const field=val('distribution'),filter=this.mapping().filter;
        set('kind','property');set('field',field);
        const category=fields.describe(this.app.frame,field)?.category;
        const picked=category&&filter?.field===field?filter.equals:undefined;
        // A clicked bar denotes a category in every frame. Do not also
        // require that category as a filter when the user changes the menu.
        if(category)this.countChoices(this.app.frame,field,picked??'');
        set('scope',this.app.selection.length?'selected':filter&&!picked?'filter':'all');
        el('pbc').checked=fields.periodic(this.app.frame);this.open('plot');this.run();
      });
      on('legend','click',e=>this.open(e.target.closest('[data-page]')?.dataset.page||
        (this.data?.legend?'map':this.trail?'paths':this.surface?'surface':'map')));
      $('plot-selection').onclick=()=>{
        const n=this.app.selection.length;
        this.ensure();
        if(n>=2&&n<=4){set('kind','geometry');el('pbc').checked=this.measurePbc;}
        else{
          const field=val('distribution');
          set('field',field);
          if(fields.describe(this.app.frame,field)?.category)
            this.countChoices(this.app.frame,field,val('filter')===field?this.mapping().filter?.equals??'':'');
          set('kind','property');set('scope','selected');
          el('pbc').checked=fields.periodic(this.app.frame);
        }
        this.open('plot');this.run();
      };
      $('measure-pbc').onclick=()=>{
        this.measurePbc=!this.measurePbc;
        if(val('kind')==='geometry'){
          el('pbc').checked=this.measurePbc;
          this.cancel();this.result=null;
        }
        this.changed();
      };
      for(const id of ['kind','field','scope','op','count-value','count-search','pbc','a','b','rmax','bins','selected-centers','first','last','step'])
        on(id,'change',()=>{
          this.cancel();this.result=null;this.hover=null;this.error('');
          if(id==='kind')el('pbc').checked=val('kind')==='geometry'?this.measurePbc:fields.periodic(this.app.frame);
          if(id==='pbc'&&val('kind')==='geometry'){this.measurePbc=checked('pbc');this.app.render();}
          if(id==='kind'&&val(id)==='rmsd'){set('kind','property');this.panel.open('metrics');return;}
          this.draw();
        });
      on('pick','click',()=>this.app.views.setMode('select'));
      on('run','click',()=>this.busy?this.cancel():this.run());
      on('copy','click',async()=>{
        const result=this.result;if(!result)return;
        const message=await StructureAnalysis.copy(StructureSeries.csv(result));
        if(result===this.result)note('progress',message);
      });
      for(const id of ['last','to'])on(id,'input',()=>{el(id).dataset.manual=val(id)?'yes':'';});
      for(const id of ['fit','group','image','match'])on(id,'change',()=>{
        if(id==='match'&&val(id)==='none'){set('fit','raw');el('image').checked=false;}
        if(id==='fit'&&val(id)!=='raw'&&val('match')==='none')set('match','identity');
        if(this.overlays.length)this.guard(()=>this.realign());else this.draw();
      });
      on('add','click',()=>this.guard(()=>this.addFrame(num('ref'))));
      on('load','click',()=>el('files').click());
      on('files','change',()=>{
        const files=[...el('files').files];el('files').value='';
        this.guard(()=>this.openFiles(files));
      });
      on('clear-ref','click',()=>{this.overlays=[];this.changed();});
      on('delta','click',()=>this.guard(async()=>{
        const off=val('vector')==='@displacement';
        if(!off&&!this.overlays.length)await this.addFrame(num('ref'));
        set('vector',off?'':'@displacement');set('scale','');set('every',1);this.changed();
      }));
      this.motion=new StructureMotionSurface(this);
      for(const id of ['enabled','basis','side','nx','ny','nz','offset','width','guide'])
        on(id,'change',()=>{if(id!=='enabled')el('enabled').checked=true;this.changed();});
      on('shift','input',()=>{
        set('offset',val('shift'));el('enabled').checked=true;
        if(!this.sliceTick)this.sliceTick=requestAnimationFrame(()=>{this.sliceTick=0;this.changed();});
      });
      on('face','click',()=>this.guard(()=>{
        this.app.views.faceNormal(StructureLayers.normal(this.app.frame,this.section()));
      }));
      on('cross-select','click',()=>this.pick('section'));
      on('cut','click',e=>{
        if(!this.points?.length)return;
        const distance=p=>Math.hypot(p.x-e.offsetX,p.y-e.offsetY);
        const best=this.points.reduce((a,b)=>distance(a)<distance(b)?a:b);
        if(distance(best)<=12)this.app.select([best.i]);
      });
      this.bindCurve();this.bindHistogram();
      const resize=new ResizeObserver(()=>this.visual());
      for(const id of ['hist','curve','cut'])resize.observe(el(id));
      new MutationObserver(()=>{
        if(!this.store)return;
        this.schema=null;
        if(this.visible())this.draw();
        this.legend();
      }).observe(document.documentElement,{attributes:true,attributeFilter:['data-theme','lang']});
    }
    get store(){return this.panel.store;}
    get data(){return this.app.views?.scene?.options.labData;}
    visible(){return this.panel.inspector.tab==='workbench'&&!$('structure-inspector').hidden;}
    open(page){this.panel.open('workbench');this.switch(page);}
    switch(page){
      if(!pages.includes(page))return;
      this.page=page;this.error('');
      for(const id of pages)show(id,id===page);
      for(const b of el('nav').children)b.setAttribute('aria-pressed',String(b.dataset.lab===page));
      $('analysis-content').scrollTop=0;
      this.draw();
    }
    clear(){
      this.motion.clear();
      this.cancel(false);this.first=this.surface=this.trail=this.result=this.hover=this.points=this.schema=this.plotContext=null;
      this.clearCategories();
      this.overlays=[];this.warning='';this.fallback=null;this.classScales=new Map();this.countSource=null;
      el('legend').hidden=$('plot-selection').hidden=true;
      el('layers').replaceChildren();
      if(this.sliceTick)cancelAnimationFrame(this.sliceTick);this.sliceTick=0;
    }
    setup(frame){
      this.clear();this.first=frame;
      // Defer the column list on structures opened only for viewing.
      for(const id of [...keys,'field','distribution','equals'])el(id).replaceChildren();
      this.setMapping({});
      for(const [key,value] of Object.entries({first:1,step:1,ref:1,kind:'property',scope:'all',op:'mean',fit:'raw',
        group:'all',match:'identity',from:1,stride:1,bins:100,side:'slab',basis:'cartesian',nx:0,ny:0,nz:1,width:2,offset:0}))set(key,value);
      this.origin='center';
      const pbc=fields.periodic(frame);
      this.measurePbc=pbc;
      el('selected-centers').checked=false;
      for(const id of ['pbc','image']){el(id).checked=pbc;el(id).disabled=!pbc;}
      el('enabled').checked=false;el('guide').checked=true;
      el('basis').options[1].disabled=!frame.cell;
      const symbols=new Set();
      for(const atom of frame.atoms)if(!atom.virtual)symbols.add(atom.elem);
      const elements=[...symbols].sort().map(s=>[s,s]);
      this.motion.setup(frame,elements,pbc);
      for(const id of ['a','b','neighbor']){options(el(id),[['*','全部元素'],...elements]);set(id,'*');}
      let limit;
      // An invalid or degenerate cell must not block ordinary Cartesian viewing.
      try{limit=StructureSeries.radialLimit(frame);}catch{}
      set('rmax',limit?Math.min(5,Math.floor(limit*1e3)/1e3):5);
      for(const id of ['last','to'])el(id).dataset.manual='';
      this.indexing();this.page='map';
      for(const id of pages)show(id,id==='map');
      for(const b of el('nav').children)b.setAttribute('aria-pressed',String(b.dataset.lab==='map'));
    }
    indexing(){
      if(!this.store)return;
      const n=this.store.count;
      for(const id of ['first','last','ref','from','to'])el(id).max=n;
      for(const id of ['last','to'])if(!el(id).dataset.manual)set(id,n);
      el('kind').options[3].disabled=n<2;
      this.selectionInfo();
      if(this.visible()&&this.app.frame)this.draw();
    }
    selectionInfo(){
      const n=this.app.selection.length;
      this.motion.selection();
      $('plot-selection').hidden=!(this.store?.count>1&&n);
      $('plot-selection').title=n>=2&&n<=4?'测量曲线':'绘制属性曲线';
      $('plot-selection').setAttribute('aria-label',$('plot-selection').title);
      $('measure-pbc').hidden=!(this.app.frame&&fields.periodic(this.app.frame)&&n>=2&&n<=4);
      $('measure-pbc').setAttribute('aria-pressed',String(!!this.measurePbc));
      this.checkPlot();
    }
    selectionKey(){
      // Reordered frames with stable IDs still describe the same selection.
      const {frame,selection}=this.app;
      return JSON.stringify(selection.map(i=>frame.atoms[i]?.id??i));
    }
    bindPlot(spec){
      const keys=[spec.field,spec.filter?.field];
      this.plotContext={
        selected:spec.kind!=='sasaSeries'&&(spec.kind==='geometry'||spec.scope==='selected')?this.selectionKey():null,
        filter:spec.filter?JSON.stringify(this.mapping().filter):null,
        cn:keys.some(cnKey)?[num('cutoff'),val('neighbor')]:null,
        reference:keys.some(relative)?this.overlays[0]||this.first:null
      };
    }
    checkPlot(){
      const ctx=this.plotContext;
      if(!ctx||!this.app.frame||(!this.result&&!this.busy))return;
      if((ctx.selected!=null&&ctx.selected!==this.selectionKey())||
        (ctx.filter!=null&&ctx.filter!==JSON.stringify(this.mapping().filter))||
        (ctx.cn&&(ctx.cn[0]!==num('cutoff')||ctx.cn[1]!==val('neighbor')))||
        (ctx.reference&&ctx.reference!==(this.overlays[0]||this.first))){
        this.plotContext=this.result=this.hover=null;
        if(this.busy&&this.busy!=='trails')this.cancel(false);
        if(this.visible()&&this.page==='plot')this.draw();
      }
    }
    ensure(frame=this.app.frame){
      if(!frame)return;
      const schema=JSON.stringify(fields.catalog(frame));
      if(this.schema===schema)return;
      this.schema=schema;
      for(const id of [...keys,'field','distribution']){
        // Keep mappings across sparse snapshots. A missing column is shown
        // as unavailable rather than silently switching to a different one.
        const old=val(id),name=el(id).selectedOptions[0]?.textContent;
        populate(el(id),frame,id);
        if(old&&old!==val(id)){el(id).append(choice(name||old,old,true));set(id,old);}
      }
      if(!this.fallback){
        const preferred=fields.catalog(frame).find(d=>d.source==='atom'&&d.type==='R'&&d.width===1)
          ||fields.catalog(frame).find(d=>d.source==='atom'&&d.type!=='S'&&d.width>1);
        this.fallback=preferred?.key||'@position:z';
        set('distribution',this.fallback);set('field',this.fallback);
      }
    }
    async guard(action){
      const store=this.store;
      this.error('');
      try{await action();}catch(error){if(this.store===store)this.error(error.message);}
    }
    error(message){
      this.warning=message;
      note('message',message);show('message',!!message);
    }
    changed(){
      this.warning='';this.app.render();if(this.visible())this.draw();
    }
    locked(){
      return !!(val('color')&&(num('low')!=null||num('high')!=null)||
        val('size')&&this.sizeRange?.min!=null||val('vector')&&num('scale')!=null);
    }
    mapping(){
      const mapping={cutoff:num('cutoff'),neighbor:val('neighbor')||'*'};
      if(val('color'))mapping.color={field:val('color'),palette:val('palette'),min:num('low'),max:num('high')};
      if(val('size'))mapping.size={field:val('size'),small:num('small'),large:num('large'),min:this.sizeRange?.min,max:this.sizeRange?.max};
      if(val('vector'))mapping.vector={field:val('vector'),scale:num('scale'),every:num('every')};
      if(val('filter')){
        const field=val('filter');
        const equals=el('category').hidden?val('equals'):val('category');
        mapping.filter=fields.describe(this.app.frame,field)?.category?
          {field,equals:equals||undefined}:{field,min:num('min'),max:num('max')};
      }
      return mapping;
    }
    setMapping(mapping){
      if(keys.some(k=>mapping[k]?.field))this.ensure();
      for(const key of keys)set(key,fields.canonical(this.app.frame,mapping[key]?.field));
      const {color,size,filter,vector}=mapping;
      set('low',color?.min);set('high',color?.max);set('palette',color?.palette||'auto');
      set('small',size?.small??.5);set('large',size?.large??1.65);this.sizeRange=size;
      set('min',filter?.min);set('max',filter?.max);this.clearCategories();
      if(filter?.equals!=null)el('equals').append(choice(String(filter.equals),String(filter.equals),true));
      set('scale',vector?.scale);set('every',vector?.every??1);
      set('cutoff',mapping.cutoff??3.05);set('neighbor',mapping.neighbor??'*');
      if(color?.field){$('cn-enabled').checked=false;set('distribution',fields.canonical(this.app.frame,color.field));}
      else if(this.fallback)set('distribution',this.fallback);
    }
    section(){
      return {normal:['nx','ny','nz'].map(num),basis:val('basis'),offset:num('offset'),width:num('width'),
        guide:checked('guide'),mode:val('side'),origin:this.origin};
    }
    setSection(section){
      el('enabled').checked=!!section;
      if(!section)return;
      for(const [i,id] of ['nx','ny','nz'].entries())set(id,section.normal[i]);
      set('basis',section.basis||'cartesian');set('offset',section.offset??0);set('width',section.width??2);
      set('side',section.mode||'slab');el('guide').checked=section.guide!==false;this.origin=section.origin||'center';
    }
    settings(){
      if(!this.store||!(this.trail||this.surface||this.overlays.length||checked('enabled')||keys.some(k=>val(k))))return null;
      const color=val('color');
      if(color&&fields.describe(this.app.frame,color)?.category&&!this.classScales.has(color))
        this.classScales.set(color,new Map());
      return {index:this.app.index,mapping:this.mapping(),classColors:this.classScales.get(color),section:checked('enabled')?this.section():null,
        overlays:this.overlays.slice(),reference:this.first,trail:this.trail,surface:this.surface};
    }
    pick(key){
      const mask=key==='section'?this.data?.section?.mask:this.data?.mask;
      if(!mask)return;
      // Select exactly the projected subset. A slice or histogram mask alone
      // also includes atoms hidden by other filters, styles or chain controls.
      const ids=this.app.views.visibleIndices.filter(i=>mask[i]&&!this.app.frame.atoms[i].virtual);
      this.app.select(ids);
    }
    alignment(){
      return {mode:val('fit'),scope:val('group'),periodic:checked('image'),match:val('match'),
        source:this.app.frame,selected:this.app.selection.slice()};
    }
    async addFrame(number,options=this.alignment(),update=true){
      if(!Number.isSafeInteger(number)||number<1||number>this.store.count)throw Error('请检查参考帧');
      const store=this.store;
      const reference=(await store.get(number-1)).frame;
      if(this.store!==store)return;
      this.addLayers([{name:ui('帧')+' '+number,frame:reference,number,options}],update);
    }
    async openFiles(files,options=this.alignment(),update=true){
      const store=this.store,items=[];
      for(const file of files){
        if(store!==this.store)return;
        const result=await StructureImport.open(file);
        try{
          const frame=(await result.store.get(0)).frame;
          items.push({name:file.name,frame,options});
        }finally{result.store.dispose();}
      }
      if(store===this.store)this.addLayers(items,update);
    }
    addLayers(items,update=true){
      const frame=this.app.frame;
      for(const item of items)StructureLayers.align(frame,item.frame,item.options);
      this.overlays=[...this.overlays,...items];
      if(update){this.changed();this.app.views.fit();}
    }
    realign(){
      const options=this.alignment(),frame=this.app.frame;
      for(const item of this.overlays)StructureLayers.align(frame,item.frame,options);
      this.overlays=this.overlays.map(item=>({...item,options}));
      this.changed();
    }
    drawLayers(){
      const data=this.data;
      const rows=this.overlays.map((item,index)=>{
        const row=document.createElement('div');row.className='lab-model';
        const label=document.createElement('span');label.className='lab-name';label.dataset.noI18n='';
        const result=data?.overlays.find(o=>o.index===index);
        label.textContent=item.name;label.title=item.name;
        label.style.setProperty('--mark',hex(result?.color??0x777777));
        const metric=document.createElement('span');metric.className='lab-stat';
        metric.textContent=!result?'—':result.count?'RMSD '+fmt(result.rmsd)+' Å · '+result.count:ui('仅叠加');
        const toggle=document.createElement('input');toggle.type='checkbox';toggle.checked=!item.hidden;
        toggle.setAttribute('aria-label',ui('显示参考结构')+' '+(index+1));
        toggle.onchange=()=>{
          this.overlays=this.overlays.map((o,k)=>k===index?{...o,hidden:!toggle.checked}:o);this.changed();
        };
        const remove=document.createElement('button');remove.className='lab-icon';remove.textContent='×';
        remove.setAttribute('aria-label',ui('移除参考结构')+' '+(index+1));
        remove.onclick=()=>{this.overlays=this.overlays.filter((_,k)=>k!==index);this.changed();};
        row.append(toggle,label,metric,remove);return row;
      });
      if(!rows.length){
        const info=document.createElement('span');info.className='lab-stat';
        info.textContent='添加轨迹帧或文件作为参考结构';rows.push(info);
      }
      el('layers').replaceChildren(...rows);
      note('ref-stat',this.overlays.length>1?'首个结构用于位移和邻居变化':'');
      el('clear-ref').disabled=!this.overlays.length;
      el('image').disabled=!fields.periodic(this.app.frame)||val('match')==='none';
      el('delta').disabled=val('match')==='none';
      el('group').disabled=val('match')==='none';
      active('delta',val('vector')==='@displacement');
    }
    bindHistogram(){
      const canvas=el('hist'),brush=el('brush');
      let drag=null;
      const cancel=()=>{drag=null;brush.hidden=true;};
      const clearFilter=()=>{
        if(val('filter')!==val('distribution'))return;
        set('filter','');set('min','');set('max','');this.clearCategories();this.changed();
      };
      const move=e=>{
        if(!drag||!this.bins)return;
        const n=this.bins.length,rect=canvas.getBoundingClientRect();
        const end=Math.max(0,Math.min(n-1,Math.floor((e.clientX-rect.left)*n/rect.width)));
        if(drag.start==null)drag.start=end;
        const start=this.bins[0].equals==null?drag.start:end;
        drag.lo=Math.min(start,end);drag.hi=Math.max(start,end);
        brush.style.left=100*drag.lo/n+'%';brush.style.width=100*(drag.hi-drag.lo+1)/n+'%';
        brush.hidden=false;
      };
      canvas.onpointerdown=e=>{
        if(!this.bins?.length||e.button!==0)return;
        this.app.stop();canvas.setPointerCapture(e.pointerId);
        drag={frame:this.app.frame,key:val('distribution')};move(e);
      };
      canvas.onpointermove=move;
      canvas.onpointercancel=canvas.onlostpointercapture=cancel;
      canvas.ondblclick=clearFilter;
      canvas.onkeydown=e=>{if(e.key==='Escape'){cancel();clearFilter();}};
      canvas.onpointerup=e=>{
        const active=drag;move(e);cancel();
        if(!active||!this.bins||active.frame!==this.app.frame||active.key!==val('distribution'))return;
        const hits=this.bins.slice(active.lo,active.hi+1).filter(bin=>bin.count);
        if(!hits.length)return;
        const rule=hits[0].equals!=null?{equals:hits[0].equals}:{min:hits[0].min,max:hits.at(-1).max};
        this.setMapping({...this.mapping(),filter:{field:active.key,...rule}});
        set('distribution',active.key);this.changed();
      };
    }
    bindCurve(){
      on('curve','pointermove',e=>{if(this.graph){this.hover=this.graph.seek(e.offsetX);this.drawCurve();}});
      on('curve','pointerleave',()=>{this.hover=null;this.drawCurve();});
      const seek=i=>{if(this.result?.frames&&i!=null){this.app.stop();this.app.go(this.result.frames[i]);}};
      on('curve','click',e=>seek(this.graph?.seek(e.offsetX)));
      on('curve','keydown',e=>{
        if(!this.graph)return;
        if(e.key==='Enter')seek(this.graph.cursor);
        else if(['ArrowRight','ArrowLeft','Home','End'].includes(e.key)){
          e.preventDefault();e.stopPropagation();
          const end=this.result.values.length-1;
          this.hover=e.key==='Home'?0:e.key==='End'?end:Math.max(0,Math.min(end,this.graph.cursor+(e.key==='ArrowRight'?1:-1)));
          this.drawCurve();
        }
      });
    }
    spec(){
      const m=this.mapping(),kind=val('kind');
      const spec={kind,periodic:checked('pbc'),first:num('first'),last:num('last'),step:num('step')};
      if(kind==='sasaSeries')return {...spec,...this.motion.surfaceSpec()};
      if(kind==='rdf')return {...spec,a:val('a'),b:val('b'),bins:num('bins'),rMax:num('rmax'),
        scope:checked('selected-centers')?'selected':'all'};
      if(kind==='property'){
        const def=fields.describe(this.app.frame,val('field'));
        const whole=def?.source==='frame';
        const useFilter=!whole&&['filter','intersection'].includes(val('scope'));
        if(useFilter&&!m.filter)throw Error('请先在属性页设置筛选条件');
        return {...spec,field:val('field'),op:def?.category?'count':val('op'),
          category:def?.category?this.countValue()||undefined:undefined,cutoff:m.cutoff,neighbor:m.neighbor,
          scope:whole||val('scope')==='filter'?'all':useFilter?'selected':val('scope'),filter:useFilter?m.filter:undefined,
          alignment:this.overlays[0]?.options};
      }
      return spec;
    }
    cancel(refresh=true){
      this.generation++;this.busy=null;this.progress='';this.motion.selection();
      if(refresh&&this.visible()&&this.store&&this.app.frame)this.draw();
    }
    async analyze(spec,selected=this.app.selection,output=true){
      const store=this.store,frame=this.app.frame;
      const ticket=++this.generation,trail=spec.kind==='trails';
      this.busy=spec.kind||'property';this.progress='';this.warning='';
      this.app.stop();
      if(!trail){this.hover=null;this.result=null;this.bindPlot(spec);}
      if(this.visible())this.draw();
      const cancelled=()=>ticket!==this.generation||store!==this.store;
      try{
        const result=await StructureSeries.analyze(store,frame,selected.slice(),spec,{
          reference:spec.reference==null&&spec.kind==='property'?this.overlays[0]?.frame:undefined,
          cancelled,progress:(n,total)=>{
            if(cancelled())return;
            this.progress=n+' / '+total;
            note(trail?'trail-info':'progress',this.progress);
          }
        });
        if(cancelled())throw Error('已取消');
        if(output&&trail){this.trail=result;this.changed();this.motion.fit();}
        else if(output){this.result=result;this.hover=null;}
        return result;
      }finally{
        if(!cancelled()){
          this.busy=null;this.progress='';this.motion.selection();
          if(this.visible())this.draw();
        }
      }
    }
    run(spec){
      return this.guard(()=>{
        const recipe=spec||this.spec();
        const selected=recipe.kind==='sasaSeries'?this.motion.ids():this.app.selection;
        return this.analyze(recipe,selected);
      });
    }
    drawCurve(){
      this.graph=StructureLabCharts.curve(this.result,this.hover,this.app.index,this.busy?this.progress:'');
    }
    drawPlot(){
      const kind=val('kind'),property=kind==='property',geometry=kind==='geometry',radial=kind==='rdf';
      const def=property&&fields.describe(this.app.frame,val('field'));
      const whole=def?.source==='frame';
      show('field',property);show('scope',property&&!whole);show('op',property&&!whole&&!def?.category);
      show('count-group',def?.category);
      if(def?.category)this.countChoices(this.app.frame,val('field'));
      for(const id of ['a','b','radius','bin-field','centers'])show(id,radial);
      show('geometry',geometry);show('pick',geometry);
      const area=kind==='sasaSeries';
      show('sasa-link',area);show('sasa-spec',area);
      if(area)note('sasa-spec',el('surface-scope').selectedOptions[0].textContent+' · '+val('probe-radius')+' Å · '+val('samples')+(checked('surface-pbc')?' · PBC':''));
      const conditions=property?[val('field'),['filter','intersection'].includes(val('scope'))&&!whole?val('filter'):'']:[];
      this.parameters(conditions,true);
      el('pbc').parentElement.hidden=area||property&&!conditions.some(k=>cnKey(k)||relative(k));
      const ids=this.app.selection;
      note('geometry',ids.length>=2&&ids.length<=4?
        ui(['','','距离','夹角','二面角'][ids.length])+' · '+ids.map(i=>i+1).join('–'):ui('请按顺序选择 2–4 个原子'));
      el('scope').options[2].disabled=el('scope').options[3].disabled=!val('filter');
      el('run').disabled=this.busy==='trails'||!this.store.complete&&!el('last').dataset.manual;
      note('run',ui(this.busy?'取消':'绘制曲线'));
      el('copy').disabled=!this.result;
      note('progress',this.busy?this.progress:!this.store.complete?'正在索引轨迹…':this.result?
        ui(this.result.samples+' 帧样本'):'');
    }
    parameters(conditions,plot){
      const container=el(plot?'plot':'map').querySelector('.lab-form');
      const cn=el('cn-controls'),relativeLabel=el('relative');
      if(cn.parentElement!==container){
        container.insertBefore(cn,plot?el('plot-range'):null);
        container.insertBefore(relativeLabel,plot?el('plot-range'):null);
      }
      show('cn-controls',conditions.some(cnKey));
      show('relative',conditions.some(relative));
      if(!relativeLabel.hidden)note('relative-name',ui('参考结构')+' · '+(this.overlays[0]?.name||ui('帧')+' 1'));
    }
    clearCategories(){
      clearTimeout(this.categoryTimer);
      this.categoriesFrame=null;
      el('equals').replaceChildren();set('category','');show('category',false);
      el('categories').replaceChildren();
    }
    suggestCategory(){
      if(!this.categoriesFrame||el('category').hidden)return;
      const query=val('category').toLowerCase(),matches=new Set();
      for(const v of fields.pool(this.categoriesFrame).get(this.categoriesKey).values){
        if(v!=null&&v!==''&&String(v).toLowerCase().includes(query))matches.add(String(v));
        if(matches.size>=128)break;
      }
      el('categories').replaceChildren(...Array.from(matches,v=>choice(v,v,true)));
    }
    countValue(){
      return val(el('count-search').hidden?'count-value':'count-search');
    }
    countChoices(frame,field,category){
      const earlier=this.countSource;
      if(category==null&&earlier?.field===field&&earlier.frame===frame)return;
      const previous=category??(earlier?.field===field?this.countValue():'');
      this.countSource={frame,field};
      this.labelChoices(frame,field,previous,'count-value','count-search','count-list','全部类别');
    }
    categories(frame,field){
      if(this.categoriesFrame===frame&&this.categoriesKey===field)return;
      const previous=val(el('category').hidden?'equals':'category');
      this.categoriesFrame=frame;this.categoriesKey=field;
      this.labelChoices(frame,field,previous,'equals','category','categories','全部');
    }
    labelChoices(frame,field,previous,menu,input,list,all){
      const values=fields.pool(frame).get(field).values;
      const names=new Set();
      for(const v of values){
        if(v!=null&&v!=='')names.add(String(v));
        if(names.size>128)break;
      }
      // A unique label per atom must not produce a million DOM options.
      const search=names.size>128;
      if(previous)names.add(previous);
      const choices=[...names].sort().map(v=>choice(v,v,true));
      show(input,search);show(menu,!search);
      if(search){el(list).replaceChildren(...choices);set(input,previous);}
      else{el(menu).replaceChildren(choice(all,''),...choices);set(menu,previous);}
    }
    drawMap(){
      const frame=this.app.frame,filter=fields.describe(frame,val('filter')),legend=this.data?.legend;
      const numeric=!!val('color')&&!fields.describe(frame,val('color'))?.category;
      el('palette').disabled=!numeric;
      for(const id of ['small','large'])el(id).disabled=!val('size');
      for(const id of ['scale','every'])el(id).disabled=!val('vector');
      for(const id of ['min','max'])el(id).disabled=!filter;
      this.parameters([...keys.map(val),val('distribution')],false);
      show('bounds',!filter?.category);
      if(filter?.category)this.categories(frame,val('filter'));
      else {show('equals',false);show('category',false);this.categoriesFrame=null;}
      show('domain',numeric);show('freeze',numeric||val('size')||val('vector'));
      for(const [id,key] of [['low','min'],['high','max']])el(id).placeholder=fmt(legend?.[key]);
      active('freeze',this.locked());
      note('freeze',ui(this.locked()?'自动范围':'固定范围'));
      const count=this.data?.mask?this.app.views.visibleIndices.length:null;
      el('select').disabled=!count;
      note('select',count!=null?ui('选中')+' '+count:ui('选中匹配项'));
      const countOnly=fields.describe(frame,val('distribution'))?.category;
      el('to-plot').title=countOnly?'绘制类别数量曲线':'绘制属性曲线';
      el('to-plot').setAttribute('aria-label',el('to-plot').title);
    }
    visual(){
      if(!this.store||!this.visible()||!this.app.frame||!this.app.views?.scene)return;
      const {frame,views,selection}=this.app;
      if(this.page==='plot')this.drawCurve();
      if(this.page==='slice')this.points=StructureLabCharts.section(views.scene.frame,this.data?.section,views,selection);
      if(this.page!=='map')return;
      const key=val('distribution');
      const m=this.mapping(),context={cutoff:m.cutoff,neighbor:m.neighbor,reference:this.overlays[0]?.frame||this.first,
        displacement:this.data?.displacement};
      try{
        const field=fields.pool(frame,context).get(key);
        this.bins=StructureLabCharts.histogram(field,m.color?.field===key?this.data?.legend:null,m.filter?.field===key?m.filter:null,frame);
      }catch(error){
        this.bins=null;StructureLabCharts.histogram(null);this.error(error.message);
      }
    }
    draw(){
      if(!this.store||!this.app.frame)return;
      this.ensure();
      this.error(this.warning||'');
      if(!this.warning&&this.data?.errors.length){
        note('message',this.data.errors.map(ui).join(' · '));show('message',true);
      }
      if(this.page==='map')this.drawMap();
      if(this.page==='plot')this.drawPlot();
      if(this.page==='compare')this.drawLayers();
      if(this.page==='paths')this.motion.drawPaths();
      if(this.page==='surface')this.motion.drawSurface();
      if(this.page==='slice'){
        const section=this.data?.section;
        const preview=section||(!checked('enabled')&&this.app.views?.scene?StructureLayers.section(this.app.views.scene.frame,{normal:[0,0,1],guide:false}):null);
        if(preview){
          el('shift').min=Math.min(0,preview.min);el('shift').max=Math.max(.01,preview.max);
          set('shift',num('offset'));
        }
        note('slice-count',section?this.app.views.visibleIndices.length+' / '+this.app.frame.atoms.length:'');
        el('width').disabled=val('side')!=='slab';
        el('cross-select').disabled=!section||!this.app.views.visibleIndices.length;
      }
      this.visual();
    }
    legend(){
      const elLegend=el('legend'),data=this.data;
      const {legend,arrowStats}=data||{},errors=data?.errors;
      const names=fields.describeKey;
      const content=[];
      const span=(text,cls='')=>{
        const s=document.createElement('span');s.textContent=text;s.className=cls;content.push(s);return s;
      };
      if(legend){
        span(ui(names(this.app.frame,legend.field)),'lab-key');
        if(legend.categories){
          const entries=legend.only==null?[...legend.categories]:[[legend.only,legend.categories.get(legend.only)]];
          for(const [name,color] of entries.slice(0,4))span(name,'lab-class').style.setProperty('--mark',hex(color));
          if(entries.length>4)span('…','lab-more');
        }else{
          span(fmt(legend.min));
          span('','lab-ramp').style.background=legend.min===legend.max?hex(fields.ramp(legend.palette,.5)):
            'linear-gradient(90deg,'+fields.ramps[legend.palette].map(hex).join(',')+')';
          span(fmt(legend.max));
        }
      }
      if(arrowStats)span('↗ '+val('vector').replace('@displacement',ui('位移'))+' ×'+fmt(arrowStats.factor)+
        (arrowStats.drawn<arrowStats.count?' · '+arrowStats.drawn+'/'+arrowStats.count:''),'lab-note lab-detail');
      if(data?.mask)span(this.app.views.visibleIndices.length+' / '+this.app.frame.atoms.length,'lab-detail');
      this.motion.legend(span);
      if(errors?.length)span(ui(errors[0]),'lab-note');
      show('legend',content.length);
      if(!content.length)return;
      elLegend.replaceChildren(...content);
      elLegend.title=content.map(s=>s.textContent).filter(Boolean).join(' · ');
    }
  }
  root.StructureWorkbench=Workbench;
})(window);
