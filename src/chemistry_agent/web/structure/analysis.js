/* The same inspector, selection and scene are used in the desktop and MCP app. */
(function(root){
  'use strict';
  const $=id=>document.getElementById(id);
  const label=r=>[r.chain,r.name+r.resid].filter(Boolean).join(' · ');
  const option=([value,name])=>new Option(name,value);
  async function copy(text){
    try{
      await navigator.clipboard.writeText(text);
      return '已复制';
    }catch{
      const field=document.createElement('textarea'),prior=document.activeElement;
      field.value=text;field.style.cssText='position:fixed;opacity:0;inset:0';
      document.body.append(field);field.select();
      try{if(document.execCommand('copy'))return '已复制';}
      catch{/* Embedded webviews may deny both clipboard mechanisms. */}
      finally{field.remove();prior?.focus({preventScroll:true});}
      return '无法写入剪贴板';
    }
  }
  function number(id,fallback){
    const el=$(id);
    const n=el.valueAsNumber;
    if(!Number.isFinite(n)||n<Number(el.min)||n>Number(el.max)||el.step==='1'&&!Number.isInteger(n))el.value=fallback;
    return Number(el.value);
  }
  class Sequence {
    constructor(panel){
      this.panel=panel;
      $('sequence-chain').onchange=()=>{this.anchor=null;this.draw(true);};
      $('sequence-search').oninput=()=>this.search();
      $('sequence-search').onkeydown=e=>{
        if(e.key==='Enter'){
          const button=$('residue-strip').querySelector('button.hit:not(:disabled)');
          if(button)this.pick(Number(button.dataset.site),false);
        }
      };
      $('sequence-all').onclick=()=>{
        const ids=this.rows.flatMap(r=>r.indices);
        panel.app.select(ids);panel.app.views.focus(ids);
      };
      $('sequence-near').onclick=()=>{
        const target=this.sites[Number($('sequence-site').value)];
        if(target)panel.enter(target.indices);
      };
      const strip=$('residue-strip');
      strip.addEventListener('pointerdown',e=>{
        const button=e.target.closest('[data-site]');
        if(e.button!==0||!button||button.disabled)return;
        const p=Number(button.dataset.site);
        this.start=this.end=e.shiftKey&&this.anchor!=null?this.anchor:p;
        this.end=p;this.append=e.ctrlKey||e.metaKey;
        this.drag=e.pointerId;strip.setPointerCapture(e.pointerId);this.preview();
      });
      strip.addEventListener('pointermove',e=>{
        const button=document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-site]');
        if(!button)return;
        const i=Number(button.dataset.site);
        $('sequence-id').textContent=button.title;
        if(this.drag===e.pointerId&&i!==this.end){this.end=i;this.preview();}
      });
      strip.addEventListener('pointerleave',()=>{if(this.drag==null)this.describe();});
      strip.addEventListener('pointerup',e=>{
        if(e.pointerId!==this.drag)return;
        this.drag=null;this.preview();this.pick(this.end,this.append,this.start);
      });
      strip.addEventListener('lostpointercapture',()=>{this.drag=null;this.preview();});
      strip.addEventListener('click',e=>{
        const b=e.target.closest('[data-site]');
        if(e.detail===0&&b&&!b.disabled)this.pick(Number(b.dataset.site),e.metaKey||e.ctrlKey,e.shiftKey?this.anchor:null);
      });
    }
    clear(){
      this.rows=this.sites=this.active=null;this.anchor=this.drag=null;
      this.structure=null;this.key=null;
      this.target=null;this.contactSet=null;
      $('sequence-contacts').replaceChildren();$('sequence-contacts').hidden=true;
      $('residue-strip').replaceChildren();$('sequence-search').value='';
    }
    preview(){
      for(const b of $('residue-strip').children){
        const i=Number(b.dataset.site);
        b.classList.toggle('preview',this.drag!=null&&i>=Math.min(this.start,this.end)&&i<=Math.max(this.start,this.end));
      }
    }
    pick(end,append,from=null){
      const start=from??end,ids=this.rows.slice(Math.min(start,end),Math.max(start,end)+1).flatMap(r=>r.indices);
      if(!ids.length)return;
      this.anchor=end;
      const {app}=this.panel;
      app.select(append?StructureSelection.toggleIndices(app.selection,ids):ids);
      if(!append)app.views.focus(ids,7);
    }
    search(){
      const query=$('sequence-search').value.trim().toUpperCase();
      let first=null;
      for(const b of $('residue-strip').children){
        const r=this.rows[Number(b.dataset.site)];
        const hit=!!query&&(r.resid.toUpperCase()===query||r.name.toUpperCase()===query||
          (r.name+r.resid).toUpperCase()===query||StructureContext.letter(r.name)+r.resid===query);
        b.classList.toggle('hit',hit);
        if(hit&&!first)first=b;
      }
      if(first)first.scrollIntoView({block:'nearest',inline:'nearest'});
    }
    describe(){
      const name=this.active?.title||'';
      $('sequence-id').textContent=name;
    }
    contacts(local,at,selected){
      const row=$('sequence-contacts'),app=this.panel.app;
      const entries=local?.contacts;
      row.hidden=!entries?.length;
      const neighbors=new Set();
      if(row.hidden){this.contactSet=null;return neighbors;}
      const refresh=this.contactSet!==entries;
      this.contactSet=entries;
      const fragment=document.createDocumentFragment();
      for(const [i,contact] of entries.entries()){
        const {index,distance}=contact,r=at[index];
        if(!r)continue;
        neighbors.add(r);
        // Keep long solvent lists bounded in large assemblies.
        if(i>=100)continue;
        const button=refresh?document.createElement('button'):row.children[i];
        if(refresh){
          button.dataset.noI18n='';
          button.textContent=[r.chain,r.name+r.resid].filter(Boolean).join(' ');
          if(distance!=null){
            const value=document.createElement('span');
            value.textContent=distance.toFixed(2)+' Å';button.append(value);
            button.title=app.frame.atoms[contact.seed].name+' – '+app.frame.atoms[index].name;
          }
          button.onclick=()=>{
            if(app.frame!==this.structure){this.draw();return;}
            app.select(r.indices.filter(k=>!app.frame.atoms[k].virtual));
          };
          fragment.append(button);
        }
        button.setAttribute('aria-pressed',String(r.indices.some(k=>selected.has(k))));
      }
      if(refresh){
        if(entries.length>100){
          const more=document.createElement('span');more.textContent='+'+(entries.length-100);fragment.append(more);
        }
        row.replaceChildren(fragment);row.scrollLeft=0;
      }
      return neighbors;
    }
    draw(manual=false){
      const {app}=this.panel,frame=app.frame;
      const {chains,at,residues}=StructureContext.groups(frame);
      const control=$('sequence-chain'),strip=$('residue-strip'),site=$('sequence-site');
      if(this.structure!==frame){
        const prior=control.value,oldSite=site.value;
        control.replaceChildren(...[...chains].map(([key,rows])=>new Option(
          [key||'未命名链',frame.protein.chains.get(key)?.polymer,rows.length].filter(Boolean).join(' · '),key)));
        if(chains.has(prior))control.value=prior;
        this.sites=Array.from(residues.values()).filter(r=>r.kind==='ligand'||r.kind==='modified');
        this.sites.sort((a,b)=>a.indices.length-b.indices.length);
        site.replaceChildren(...this.sites.map((r,i)=>new Option([r.chain,r.name,r.resid].filter(Boolean).join(' · '),i)));
        if(oldSite&&this.sites[Number(oldSite)])site.value=oldSite;
        site.hidden=$('sequence-near').hidden=!this.sites.length;
        this.structure=frame;
      }
      const selected=new Set(app.selection),target=at[app.selection.at(-1)];
      const nearby=this.contacts(app.views.scene.options.local,at,selected);
      const changed=target?.key!==this.target;
      this.target=target?.key;
      if(changed&&!manual&&target&&StructureContext.polymer(target.kind)&&chains.has(target.chain))control.value=target.chain;
      const rows=this.rows=StructureContext.sequence(frame,control.value);
      const key=control.value+'|'+rows.map(r=>r.name+r.resid+(r.indices.length?'':'.')).join('/');
      if(key!==this.key){
        this.key=key;this.anchor=null;
        const fragment=document.createDocumentFragment();
        for(const [i,r] of rows.entries()){
          const b=document.createElement('button'),n=document.createElement('span');
          b.dataset.site=i;b.disabled=!r.indices.length;
          n.textContent=r.resid||'·';
          b.append(StructureContext.letter(r.name),n);
          b.title=[r.chain,r.name,r.resid].filter(Boolean).join(' ');
          b.setAttribute('aria-label',b.title);fragment.append(b);
        }
        strip.replaceChildren(fragment);strip.scrollTop=0;this.search();
      }
      let missing=0,hidden=0,closest=null;this.active=null;
      const {display,protein}=app.views.scene.options;
      const visible=k=>display.overrides.get(k)?.visible??!display.hiddenElements.has(frame.atoms[k].elem);
      for(const [i,b] of Array.from(strip.children).entries()){
        const r=rows[i],active=r.indices.some(k=>selected.has(k));
        const off=r.indices.length&&((protein.chain!=null&&protein.chain!==r.chain)||!r.indices.some(visible));
        if(off)hidden++;if(!r.indices.length)missing++;
        b.classList.toggle('occluded',!!off);b.setAttribute('aria-pressed',String(active));
        b.classList.toggle('in-neighborhood',nearby.has(r));
        if(!closest&&nearby.has(r))closest=b;
        if(active&&(!this.active||r===target))this.active=b;
      }
      $('sequence-size').textContent=(rows.length-missing)+' / '+rows.length;
      $('sequence-missing').hidden=!missing;
      $('sequence-hidden').hidden=!hidden;
      $('segment-note').hidden=!frame.protein.unknownChains;
      const current=this.active||closest;
      if(changed&&current){
        const y=current.getBoundingClientRect().top-strip.getBoundingClientRect().top;
        if(y<0||y+current.offsetHeight>strip.clientHeight){
          const height=current.offsetHeight+3;
          strip.scrollTop=Math.max(0,Math.round((strip.scrollTop+y)/height-1)*height);
        }
      }
      this.describe();
    }
  }

  class Coordination {
    constructor(panel){
      this.panel=panel;
      for(const id of ['cn-cutoff','cn-element','cn-neighbor','cn-bulk','cn-side','cn-axis','cn-only','cn-enabled']){
        $(id).onchange=()=>{
          if(id==='cn-element')$('cn-neighbor').value=$('cn-element').value;
          if(id!=='cn-only')this.filter=null;
          if(id!=='cn-enabled')$('cn-enabled').checked=true;
          this.apply();
        };
      }
      $('cn-reset').onclick=()=>{this.filter=null;this.apply();};
      $('cn-select').onclick=()=>{
        const cn=this.current();
        if(!cn)return;
        const ids=this.filter==null?[...cn.bins.values()].flat():cn.bins.get(this.filter)||[];
        if(ids.length)this.panel.app.select(ids.slice());
      };
      $('cn-copy').onclick=async()=>{
        const {app}=this.panel,{frame,index}=app,cn=this.current();
        if(!cn)return;
        const {element,neighbor,cutoff,bulk,side,axis,filter}=app.views.scene.options.coordination;
        const origin=frame.origin||[0,0,0];
        const columns=['frame','index','id','element','CN','x_A','y_A','z_A','center','neighbor','cutoff_A','side','normal','CN_lt'];
        const lines=[columns.join('\t')],info=[element,neighbor,cutoff,side,['bc','ca','ab'][axis],side==='all'?'':bulk];
        for(let i=0;i<cn.counts.length;i++){
          if(!cn.active[i]||filter!=null&&cn.counts[i]!==filter)continue;
          const a=frame.atoms[i];
          const coord=[a.x,a.y,a.z].map((v,k)=>v+origin[k]);
          const id=String(a.sourceId??a.id??'').replace(/[\n\r\t]/g,' ').replace(/^[=+@-]/,"'$&");
          lines.push([index+1,i+1,id,a.elem,cn.counts[i],...coord,...info].join('\t'));
        }
        const message=await copy(lines.join('\n'));
        if(this.current()!==cn)return;
        $('cn-copy').textContent=message;
        clearTimeout(this.copyTimer);
        this.copyTimer=setTimeout(()=>{$('cn-copy').textContent='复制数据';},1600);
      };
      $('cn-plan').onclick=()=>panel.app.views.setOrientation(['yz','xz','xy'][Number($('cn-axis').value)]);
      $('cn-legend').onclick=()=>panel.open('coordination');
    }
    current(){return this.panel.app.views?.scene?.options.cn;}
    setup(frame){
      const elems=Array.from(new Set(frame.atoms.filter(a=>!a.virtual).map(a=>a.elem)));
      const cu=elems.includes('Cu');
      const entries=[...elems.map(e=>[e,e]),['*','所有元素']];
      for(const id of ['cn-element','cn-neighbor']){
        $(id).replaceChildren(...entries.map(option));$(id).value=cu?'Cu':elems[0];
      }
      $('cn-side').value=cu?'top':'all';$('cn-axis').value='2';
      $('cn-bulk').value='12';$('cn-cutoff').value=cu?'3.05':'3';
      $('cn-enabled').checked=$('cn-only').checked=false;
      this.preferTop=cu&&frame.pbc?.[0]&&frame.pbc?.[1]&&!frame.pbc?.[2];
      this.first=true;this.filter=null;this.legendKey=null;
    }
    settings(){
      return $('cn-enabled').checked?{element:$('cn-element').value,neighbor:$('cn-neighbor').value,
        cutoff:number('cn-cutoff',3.05),side:$('cn-side').value,axis:Number($('cn-axis').value),
        bulk:number('cn-bulk',12),only:$('cn-only').checked,filter:this.filter}:null;
    }
    apply(){
      if($('cn-enabled').checked)$('lab-color').value='';
      this.first=false;
      this.panel.app.render();this.panel.inspector.draw();
    }
    legend(){
      const cn=this.current(),el=$('cn-legend');
      el.hidden=!cn;
      if(!cn)return;
      const key=[this.filter,...cn.bins.keys()].join('/');
      if(key===this.legendKey)return;
      this.legendKey=key;
      const children=['CN'];
      for(const n of cn.bins.keys()){
        if(this.filter!=null&&this.filter!==n)continue;
        const label=document.createElement('span');
        label.style.setProperty('--mark','#'+StructureSpatial.color(n).toString(16).padStart(6,'0'));
        label.textContent=n;children.push(label);
      }
      if(children.length===1)children.push(this.filter??'—');
      el.replaceChildren(...children);
    }
    draw(){
      if(this.first){
        this.first=false;$('cn-enabled').checked=true;
        const views=this.panel.app.views,pane=views.panes[views.active];
        const untouched=pane.preset==='xz'&&pane.fittedView&&views.saveCameras()[views.active]?.view.every((v,i)=>Math.abs(v-pane.fittedView[i])<1e-6);
        this.panel.app.render();
        if(this.preferTop&&untouched)views.setOrientation('xy');
      }
      const cn=this.current(),side=$('cn-side').value;
      $('cn-axis-field').hidden=['both','all'].includes(side);
      $('cn-bulk-field').hidden=side==='all';
      $('cn-plan').textContent=['YZ','XZ','XY'][Number($('cn-axis').value)];
      const list=$('cn-distribution');
      list.replaceChildren();
      $('cn-reset').hidden=this.filter==null;
      $('cn-only').disabled=!cn;
      const params=this.settings();
      $('cn-conditions').textContent=params?[params.element+'–'+params.neighbor,params.cutoff+' Å',
        params.side!=='all'?'CN < '+params.bulk:null,
        !['both','all'].includes(params.side)?$('cn-axis').selectedOptions[0].textContent:null].filter(Boolean).join(' · '):'';
      const count=cn?(this.filter==null?cn.size:cn.bins.get(this.filter)?.length||0):0;
      $('cn-copy').disabled=$('cn-select').disabled=!count;
      $('cn-count').textContent=cn?count+' / '+cn.total+' 个中心原子':'';
      if(!cn||!cn.size){
        const empty=document.createElement('span');
        empty.textContent=cn?'没有满足当前条件的原子':'开启配位着色以查看分布';list.append(empty);return;
      }
      const max=Math.max(...[...cn.bins.values()].map(v=>v.length));
      for(const [n,indices] of cn.bins){
        const item=document.createElement('button'),bar=document.createElement('i');
        item.setAttribute('aria-pressed',String(this.filter===n));item.title='筛选此配位数';
        item.style.setProperty('--mark','#'+StructureSpatial.color(n).toString(16).padStart(6,'0'));
        bar.style.setProperty('--amount',100*indices.length/max+'%');
        const size=document.createElement('span'),label=document.createElement('b');
        label.textContent='CN '+n;size.textContent=indices.length.toLocaleString();
        item.append(label,bar,size);
        item.onclick=()=>{this.filter=this.filter===n?null:n;this.apply();};
        list.append(item);
      }
    }
  }

  class Panel {
    constructor(inspector,app){
      this.app=app;this.inspector=inspector;
      for(const id of ['cn-options','metric-options','volume-options']){
        const button=$(id);
        button.onclick=()=>button.setAttribute('aria-expanded',String(button.getAttribute('aria-expanded')!=='true'));
      }
      this.sequence=new Sequence(this);
      this.coordination=new Coordination(this);
      this.metrics=new StructureMetricPanel(app);
      this.volume=new StructureVolumePanel(app);
      this.workbench=new StructureWorkbench(this);
      this.tabs=['workbench','sequence','coordination','metrics','volume'];
      for(const b of document.querySelectorAll('[data-analysis]'))b.onclick=()=>this.open(b.dataset.analysis);
      $('near-open').onclick=()=>this.enter(app.selection);
      $('near-exit').onclick=()=>this.exit();
      $('focus-selection').onclick=()=>app.views.focus(app.selection);
      $('select-unit').onchange=()=>{app.views?.setMode('select');$('mode-menu').open=false;};
      for(const id of ['near-radius','near-only','near-water','near-fixed']){
        $(id).onchange=()=>{
          app.render();
          if(id==='near-radius'||id==='near-only')this.focus();
        };
      }
      $('protein-whole').onchange=()=>{
        if($('protein-whole').checked)$('wrap').checked=false;
        app.render(true);
      };
    }
    clear(){
      this.metrics.clear();
      this.workbench.clear();
      this.sequence.clear();this.volume.clear();
      this.near=null;this.store=null;
      $('cn-enabled').checked=false;
      $('near-options').hidden=$('cn-legend').hidden=$('hbond-feedback').hidden=$('analysis-shortcuts').hidden=true;
      $('atom-actions').hidden=false;
      $('protein-whole').checked=false;$('whole-field').hidden=true;
      $('atom-panel').classList.remove('near');
    }
    setup(store,frame){
      this.store=store;
      this.workbench.setup(frame);
      const available={workbench:true,sequence:!!frame.protein,coordination:!frame.protein,
        metrics:store.count>1||!store.complete,volume:!!frame.volume};
      $('analysis-shortcuts').hidden=false;
      for(const tab of this.tabs){
        $(tab+'-tab').hidden=!available[tab];
        document.querySelector('[data-analysis="'+tab+'"]').hidden=!available[tab];
      }
      if(this.tabs.includes(this.inspector.tab)&&!available[this.inspector.tab])this.inspector.tab='particles';
      const unit=$('select-unit');
      unit.value='atom';
      unit.options[1].hidden=!frame.protein&&!frame.atoms.some(a=>a.residue&&a.resid);
      unit.options[2].hidden=!frame.protein;
      unit.options[2].textContent=frame.protein?.unknownChains?'连续片段':'链';
      const whole=!!(frame.protein?.md&&frame.cell&&frame.pbc?.some(Boolean));
      $('whole-field').hidden=!whole;$('protein-whole').checked=whole;
      $('near-water-field').hidden=!frame.protein?.hasWater;
      $('near-fixed-field').hidden=!available.metrics;
      $('near-water').checked=true;$('near-fixed').checked=$('near-only').checked=false;
      $('near-radius').value=5;
      if(available.coordination)this.coordination.setup(frame);
      if(available.metrics)this.metrics.setup(frame,store);
      if(frame.volume)this.volume.setup(frame);
    }
    indexing(){
      if(!this.store)return;
      this.workbench.indexing();
      const hide=this.store.complete&&this.store.count<2;
      $('metrics-tab').hidden=document.querySelector('[data-analysis="metrics"]').hidden=hide;
      if(hide&&this.inspector.tab==='metrics')this.open('particles');
      if(this.inspector.tab==='metrics'&&!$('structure-inspector').hidden)this.metrics.draw();
    }
    open(tab){
      if(!this.store||$(tab+'-tab').hidden)return;
      this.inspector.tab=tab;this.inspector.page=0;this.inspector.open(true);
      $(tab+'-tab').scrollIntoView({block:'nearest',inline:'nearest'});
    }
    draw(tab){
      const active=this.tabs.includes(tab);
      $('analysis-content').hidden=!active;
      $('inspector-content').hidden=active;
      document.querySelector('.inspector-filters').hidden=active;
      if(active){
        $('analysis-content').setAttribute('aria-labelledby',tab+'-tab');
        for(const id of this.tabs)$(id+'-panel').hidden=id!==tab;
        this[tab].draw();
      }
      return active;
    }
    enter(ids){
      if(!ids?.length)return;
      const app=this.app;
      app.stop();
      const original=this.near?.original??{cameras:app.views.saveCameras(),frame:app.frame,selection:app.selection.slice()};
      $('near-radius').value=5;
      this.near={source:app.frame,seeds:ids.slice(),original};
      $('near-options').hidden=false;$('atom-actions').hidden=true;
      $('atom-panel').classList.add('near');
      app.select(ids.slice(),true);this.focus();
    }
    focus(){
      const local=this.app.views.scene?.options.local;
      if(local)this.app.views.focus([...local.members],1.55);
    }
    exit(){
      if(!this.near)return;
      const {original}=this.near;this.near=null;
      $('near-options').hidden=true;$('atom-actions').hidden=false;
      $('atom-panel').classList.remove('near');
      this.app.select(StructureSelection.remap(original.frame,this.app.frame,original.selection),true);
      this.app.views.restoreCameras(original.cameras);
    }
    settings(){
      const neighborhood=this.near?{source:this.near.source,seeds:this.near.seeds,
        radius:number('near-radius',5),fixed:$('near-fixed').checked,water:$('near-water').checked,
        only:$('near-only').checked}:null;
      return {whole:$('protein-whole').checked,neighborhood,coordination:this.coordination.settings(),volume:this.volume.settings(),
        measurePbc:!!this.workbench.measurePbc&&StructureFields.periodic(this.app.frame),lab:this.workbench.settings()};
    }
    selectionInfo(){
      this.workbench.selectionInfo();
      const {views,selection}=this.app;
      if(!views)return;
      if(this.near){
        $('atom-panel').hidden=false;
        if(!selection.length){
          $('atom-title').textContent='邻域';$('atom-list').textContent='';$('measurement').textContent='';
          delete $('atom-panel').dataset.kind;
        }
      }
      if(this.app.frame.protein&&selection.length>4){
        const {at}=StructureContext.groups(this.app.frame),r=at[selection[0]];
        if(r&&selection.every(i=>at[i]===r))$('atom-title').textContent=label(r)+' · '+selection.length;
      }
      const cn=views.scene?.options.cn;
      if(selection.length===1&&cn&&cn.counts[selection[0]]>=0)
        $('atom-title').textContent+=' · CN '+cn.counts[selection[0]];
    }
    rendered(){
      const {views}=this.app,bonds=views.bonds;
      $('hbond-feedback').hidden=!bonds;
      if(bonds){
        $('hbond-feedback').textContent=!bonds.hasH?'需要显式氢坐标才能识别氢键':
          !bonds.candidates?'没有符合几何判据的氢键候选':!bonds.count?'候选均在当前视图之外':
          '氢键候选 · '+bonds.lines.length+' / '+bonds.candidates;
      }
      const {local}=views.scene.options;
      if(this.near){
        $('near-count').textContent=!local?'本帧缺少对应原子':this.app.frame.protein?
          local.residueCount+' 个邻近残基 · '+local.waterCount+' 个水分子':
          '局部原子 · '+local.members.size;
      }
      this.coordination.legend();
      this.workbench.legend();
    }
  }
  root.StructureAnalysis={Panel,copy};
})(window);
