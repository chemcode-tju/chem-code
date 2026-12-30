/* Explicit, cancellable analysis. Read a single snapshot in frame order and
 * retain only scalar results and the reference, never an array of frames. */
(function(root){
  'use strict';
  const $=id=>document.getElementById(id);
  const ui=s=>StructureI18n.translate(s,StructureI18n.language);
  const format=x=>Number(x.toPrecision(4)).toString();
  class MetricPanel {
    constructor(app){
      this.app=app;this.canvas=$('metric-chart');
      this.fields=['metric-reference','metric-stride','metric-measure','metric-align','metric-mode','metric-pbc'];
      for(const id of this.fields)$(id).onchange=()=>{this.cancel();this.result=this.graph=null;this.message='';this.draw();};
      $('metric-run').onclick=()=>this.busy?this.cancel(true):this.run();
      $('metric-copy').onclick=()=>this.copy();
      for(const mode of ['rmsd','rmsf'])$('metric-'+mode).onclick=()=>{
        this.mode=mode;this.hover=null;this.draw();
      };
      const canvas=this.canvas;
      canvas.onpointermove=e=>{if(this.result){this.hover=this.nearest(e);this.plot();}};
      canvas.onpointerleave=()=>{this.hover=null;this.plot();};
      canvas.onclick=e=>this.visit(this.nearest(e));
      canvas.onkeydown=e=>{
        if(!this.result)return;
        if(e.key==='Enter')this.visit(this.cursor());
        else if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){
          e.preventDefault();e.stopPropagation();
          const n=this.data().length;
          this.hover=e.key==='Home'?0:e.key==='End'?n-1:Math.max(0,Math.min(n-1,this.cursor()+(e.key==='ArrowLeft'?-1:1)));
          this.plot();
        }
      };
      new ResizeObserver(()=>this.plot()).observe(canvas);
      new MutationObserver(()=>this.plot()).observe(document.documentElement,{attributes:true,attributeFilter:['lang','data-theme']});
    }
    clear(){
      this.cancel();this.result=this.store=this.graph=this.positions=null;this.hover=null;this.message='';this.mode='rmsd';
    }
    setup(frame,store){
      this.clear();this.store=store;
      const groups=[['all','全部原子'],['heavy','非氢原子'],['selected','当前选择']];
      if(frame.protein){
        if(StructureMetrics.scope(frame,'ca').length)groups.unshift(['ca','Cα']);
        groups.push(['backbone','主链'],['protein','蛋白质']);
      }
      $('metric-measure').replaceChildren(...groups.map(([v,n])=>new Option(n,v)));
      $('metric-align').replaceChildren(new Option('同统计组','same'),...groups.map(([v,n])=>new Option(n,v)));
      if(groups[0][0]!=='ca'&&frame.protein)$('metric-measure').value='backbone';
      $('metric-mode').value='rigid';
      $('metric-reference').value=$('metric-stride').value='1';
      const pbc=!!frame.cell&&frame.pbc?.some(Boolean),whole=pbc&&!!frame.protein?.md;
      $('metric-pbc').hidden=!pbc;$('metric-pbc').options[2].hidden=!whole;
      $('metric-pbc').value=whole?'whole':'';
    }
    cancel(visible=false){
      this.ticket=(this.ticket||0)+1;this.busy=false;
      if(visible){this.message='已取消';this.draw();}
    }
    async run(){
      const store=this.store;
      if(!store?.complete||this.busy)return;
      this.app.stop();this.cancel();
      const ticket=this.ticket,ref=Number($('metric-reference').value)-1,stride=Number($('metric-stride').value);
      const measure=$('metric-measure').value,align=$('metric-align').value;
      const mode=$('metric-mode').value,periodic=$('metric-pbc').value;
      const selected=this.app.selection.slice(),current=this.app.frame;
      this.busy=true;this.result=this.graph=null;this.hover=null;this.message='';this.progress='';this.draw();
      let frameIndex=ref;
      try{
        if(!Number.isInteger(ref)||ref<0||ref>=store.count)throw Error('参考帧超出范围');
        if(!Number.isInteger(stride)||stride<1||stride>=store.count)throw Error('步长至少应覆盖两帧');
        const result=await StructureSeries.analyze(store,current,selected,
          {kind:'rmsd',reference:ref+1,step:stride,scope:measure,align,mode,periodic},{
            cancelled:()=>this.ticket!==ticket,
            frame:index=>{frameIndex=index;},
            progress:(n,total)=>{this.progress=n+' / '+total;this.draw();}
          });
        if(ticket===this.ticket)this.result=result.metricsResult;
      }catch(error){
        if(this.ticket!==ticket)return;
        this.message=(this.progress?'#'+(frameIndex+1)+' · ':'')+ui(error.message);
      }finally{
        if(this.ticket===ticket){this.busy=false;this.draw();}
      }
    }
    data(){return this.result[this.mode];}
    cursor(){
      if(this.hover!=null)return this.hover;
      const r=this.result;
      if(this.mode==='rmsd')return Math.max(0,Math.min(r.frames.length-1,Math.round((this.app.index-r.frames[0])/r.stride)));
      const i=this.app.selection.at(-1);
      if(i==null)return 0;
      const atom=this.app.frame.atoms[i];
      if(!r.slots)r.slots=new Map(r.ids.map((j,k)=>[r.reference.atoms[j].id??j,k]));
      return r.slots.get(atom?.id??i)??0;
    }
    nearest(e){
      if(!this.result||!this.positions?.length)return 0;
      const x=e.clientX-this.canvas.getBoundingClientRect().left,p=this.positions;
      let lo=0,hi=p.length-1;
      while(lo<hi){const k=(lo+hi)>>1;if(x>p[k])lo=k+1;else hi=k;}
      return lo>0&&Math.abs(x-p[lo-1])<Math.abs(x-p[lo])?lo-1:lo;
    }
    visit(k){
      const r=this.result;if(!r)return;
      this.app.stop();
      if(this.mode==='rmsd')this.app.go(r.frames[k]);
      else{
        try{
          const ids=StructureMetrics.correspondence(r.reference,this.app.frame,[r.ids[k]]);
          this.app.select(ids);this.app.views.focus(ids,4);
        }catch(e){this.message=e.message;this.draw();}
      }
    }
    draw(){
      if(!this.store)return;
      const r=this.result,complete=this.store.complete;
      for(const id of this.fields)$(id).disabled=!!this.busy;
      $('metric-align').disabled=this.busy||$('metric-mode').value==='raw';
      $('metric-reference').max=this.store.count;$('metric-stride').max=Math.max(1,this.store.count-1);
      $('metric-run').disabled=!complete||this.store.count<2;
      $('metric-run').textContent=this.busy?'取消':r?'重新计算':'计算';
      $('metric-copy').disabled=!r;
      const caption=id=>$(id).selectedOptions[0]?.textContent;
      $('metric-conditions').textContent=[caption('metric-mode'),$('metric-mode').value==='raw'?null:caption('metric-align'),
        '#'+$('metric-reference').value,'Δ '+$('metric-stride').value,$('metric-pbc').hidden?null:caption('metric-pbc')].filter(Boolean).join(' · ');
      for(const mode of ['rmsd','rmsf'])$('metric-'+mode).setAttribute('aria-pressed',String(this.mode===mode));
      this.canvas.hidden=!r;
      this.canvas.setAttribute('aria-label',this.mode==='rmsd'?'RMSD 曲线':'RMSF 曲线');
      $('metric-empty').hidden=!!r;
      $('metric-empty').textContent=this.busy?this.progress||'计算中…':this.message||(!complete?
        '正在索引轨迹…':/^GROMACS (?:XTC|TRR)/.test(this.app.frame.info?.source_format||'')?
          '计算前请确认拓扑和轨迹的原子顺序一致':'计算相对参考帧的 RMSD 和各原子的 RMSF');
      $('metric-value').textContent='';
      const info=$('metric-info');
      info.textContent=r?this.message||[r.external?ui('外部参考结构'):'',
        r.breaks?ui('主链存在断点 · '+r.breaks):ui(r.ids.length+' 个原子 · '+r.rmsd.length+' 帧')].filter(Boolean).join(' · '):'';
      if(r)this.plot();
    }
    plot(){
      const r=this.result,c=this.canvas;
      if(!r||!c.clientWidth||!c.clientHeight)return;
      const w=c.clientWidth,h=c.clientHeight,ratio=window.devicePixelRatio||1;
      if(w<80||h<48)return;
      c.width=Math.round(w*ratio);c.height=Math.round(h*ratio);
      const ctx=c.getContext('2d'),css=getComputedStyle(c);
      const text=css.color,muted=css.getPropertyValue('--muted').trim(),border=css.getPropertyValue('--border').trim();
      const rmsd=this.mode==='rmsd',values=this.data(),n=values.length,k=this.cursor();
      const left=45,right=w-14,top=15,bottom=h-22;
      if(this.graph?.values!==values||this.graph.width!==w){
        this.graph={values,width:w,...StructureMetrics.trace(values,rmsd?r.axis:null,left,right)};
      }
      const {peak,line,positions}=this.graph;
      const y=v=>bottom-(bottom-top)*v/peak;
      const axis=i=>rmsd?r.axis[i]:i+1;
      this.positions=positions;
      ctx.scale(ratio,ratio);ctx.font='11px '+css.fontFamily;
      ctx.lineWidth=1;ctx.strokeStyle=border;ctx.fillStyle=muted;ctx.textAlign='right';
      for(const v of [0,peak/2,peak]){
        const yy=y(v);
        ctx.beginPath();ctx.moveTo(left,yy);ctx.lineTo(right,yy);ctx.stroke();
        ctx.fillText(format(v),left-7,yy+3);
      }
      const xname=rmsd?(r.timed?r.timeUnit||ui('时间'):ui(r.model?'模型':'帧')):ui('统计组序号');
      ctx.textAlign='left';ctx.fillText('Å',6,top+3);ctx.fillText(format(axis(0)),left,h-5);
      ctx.textAlign='right';if(n>1)ctx.fillText(format(axis(n-1)),right,h-5);
      ctx.textAlign='center';ctx.fillText(xname,(right+left)/2,h-5);
      ctx.strokeStyle=text;ctx.lineWidth=1.6;ctx.lineJoin='round';ctx.beginPath();
      for(const i of line)ctx.lineTo(this.positions[i],y(values[i]));
      ctx.stroke();
      ctx.lineTo(this.positions.at(-1),bottom);ctx.lineTo(this.positions[0],bottom);ctx.closePath();
      ctx.fillStyle=text;ctx.globalAlpha=.055;ctx.fill();ctx.globalAlpha=1;
      const px=this.positions[k],py=y(values[k]);
      ctx.strokeStyle=muted;ctx.lineWidth=1;ctx.setLineDash([3,3]);ctx.beginPath();ctx.moveTo(px,top);ctx.lineTo(px,bottom);ctx.stroke();
      ctx.setLineDash([]);ctx.fillStyle=text;ctx.beginPath();ctx.arc(px,py,3.5,0,Math.PI*2);ctx.fill();
      const atom=rmsd?null:r.reference.atoms[r.ids[k]];
      const label=rmsd?(r.timed?format(axis(k))+' '+r.timeUnit+' · #'+(r.frames[k]+1):'#'+axis(k)):
        [atom.chain,atom.residue&&atom.residue+atom.resid,atom.name||atom.elem,'#'+(r.ids[k]+1)].filter(Boolean).join(' ');
      $('metric-value').textContent=label+' · '+values[k].toFixed(4)+' Å';
    }
    async copy(){
      const r=this.result;if(!r)return;
      const common=[r.external?'external':r.ref+1,r.measure,r.ids.length,r.mode,r.align,r.fit,r.periodic||'none',r.stride];
      const lines=[(this.mode==='rmsd'?['frame',r.timed?'time'+(r.timeUnit?'_'+r.timeUnit:''):r.model?'model':'index','RMSD_A']:['position','reference_atom','RMSF_A'])
        .concat(['reference_frame','group','atoms','transform','fit_group','fit_atoms','pbc','stride']).join('\t')];
      const values=this.data();
      for(let i=0;i<values.length;i++){
        const fields=this.mode==='rmsd'?[r.frames[i]+1,r.axis[i]]:[i+1,r.ids[i]+1];
        lines.push(fields.concat([values[i]],common).join('\t'));
      }
      const message=await StructureAnalysis.copy(lines.join('\n'));
      if(this.result===r){this.message=message;this.draw();}
    }
  }
  root.StructureMetricPanel=MetricPanel;
})(window);
