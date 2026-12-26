/* Display-only lattice images. Keep one source model, even during playback. */
(function(root){
  'use strict';
  const single=Object.freeze([1,1,1]),maxAxis=12,maxAtoms=2000000;
  function axes(frame){
    const cell=frame?.cell;
    const available=single.map((_,i)=>{
      const v=cell?.[i];
      return v?.length===3&&v.every(Number.isFinite)&&Math.hypot(...v)>1e-8;
    });
    const aligned=available.every((ok,i)=>!ok||cell[i].every((n,k)=>k===i?n>0:Math.abs(n)<1e-7));
    return {available,names:aligned?['X','Y','Z']:['a','b','c']};
  }
  function check(frame,counts){
    if(!Array.isArray(counts)||counts.length!==3||!single.every((_,i)=>
        Number.isInteger(counts[i])&&counts[i]>=1&&counts[i]<=maxAxis))
      throw Error('每个方向的重复次数应为 1 到 12 的整数');
    const total=counts[0]*counts[1]*counts[2];
    if(total===1)return;
    // A supplied vacuum vector may be repeated deliberately. This has no
    // bearing on the PBC flags used for wrapping, neighbours or measurements.
    const {available}=axes(frame);
    if(counts.some((n,i)=>n>1&&!available[i]))throw Error('该方向缺少有效晶胞向量');
    if(total*frame.atoms.length>maxAtoms)throw Error('重复显示超过 200 万个原子，请减少重复次数');
  }

  function translateMatrix(out,m,x,y,z){
    for(let i=0;i<3;i++)out[12+i]=m[12+i]+x*m[i]+y*m[i+4]+z*m[i+8];
  }
  // Uniforms are program-local, not shared between panes or exported views.
  const lastImages=new WeakMap();
  function draw(renderer,program,object,mode,n,indexed=true,spheres=0){
    const gl=renderer.getContext();
    // A joined surface has outer patches drawn once and may have a smaller
    // repeating interior. Its images use the same basis as the source atoms.
    const counts=object.geometry?.lensCopies??this.counts;
    const instances=counts===this.counts?this.total:counts[0]*counts[1]*counts[2];
    if(!renderer.isWebGL1()){
      let entry=lastImages.get(program);
      if(!entry){
        entry={basis:gl.getUniformLocation(program,'latticeBasis'),xy:gl.getUniformLocation(program,'latticeXY')};
        lastImages.set(program,entry);
      }
      if(entry.images!==this||entry.counts!==counts){
        if(entry.images!==this)gl.uniformMatrix3fv(entry.basis,false,this.basis);
        gl.uniform2i(entry.xy,counts[0],counts[1]);
        entry.images=this;entry.counts=counts;
      }
      if(indexed)gl.drawElementsInstanced(mode,n,gl.UNSIGNED_SHORT,0,instances);
      else gl.drawArraysInstanced(mode,0,n,instances);
      return;
    }
    // WebGL1 has no gl_InstanceID. Replay the existing buffers with a
    // translated view matrix, including 3Dmol's ANGLE sphere fallback.
    const uniform=program.uniforms.modelViewMatrix;
    const original=object._modelViewMatrix.elements,shifted=new Float32Array(original);
    for(let i=0;i<instances;i++){
      translateMatrix(shifted,original,...offset(this,i,counts));
      gl.uniformMatrix4fv(uniform,false,shifted);
      if(spheres)renderer._extInstanced.drawElementsInstancedANGLE(mode,n,gl.UNSIGNED_SHORT,0,spheres);
      else if(indexed)gl.drawElements(mode,n,gl.UNSIGNED_SHORT,0);
      else gl.drawArrays(mode,0,n);
    }
    gl.uniformMatrix4fv(uniform,false,original);
  }
  function plan(frame,counts){
    if(counts==null||counts===single)return null;
    check(frame,counts);
    const total=counts[0]*counts[1]*counts[2];
    if(total===1)return null;
    const basis=new Float32Array(9);
    for(let i=0;i<3;i++)if(counts[i]>1)basis.set(frame.cell[i],3*i);
    return {counts:Object.freeze([...counts]),total,basis,draw};
  }
  function offset({basis:v,counts},index,[a,b]=counts){
    const x=index%a,y=Math.floor(index/a)%b,z=Math.floor(index/(a*b));
    return [x*v[0]+y*v[3]+z*v[6],x*v[1]+y*v[4]+z*v[7],x*v[2]+y*v[5]+z*v[8]];
  }
  function bounds(base,images){
    if(!images)return base;
    // A skewed lattice can extend in both signs of any Cartesian axis.
    const min=base.min.slice(),max=base.max.slice();
    for(let i=0;i<3;i++)for(let j=0;j<3;j++){
      const step=(images.counts[i]-1)*images.basis[3*i+j];
      min[j]+=Math.min(0,step);max[j]+=Math.max(0,step);
    }
    return {min,max,fullScene:true};
  }

  function enters(origin,direction,base,shift,best){
    let lo=0,hi=best;
    for(let i=0;i<3;i++){
      // Leave room for sticks and a small numerical margin at the silhouette.
      const left=base.min[i]+shift[i]-origin[i]-.5,right=base.max[i]+shift[i]-origin[i]+.5;
      if(Math.abs(direction[i])<1e-12){
        if(left>0||right<0)return false;
        continue;
      }
      const a=left/direction[i],b=right/direction[i];
      lo=Math.max(lo,Math.min(a,b));hi=Math.min(hi,Math.max(a,b));
      if(lo>hi)return false;
    }
    return true;
  }
  function pick(viewer,x,y,images,base){
    if(!images)return viewer.targetedObjects(x,y,{})[0]?.clickable.index;
    const {raycaster,camera,modelGroup}=viewer;
    raycaster.setFromCamera({x,y,z:-1},camera);
    const inverse=new $3Dmol.Matrix4().getInverse(modelGroup.matrixWorld);
    const pos=raycaster.ray.origin.clone().applyMatrix4(inverse);
    const dir=raycaster.ray.direction.clone().transformDirection(inverse);
    const origin=[pos.x,pos.y,pos.z],direction=[dir.x,dir.y,dir.z];
    const matrixWorld=new $3Dmol.Matrix4().copy(modelGroup.matrixWorld);
    const candidates=viewer.selectedAtoms({});
    let nearest=Infinity,hit;
    for(let i=0;i<images.total;i++){
      const shift=offset(images,i);
      if(!enters(origin,direction,base,shift,nearest))continue;
      translateMatrix(matrixWorld.elements,modelGroup.matrixWorld.elements,...shift);
      const first=raycaster.intersectObjects({matrixWorld},candidates)[0];
      if(first&&first.distance<nearest){nearest=first.distance;hit=first.clickable.index;}
    }
    return hit;
  }
  function box(viewer,rect,atoms,indices,images,start,end){
    // Test in clip space. Avoid allocating a screen-point object per image
    // and preserve file order when several images contain the same atom.
    const {camera,modelGroup}=viewer;
    const view=new $3Dmol.Matrix4().multiplyMatrices(camera.matrixWorldInverse,modelGroup.matrixWorld);
    const m=new $3Dmol.Matrix4().multiplyMatrices(camera.projectionMatrix,view).elements;
    const left=2*(Math.min(start.x,end.x)-rect.left)/rect.width-1;
    const right=2*(Math.max(start.x,end.x)-rect.left)/rect.width-1;
    const top=1-2*(Math.min(start.y,end.y)-rect.top)/rect.height;
    const bottom=1-2*(Math.max(start.y,end.y)-rect.top)/rect.height;
    const shifts=[];
    for(let i=0;i<images.total;i++){
      const [x,y,z]=offset(images,i);
      shifts.push([0,1,3].map(k=>m[k]*x+m[k+4]*y+m[k+8]*z));
    }
    return indices.filter(index=>{
      const {x,y,z}=atoms[index];
      const px=m[0]*x+m[4]*y+m[8]*z+m[12],py=m[1]*x+m[5]*y+m[9]*z+m[13],pw=m[3]*x+m[7]*y+m[11]*z+m[15];
      for(const shift of shifts){
        const w=pw+shift[2];
        if(w>0&&px+shift[0]>=left*w&&px+shift[0]<=right*w&&py+shift[1]>=bottom*w&&py+shift[1]<=top*w)return true;
      }
      return false;
    });
  }
  function controls(panel,apply){
    let frame,current=single,layout='',visible=0;
    const summary=panel.querySelector('#repeat-summary');
    const warning=panel.querySelector('#repeat-warning');
    const template=panel.querySelector('template');
    const presets=Array.from(panel.querySelectorAll('[data-repeat]'),button=>({
      button,counts:Array.from(button.dataset.repeat,Number)
    }));
    const rows=single.map((_,i)=>{
      const row=template.content.firstElementChild.cloneNode(true);
      template.parentElement.append(row);
      const label=row.querySelector('label'),input=row.querySelector('input');
      const [minus,plus]=row.querySelectorAll('button');
      label.htmlFor=input.id='repeat-'+'xyz'[i];
      input.max=maxAxis;
      const update=n=>change(current.map((value,k)=>i===k?n:value));
      minus.onclick=()=>update(current[i]-1);
      plus.onclick=()=>update(current[i]+1);
      input.onchange=()=>update(input.valueAsNumber);
      input.onkeydown=event=>{
        if(event.key==='Enter'){event.preventDefault();input.blur();}
        if(event.key==='Escape'){
          event.stopPropagation();input.value=current[i];input.blur();
        }
      };
      return {label,input,minus,plus};
    });
    for(const {button,counts} of presets)button.onclick=()=>change(counts);
    function change(counts){
      try{
        check(frame,counts);
        if(counts.some((v,i)=>v!==current[i]))apply(counts);
        set(counts);
      }catch(error){
        paint();
        warning.textContent=error.message;warning.hidden=false;
      }
    }
    function set(counts){
      current=counts.every(n=>n===1)?single:Object.freeze([...counts]);
      paint();
    }
    function describe(){
      const count=visible*current[0]*current[1]*current[2];
      summary.textContent=panel.open&&count?'显示 '+count.toLocaleString('en-US')+' 个原子':current.join(' × ');
    }
    panel.addEventListener('toggle',describe);
    function setVisible(count){
      if(count===visible)return;
      visible=count;
      if(panel.open)describe();
    }
    function paint(){
      if(!frame)return;
      const {available,names}=axes(frame);
      const total=current[0]*current[1]*current[2];
      describe();
      panel.classList.toggle('repeated',total>1);
      warning.hidden=true;
      rows.forEach(({label,input,minus,plus},i)=>{
        const name=names[i],n=current[i];
        label.textContent=name;
        input.setAttribute('aria-label',name+' 方向的重复次数');
        minus.setAttribute('aria-label','减少 '+name+' 方向的重复次数');
        plus.setAttribute('aria-label','增加 '+name+' 方向的重复次数');
        input.disabled=!available[i];
        input.value=n;
        minus.disabled=n===1;
        plus.disabled=!available[i]||n===maxAxis||total/n*(n+1)*frame.atoms.length>maxAtoms;
      });
      for(const {button,counts} of presets){
        const active=counts.every((n,i)=>n===current[i]);
        button.setAttribute('aria-pressed',String(active));
        button.disabled=counts[0]>1&&(counts.some((n,i)=>n>1&&!available[i])||
          counts[0]*counts[1]*counts[2]*frame.atoms.length>maxAtoms);
      }
      if(rows.some(({plus,input},i)=>
          !input.disabled&&current[i]<maxAxis&&plus.disabled)){
        warning.textContent='重复显示上限为 200 万个原子';warning.hidden=false;
      }
    }
    function sync(next){
      frame=next;
      if(!frame){
        current=single;layout='';visible=0;panel.hidden=true;panel.open=false;return;
      }
      // NPT trajectories change the basis every frame. Keep the DOM and
      // partially edited fields untouched until the available controls change.
      const {available,names}=axes(frame);
      const key=names[0]+available.join('')+':'+frame.atoms.length;
      if(key===layout)return;
      layout=key;
      panel.hidden=!available.some(Boolean);
      if(current!==single){
        try{check(frame,current);}catch{current=single;}
      }
      paint();
    }
    return {get value(){return current;},sync,set,setVisible};
  }
  const api={single,maxAxis,axes,check,plan,offset,bounds,pick,box,controls};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  else root.StructureRepeat=api;
})(globalThis);
