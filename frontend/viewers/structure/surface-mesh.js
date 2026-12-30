/* Bounded, tiled implicit union of probe-inflated spheres. Build only
 * near exposed atoms: neither vacuum nor unwrapped coordinates dictate
 * memory usage. Each periodic image blocks, but never adds a second copy
 * of a primary atom to the visible surface. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const sasa=node?require('./sasa.js'):root.StructureSASA;
  const iso=node?require('./isosurface.js'):root.StructureIsoSurface;
  const metrics=node?require('./metrics.js'):root.StructureMetrics;
  const geometry=node?require('./geometry.js'):root.StructureGeometry;
  const cells=24;
  function primary(x,y,z,r,i,result){
    if(!result.plane)return {x,y,z,r};
    const sign=result.side==='top'?1:-1;
    const normal=result.plane.normal.map(n=>n*sign);
    return {x,y,z,r,normal,height:sign*result.plane.offsets[i]};
  }
  // In a wrapped view a full slab must reach every cell edge. Include
  // intersecting translated patches and trim them at the true cell faces,
  // also in a sheared / partially periodic lattice.
  function continuousAxes(frame,result,basis){
    // Do not fold a free face through a vacuum gap. A slab with z=1.4 Å
    // and a 3.78 Å exclusion radius has its lower surface below z=0,
    // not at the far end of a 50 Å simulation cell.
    return frame.pbc.map((on,k)=>{
      if(!on)return false;
      const v=basis.reciprocal[k],scale=Math.hypot(...v),intervals=[];
      for(const i of result.indices){
        const {x,y,z,elem}=frame.atoms[i],r=scale*(sasa.radii[elem]+result.probe);
        const f=x*v[0]+y*v[1]+z*v[2];
        if(2*r>=1)return true;
        intervals.push([f-r,f+r]);
        if(f-r<0)intervals.push([1+f-r,1+f+r]);
        if(f+r>1)intervals.push([f-r-1,f+r-1]);
      }
      intervals.sort((a,b)=>a[0]-b[0]);
      let end=0;
      for(const [a,b] of intervals){
        if(a>end+1e-9)return false;
        end=Math.max(end,b);
        if(end>=1-1e-9)return true;
      }
      return false;
    });
  }
  function cellSpheres(frame,result){
    const {cell,pbc}=frame,basis=geometry.basis(cell,pbc);
    const target=new Set(result.indices),visible=[],blockers=[];
    const cut=continuousAxes(frame,result,basis);
    if(!cut.some(Boolean))return spheres(frame,result);
    const clip=basis.reciprocal.map((v,i)=>cut[i]?v:null).filter(Boolean);
    let margin=0;
    for(const i of result.indices)margin=Math.max(margin,sasa.radii[frame.atoms[i].elem]+result.probe);
    for(let i=0;i<frame.atoms.length;i++){
      const atom=frame.atoms[i];
      if(atom.virtual||!target.has(i)&&result.environment==='isolated')continue;
      const r=sasa.radii[atom.elem]+result.probe;
      const bounds=basis.fractional([atom.x,atom.y,atom.z]).map((f,k)=>{
        const reach=(r+(cut[k]?0:margin))*Math.hypot(...basis.reciprocal[k]);
        return pbc[k]?[Math.ceil(-reach-f),Math.floor(1+reach-f)]:[0,0];
      });
      const [[a,b],[c,d],[e,f]]=bounds;
      for(let u=a;u<=b;u++)for(let v=c;v<=d;v++)for(let w=e;w<=f;w++){
        const delta=basis.cartesian([u,v,w]);
        const x=atom.x+delta[0],y=atom.y+delta[1],z=atom.z+delta[2];
        if(result.free[i]&&(cut[0]||!u)&&(cut[1]||!v)&&(cut[2]||!w))visible.push(primary(x,y,z,r,i,result));
        else blockers.push({x,y,z,r});
      }
    }
    return [{visible,blockers,clip}];
  }
  function spheres(frame,result,source=frame){
    // If the user disables PBC but wraps the view, the original neighbors
    // still occlude each probe. Translate their patches with the atom.
    // Different translations must not occlude each other a second time.
    const {target,radius,grid}=sasa.system(source,result.indices,result);
    const groups=new Map();
    function group(i){
      if(frame===source)return 0;
      const atom=frame.atoms[i],a=source.atoms[i];
      return [atom.x-a.x,atom.y-a.y,atom.z-a.z].map(d=>Math.round(d*1e6)).join('/');
    }
    for(const i of result.indices){
      if(!result.free[i])continue;
      const shift=group(i);
      if(!groups.has(shift))groups.set(shift,{visible:[],blockers:new Map()});
      const {visible,blockers}=groups.get(shift);
      const {x,y,z}=frame.atoms[i],r=radius[i];
      visible.push(primary(x,y,z,r,i,result));
      grid.visit(i,(j,d2,dx,dy,dz)=>{
        if(d2>=(r+radius[j])**2)return;
        const cx=x+dx,cy=y+dy,cz=z+dz,a=frame.atoms[j];
        // Primary targets are part of the union. Buried, unsampled
        // neighbors must still occlude small holes between visible atoms.
        if(target[j]&&group(j)===shift&&Math.abs(a.x-cx)+Math.abs(a.y-cy)+Math.abs(a.z-cz)<1e-7&&
           (result.free[j]||d2<1e-20&&radius[j]===r))return;
        const key=j+'/'+Math.round(cx*1e6)+'/'+Math.round(cy*1e6)+'/'+Math.round(cz*1e6);
        if(!blockers.has(key))blockers.set(key,{x:cx,y:cy,z:cz,r:radius[j]});
      });
    }
    return Array.from(groups.values());
  }
  // Pad each sphere by one cube diagonal, so signed powers are defined
  // on both ends of every edge that can intersect the surface.
  function tileList({visible,blockers},h){
    const tiles=new Map(),length=h*cells;
    function add(s,primary){
      const r=s.r+1.75*h;
      for(let a=Math.floor((s.x-r)/length);a<=Math.floor((s.x+r)/length);a++)
        for(let b=Math.floor((s.y-r)/length);b<=Math.floor((s.y+r)/length);b++)
          for(let c=Math.floor((s.z-r)/length);c<=Math.floor((s.z+r)/length);c++){
            const key=a+','+b+','+c;
            if(!tiles.has(key)){
              if(!primary)continue;
              tiles.set(key,{origin:[a*length,b*length,c*length],inside:[],outside:[]});
            }
            const tile=tiles.get(key);
            (primary?tile.inside:tile.outside).push(s);
          }
    }
    for(const s of visible)add(s,true);
    for(const s of blockers.values())add(s,false);
    return tiles;
  }
  function extent(s,origin,h){
    const r=s.r+1.75*h;
    return [s.x,s.y,s.z].map((c,k)=>[Math.max(0,Math.ceil((c-r-origin[k])/h)),
      Math.min(cells,Math.floor((c+r-origin[k])/h))]);
  }
  function tileMesh({origin,inside,outside},h,limit,boundaries){
    const lo=[cells,cells,cells],hi=[0,0,0];
    for(const s of inside)extent(s,origin,h).forEach(([a,b],k)=>{
      lo[k]=Math.min(lo[k],a);hi[k]=Math.max(hi[k],b);
    });
    const size=hi.map((b,i)=>b-lo[i]+1),[nx,ny,nz]=size;
    if(Math.min(...size)<2)return {parts:[],triangles:0};
    const plane=inside[0].normal?new Float32Array(nx*ny*nz):null;
    function field(list,primary){
      const values=new Float32Array(nx*ny*nz).fill(-1e6);
      for(const s of list){
        const [[a,b],[c,d],[e,f]]=extent(s,origin,h);
        for(let z=Math.max(e,lo[2]);z<=Math.min(f,hi[2]);z++){
          const r2=s.r*s.r-(origin[2]+z*h-s.z)**2;
          for(let y=Math.max(c,lo[1]);y<=Math.min(d,hi[1]);y++){
            const yz=r2-(origin[1]+y*h-s.y)**2,base=nx*(y-lo[1]+ny*(z-lo[2]))-lo[0];
            for(let x=Math.max(a,lo[0]);x<=Math.min(b,hi[0]);x++){
              const v=yz-(origin[0]+x*h-s.x)**2;
              const index=base+x;
              if(v<=values[index])continue;
              values[index]=v;
              if(plane&&primary){
                const n=s.normal;
                plane[index]=-s.height-n[0]*(origin[0]+x*h-s.x)-n[1]*(origin[1]+y*h-s.y)-n[2]*(origin[2]+z*h-s.z);
              }
            }
          }
        }
      }
      return values;
    }
    const start=origin.map((x,i)=>x+h*lo[i]),values=field(inside,true);
    let clip=outside.length?field(outside,false):null;
    if(plane){
      if(!clip)clip=plane;
      else for(let i=0;i<clip.length;i++)clip[i]=Math.max(clip[i],plane[i]);
    }
    if(boundaries){
      clip??=new Float32Array(values.length).fill(-1e6);
      for(const n of boundaries){
        const spacing=1/Math.hypot(...n);
        for(let k=0;k<nz;k++)for(let j=0;j<ny;j++){
          const index=nx*(j+ny*k);
          const base=n[0]*start[0]+n[1]*(start[1]+h*j)+n[2]*(start[2]+h*k);
          for(let i=0;i<nx;i++){
            const f=base+n[0]*i*h;
            clip[index+i]=Math.max(clip[index+i],spacing*Math.max(-f,f-1));
          }
        }
      }
    }
    return iso.contour(size,start,h,values,clip,limit);
  }
  function triangulate(groups,h,limit){
    const parts=[];
    let triangles=0,points=0;
    for(const spheres of groups)for(const tile of tileList(spheres,h).values()){
      const group=tileMesh(tile,h,limit-triangles,spheres.clip);
      if(!group)return null;
      triangles+=group.triangles;
      for(const part of group.parts){
        points+=part.vertexArr.length;
        if(points>2*limit)return null;
        // A single GL draw per small tile is prohibitively expensive.
        const batch=parts[parts.length-1],offset=batch?.vertexArr.length;
        if(!batch||offset+part.vertexArr.length>30000)parts.push(part);
        else{
          batch.vertexArr.push(...part.vertexArr);batch.normalArr.push(...part.normalArr);
          for(const i of part.faceArr)batch.faceArr.push(offset+i);
        }
      }
    }
    return {parts,triangles,spacing:h};
  }
  function mesh(frame,result,wrapped=false,source=frame){
    if(!result.exposed)return {parts:[],triangles:0,spacing:0};
    const balls=wrapped&&result.periodic?cellSpheres(frame,result):spheres(frame,result,result.periodic?frame:source);
    const fine=result.points>=3000;
    const limit=fine?360000:165000;
    let h=Math.max(fine?.20:result.points>=900?.32:.48,Math.sqrt(8*result.total/limit));
    for(let k=0;k<5;k++,h*=1.32){
      const output=triangulate(balls,h,limit);
      if(output)return output;
    }
    throw Error('表面网格过大，请缩小原子范围');
  }
  // One cache entry per live recipe. Do not retain a trajectory of meshes
  // while playing, and never let display transforms affect numeric SASA.
  const recent=new WeakMap();
  function build(frame,shown,recipe,wrapped=false){
    const {source,selected,options}=recipe;
    const key=recipe.cacheKey||recipe;
    let cache=recent.get(key);
    if(cache?.frame!==frame){
      const ids=options.scope==='selected'?metrics.correspondence(source,frame,selected):[];
      cache={frame,result:sasa.analyze(frame,options,ids)};
      recent.set(key,cache);
    }
    const {result}=cache;
    if(options.shell!==false&&(!cache.mesh||cache.wrapped!==wrapped||cache.shown!==shown&&
        !shown.atoms.every((a,i)=>{
          const p=cache.shown.atoms[i];return p.x===a.x&&p.y===a.y&&p.z===a.z;
        }))){
      cache.mesh=mesh(shown,result,wrapped,frame);cache.shown=shown;cache.wrapped=wrapped;
    }
    return {result,options,mesh:options.shell===false?null:cache.mesh};
  }
  function draw(viewer,layer){
    const {options,mesh}=layer;
    if(!mesh)return;
    for(const part of mesh.parts)viewer.addCustom({...part,color:options.color??0x26afae,
      opacity:options.opacity??.42,wireframe:options.wireframe===true,clickable:false});
  }
  const api={mesh,build,draw};
  if(node)module.exports=api;else root.StructureSurfaceMesh=api;
})(typeof window!=='undefined'?window:globalThis);
