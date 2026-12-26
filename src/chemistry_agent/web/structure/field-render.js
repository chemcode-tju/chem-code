/* Compile descriptive, immutable analysis settings once per scene. Pane
 * rendering, snapshots and movie frames consume the same display geometry. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const fields=node?require('./fields.js'):root.StructureFields;
  const layers=node?require('./layers.js'):root.StructureLayers;
  const paths=node?require('./paths.js'):root.StructurePaths;
  const surfaces=node?require('./surface-mesh.js'):root.StructureSurfaceMesh;
  const appearance=node?require('./appearance.js'):root.StructureAppearance;
  const point=([x,y,z])=>({x,y,z});
  const colors=[0x168e9b,0xe09d39,0x8876cf,0xcb5680,0x57a957,0x557acc];
  // Capture the actual scaling used to draw this frame. Never mutate the
  // live form or the cached limits while an export runs.
  function freeze(mapping,data){
    const fixed={...mapping};
    if(mapping.color&&data?.legend&&!data.legend.categories){
      const {min,max,palette}=data.legend;
      fixed.color={...mapping.color,min,max,palette};
    }
    if(mapping.size&&data?.sizeDomain){
      const {min,max}=data.sizeDomain;
      fixed.size={...mapping.size,min,max};
    }
    if(mapping.vector&&data?.arrowStats)
      fixed.vector={...mapping.vector,scale:data.arrowStats.factor};
    return fixed;
  }
  function build(frame,shown,lab){
    const overlays=[],errors=[];
    let section=null,reference=lab.reference,displacement;
    if(lab.section)try{section=layers.section(shown,lab.section);}catch(error){errors.push(error.message);}
    for(const [k,layer] of (lab.overlays||[]).entries()){
      if(k===0)reference=layer.frame;
      try{
        const fit=layers.align(frame,layer.frame,layer.options);
        if(k===0)displacement=fit.displacement;
        // Match the image seen on screen even after wrapping, drift removal
        // or a change of image in the local protein environment.
        if(frame!==shown){
          for(const [i,j] of fit.mapping.entries())if(j>=0){
            const d=layers.sub(layers.vector(shown.atoms[i]),layers.vector(frame.atoms[i]));
            for(let c=0;c<3;c++)fit.xyz[j*3+c]+=d[c];
          }
        }
        overlays.push({...fit,frame:layer.frame,color:layer.color??colors[k%colors.length],index:k,hidden:layer.hidden});
      }catch(error){
        errors.push((layer.name||'#'+(k+1))+' · '+error.message);
        if(k===0)reference=null;
      }
    }
    const mapped=fields.map(frame,lab.mapping||{},{reference,displacement,periodic:lab.periodic,classColors:lab.classColors});
    errors.push(...mapped.errors);
    let trail=null,surface=null;
    if(lab.trail)try{trail=paths.display(frame,shown,lab.trail,lab.index);}
    catch(error){errors.push(error.message);}
    if(lab.surface)try{surface=surfaces.build(frame,shown,lab.surface,lab.wrapped);}
    catch(error){errors.push(error.message);}
    return {...mapped,errors,overlays,section,trail,surface,displacement,reference};
  }
  function apply(data,rules,frame){
    const context=data.trail?.[0]?.contextElement;
    const tracked=data.trail?new Set(data.trail.map(p=>p.i)):null;
    const atoms=data.surface?.options.atoms;
    const target=atoms==='target'?new Set(data.surface.result.indices):null;
    for(let i=0;i<rules.length;i++){
      const rule=rules[i];
      if(atoms==='none')rule.visible=false;
      else if(!tracked?.has(i)){
        if(context&&context!=='*'&&frame?.atoms[i]?.elem!==context)rule.visible=false;
        if(target&&!target.has(i))rule.visible=false;
      }
      if((data.mask&&!data.mask[i])||(data.section&&!data.section.mask[i]))rule.visible=false;
      if(data.colors?.[i]>=0)rule.color=data.colors[i];
      if(data.sizes){rule.scale*=data.sizes[i];rule.sizeFactor=data.sizes[i];}
    }
    // Small displacements otherwise lie completely inside the tracked
    // sphere. Keep a position marker when there is no explicit size field.
    for(const {i,site,focus} of data.trail||[]){
      if(!data.sizes&&rules[i].style==='sphere')rules[i].scale=Math.min(rules[i].scale,.16);
      if(focus&&site&&data.trail.length<=4)rules[site.atom-1].labels=true;
    }
  }
  function arrows(vector,frame,ids,rules,dark){
    const {data,scale,every=1}=vector;
    if(!(Number.isInteger(every)&&every>=1&&(scale==null||Number.isFinite(scale)&&scale>0)))throw Error('请检查矢量倍数和间隔');
    const candidates=[];
    let max=0;
    for(let j=0;j<ids.length;j+=every){
      const i=ids[j],norm=Math.hypot(data[i*3],data[i*3+1],data[i*3+2]);
      if(!Number.isFinite(norm)||norm<1e-12)continue;
      max=Math.max(norm,max);candidates.push(i);
    }
    const stride=Math.max(1,Math.ceil(candidates.length/1200));
    const factor=scale??(max?2/max:1);
    const output=[],isDelta=vector.field==='@displacement';
    for(let j=0;j<candidates.length;j+=stride){
      const i=candidates[j],pos=layers.vector(frame.atoms[i]),rule=rules[i];
      const delta=pos.map((_,k)=>data[i*3+k]*factor);
      const length=Math.hypot(...delta);
      if(!(Number.isFinite(length)&&length>1e-8))continue;
      const radius=rule.markerRadius??(rule.style==='stick'?.17:appearance.radius(frame.atoms[i].elem)*rule.scale*(rule.style==='ballstick'?.45:1));
      // Offset a glyph by the sphere radius. Its drawn shaft length stays
      // proportional to the data even for atoms of unequal size.
      const start=pos.map((x,k)=>x+delta[k]*(isDelta?-1-radius/length:radius/length));
      const end=start.map((x,k)=>x+delta[k]);
      output.push({start:point(start),end:point(end),radius:Math.min(.055,length*.07),radiusRatio:2.4,
        mid:1-Math.min(.38,.35/length)});
    }
    return {output,count:candidates.length,stride,factor,color:vector.color??(dark?0xffcf64:0x185b77)};
  }
  function prepare(data,frame,ids,rules,dark,include){
    const result={lines:[],models:[]},section=data.section;
    if(data.vector)try{
      const v=arrows(data.vector,frame,ids,rules,dark);
      data.arrowStats={count:v.count,drawn:v.output.length,factor:v.factor};
      for(const {start,end} of v.output){include(start);include(end);}
      result.arrows=v;
    }catch(error){data.errors.push(error.message);}
    function border(points,color){
      const output=[];
      for(let i=1;i<=points.length;i++){
        const a=points[i-1],b=points[i%points.length];
        const start=point(a),end=point(b);
        output.push({start,end});include(start);include(end);
      }
      if(output.length)result.lines.push({output,color});
    }
    for(const path of section?.borders||[])border(path,dark?0x74cfc4:0x237e77);
    result.tubes=[];
    for(const track of data.trail||[])if(rules[track.i].visible||data.surface?.options.atoms==='none')
      result.tubes.push(paths.tubes(track,section,include));
    if(data.surface?.mesh){
      result.surface=data.surface;
      for(const part of result.surface.mesh.parts)for(const p of part.vertexArr)include(p);
    }
    for(const layer of data.overlays){
      if(layer.hidden)continue;
      const {xyz,color}=layer,atoms=[];
      const hidden=new Set();
      for(const [i,j] of layer.mapping.entries())if(j>=0&&!rules[i].visible)hidden.add(j);
      for(const [j,a] of layer.frame.atoms.entries()){
        if(a.virtual||hidden.has(j))continue;
        const p=[xyz[j*3],xyz[j*3+1],xyz[j*3+2]];
        if(section&&!section.contains(p))continue;
        const pos=point(p),radius=appearance.radius(a.elem)*.84;
        atoms.push({...pos,elem:a.elem,index:atoms.length,bonds:[],bondOrder:[],style:{sphere:{radius,color,opacity:.42}}});
        include({...pos,elem:a.elem},.84);
      }
      if(atoms.length)result.models.push(atoms);
    }
    return result;
  }
  function draw(viewer,geometry){
    for(const atoms of geometry.models)viewer.addModel().addAtoms(atoms);
    for(const {parts,markers} of geometry.tubes){
      for(const part of parts)viewer.addCustom({...part,clickable:false});
      for(const marker of markers)viewer.addSphere(marker);
    }
    if(geometry.surface)surfaces.draw(viewer,geometry.surface);
    // Batch by material. A single shape per arrow/line overloads WebGL on
    // long trajectories. Keep meshes below 16-bit index limits per batch.
    for(const {color,output} of geometry.lines){
      for(let offset=0;offset<output.length;offset+=256){
        const shape=viewer.addShape({wireframe:true,linewidth:2,color});
        for(const edge of output.slice(offset,offset+256))shape.addLine(edge);
        shape.finalize();
      }
    }
    if(geometry.arrows){
      const {color,output}=geometry.arrows;
      for(let offset=0;offset<output.length;offset+=256){
        const shape=viewer.addShape({color});
        for(const arrow of output.slice(offset,offset+256))shape.addArrow({...arrow,color});
        shape.finalize();
      }
    }
  }
  const api={build,apply,prepare,draw,colors,arrows,freeze};
  if(node)module.exports=api;else root.StructureFieldRender=api;
})(typeof window!=='undefined'?window:globalThis);
