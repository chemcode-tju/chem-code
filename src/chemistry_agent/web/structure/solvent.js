/* Neutral water is a display layer. Classify in the physical source frame,
 * then sample the oxygen cloud at the positions actually shown on screen. */
(function(root) {
  'use strict';
  const spatial=typeof module!=='undefined'&&module.exports?require('./spatial.js'):root.StructureSpatial;
  const lattice=typeof module!=='undefined'&&module.exports?require('./repeat.js'):root.StructureRepeat;
  const {hydrogen,sharingGap,defaultCutoff}=typeof module!=='undefined'&&module.exports?
    require('./water-ions.js'):root.StructureWaterIons;
  const defaults=Object.freeze({mode:'atoms',color:'#51b6d9',opacity:.27,sigma:1.65});

  // A PDB water can be represented by just its oxygen. Never treat a lone
  // oxygen in an unlabelled trajectory as solvent. A residue key includes
  // the segment and handles repeated residue numbers in big MD systems.
  function residues(atoms){
    const groups=new Map();
    for(let i=0;i<atoms.length;i++){
      const atom=atoms[i];
      if(atom.kind!=='water'||atom.virtual)continue;
      const key=atom.residueKey??i;
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(i);
    }
    const result=[];
    for(const indices of groups.values()){
      const oxygen=indices.find(i=>atoms[i].elem==='O');
      if(oxygen===undefined)continue;
      const hs=indices.filter(i=>hydrogen(atoms[i].elem));
      if(indices.length===hs.length+1&&(hs.length===2||!hs.length))result.push([oxygen,...hs]);
    }
    return result;
  }

  // Same nearest-oxygen and sharing tests as the water ion inspector. For a
  // plain water layer only two closest *distinct* oxygens are needed per H.
  function groups(frame,ions=null){
    const {atoms}=frame;
    if(frame.protein||atoms.some(a=>a.kind==='water'))return residues(atoms);
    const result=[];
    if(ions?.cutoff===defaultCutoff){
      for(const {index,hydrogens} of ions.sites.values())
        if(hydrogens.length===2&&!ions.ambiguous.has(index))result.push([index,...hydrogens]);
      return result;
    }
    const periodic=frame.pbc??(frame.cell?[true,true,true]:[false,false,false]);
    const grid=spatial.grid(frame,defaultCutoff+sharingGap,a=>a.elem==='O'&&!a.virtual,periodic);
    const count=new Uint8Array(atoms.length),first=new Int32Array(atoms.length),second=new Int32Array(atoms.length);
    let owner,best,next;
    function visit(j,d2){
      if(d2<best){
        if(j!==owner)next=best;
        best=d2;owner=j;
      }else if(j!==owner&&d2<next)next=d2;
    }
    for(let h=0;h<atoms.length;h++){
      if(!hydrogen(atoms[h].elem)||atoms[h].virtual)continue;
      owner=-1;best=next=Infinity;
      grid.visit(h,visit);
      if(owner<0||best>defaultCutoff**2||best<.2**2)continue;
      const reach=Math.sqrt(best)+sharingGap+1e-9;
      if(next<=reach*reach){
        grid.visit(h,(j,d2)=>{if(d2<=reach*reach)count[j]=3;});
      }else if(count[owner]<3){
        if(count[owner]===0)first[owner]=h;
        else if(count[owner]===1)second[owner]=h;
        count[owner]++;
      }
    }
    for(let i=0;i<count.length;i++)if(count[i]===2&&!ions?.marks.has(i))
      result.push([i,first[i],second[i]]);
    return result;
  }

  // An integral number of samples per lattice period lets translated cells
  // share exactly the same density samples, including the overlapping tails.
  function axisGrid(low,high,spacing,sigma,length=0,count=1){
    const period=count===1?0:Math.max(Math.round(length/spacing),Math.ceil(length/(1.1*sigma)));
    const step=period?length/period:spacing;
    const origin=(Math.floor((low-3*sigma)/step)-1)*step;
    const source=Math.ceil((high+3*sigma-origin)/step)+2;
    // In a finite sum of m translated arrays of length source, samples
    // [source-period, m*period) are periodic. Keep at least one complete
    // interior period plus one neighbour on either side for the surface net.
    const copies=period?Math.min(count,Math.ceil((source+2)/period)):1;
    const size=source+(copies-1)*period,extra=count-copies;
    return {origin,step,size,copies,period,extra,extension:extra*length,
      start:copies===1?0:Math.max(1,source-period+1)};
  }

  // The padded source occupies the low end of each axis. Walk backwards so
  // added contributions can never be read as another source contribution.
  function tileDensity(values,axes){
    let stride=1;
    for(const {size,copies,period} of axes){
      if(copies>1){
        const shift=period*stride;
        for(let i=values.length-1-shift*(copies-1);i>=0;i--){
          const v=values[i];
          if(v)for(let j=1;j<copies;j++)values[i+j*shift]+=v;
        }
      }
      stride*=size;
    }
  }

  // Keep sampling bounded even for a very long unwrapped trajectory. Anchor
  // samples to the world grid so that moving extremal atoms do not make the
  // entire surface swim. Each oxygen contributes a separable Gaussian.
  function density(points,sigma,atomCount,images){
    const low=[Infinity,Infinity,Infinity],high=[-Infinity,-Infinity,-Infinity];
    for(let i=0;i<points.length;i+=3)for(let k=0;k<3;k++){
      const value=points[i+k];
      if(value<low[k])low[k]=value;
      if(value>high[k])high[k]=value;
    }
    // Add the translated oxygen kernels before contouring. Only the outside
    // of the finite display gets padding. A vacuum gap still has zero density.
    // For skewed cells, deposit directly at the actual image translations
    // on a Cartesian grid. This preserves Euclidean distances and normals.
    // Require at least three samples per period at the coarsest resolution.
    const aligned=images&&images.basis.every((v,i)=>v===0||(i%4===0&&v>=3.3*sigma));
    const {min,max}=lattice.bounds({min:low,max:high},aligned?null:images);
    const span=min.map((v,k)=>max[k]-v+6*sigma);
    // Two samples per standard deviation are sufficient for large layers
    // with smooth interpolated normals. Give smaller clusters extra detail.
    const step=.43+.11*Math.min(1,atomCount/9000);
    let spacing=Math.max(.54,step*sigma,...span.map(v=>v/480));
    let axes,size,length;
    for(;;){
      if(!Number.isFinite(spacing)||spacing>1.1*sigma)return null;
      axes=min.map((v,k)=>axisGrid(v,max[k],spacing,sigma,
        aligned?images.basis[4*k]:0,aligned?images.counts[k]:1));
      size=axes.map(a=>a.size);
      length=size[0]*size[1]*size[2];
      if(length<=850000)break;
      if(spacing>=1.1*sigma)return null;
      spacing=Math.min(1.1*sigma,spacing*Math.cbrt(length/850000)*1.015);
    }
    const values=new Float32Array(length);
    const origin=axes.map(a=>a.origin),stepSize=axes.map(a=>a.step);
    const radius=stepSize.map(h=>3*sigma/h),falloff=stepSize.map(h=>-.5*(h/sigma)**2);
    const weights=size.map(n=>new Float32Array(n)),start=[0,0,0],end=[0,0,0];
    const [wx,wy,wz]=weights,[nx,ny]=size;
    const deposits=aligned?1:images?.total??1;
    for(let image=0;image<deposits;image++){
      const shift=image?lattice.offset(images,image):[0,0,0];
      for(let p=0;p<points.length;p+=3){
        for(let k=0;k<3;k++){
          const offset=(points[p+k]+shift[k]-origin[k])/stepSize[k];
          start[k]=Math.ceil(offset-radius[k]);end[k]=Math.floor(offset+radius[k]);
          for(let i=start[k];i<=end[k];i++)weights[k][i]=Math.exp(falloff[k]*(i-offset)**2);
        }
        for(let z=start[2];z<=end[2];z++)for(let y=start[1];y<=end[1];y++){
          const yz=wy[y]*wz[z],row=nx*(y+ny*z);
          for(let x=start[0];x<=end[0];x++)values[row+x]+=wx[x]*yz;
        }
      }
    }
    if(aligned)tileDensity(values,axes);
    // A visual contour, not a quantitative fluid boundary. The cap also
    // keeps isolated water molecules visible in sparse environments.
    const level=Math.min(.60,.42*.0334*(Math.sqrt(2*Math.PI)*sigma)**3);
    return {origin,size,stepSize,axes,values,level};
  }

  // A surface net shares one smooth vertex per crossed voxel. Only record
  // sign-changing edges when constructing the 256 small case tables.
  const crossings=Array.from({length:256},(_,mask)=>{
    const edges=[];
    for(let i=0;i<8;i++)for(let bit=1;bit<=4;bit*=2)
      if(!(i&bit)&&((mask>>i)^(mask>>(i|bit)))&1)edges.push(i,i|bit);
    return edges;
  });

  // GLShape uses 16-bit indices even on some WebGL2 hosts.
  function split(vertexArr,normalArr,faceArr,shift=null){
    if(!shift&&vertexArr.length<=60000)return [{vertexArr,normalArr,faceArr}];
    const parts=[];
    const [dx,dy,dz]=shift??[0,0,0];
    let indices,part;
    for(let i=0;i<faceArr.length;i+=3){
      if(!part||part.vertexArr.length>59997){
        indices=new Map();part={vertexArr:[],normalArr:[],faceArr:[]};parts.push(part);
      }
      for(let k=i;k<i+3;k++){
        const id=faceArr[k];
        if(!indices.has(id)){
          indices.set(id,part.vertexArr.length);
          const v=vertexArr[id];
          part.vertexArr.push(dx||dy||dz?{x:v.x+dx,y:v.y+dy,z:v.z+dz}:v);
          part.normalArr.push(normalArr[id]);
        }
        part.faceArr.push(indices.get(id));
      }
    }
    return parts;
  }

  // Assign each quad by its leading grid edge. Both adjacent patches use
  // the exact same boundary vertices and normals. Only the middle patch is
  // instanced, and the far cap is translated to the end of the display.
  function patchBands({size,extra,start,period},k){
    const band=new Uint8Array(size);
    if(extra){
      band.fill(3**k,start);
      if(start)band.fill(2*3**k,start+period);
    }
    return band;
  }
  function contour({origin,size,stepSize,axes,values,level}){
    const [nx,ny,nz]=size,plane=nx*ny,stride=[1,nx,plane];
    const [hx,hy,hz]=stepSize;
    const tiled=axes.some(a=>a.extra);
    const bands=tiled?axes.map(patchBands):null;
    const offsets=[0,1,nx,nx+1,plane,plane+1,plane+nx,plane+nx+1];
    const ids=new Int32Array(values.length),samples=new Float64Array(8);
    const vertices=[],normals=[],patches=[[]];
    const min={x:Infinity,y:Infinity,z:Infinity},max={x:-Infinity,y:-Infinity,z:-Infinity};
    for(let z=0;z<nz-1;z++)for(let y=0;y<ny-1;y++)for(let x=0,i=nx*y+plane*z;x<nx-1;x++,i++){
      let mask=0;
      for(let k=0;k<8;k++){
        const value=values[i+offsets[k]]-level;
        samples[k]=value;
        if(value>=0)mask|=1<<k;
      }
      if(!mask||mask===255)continue;
      if(vertices.length>=200000)return null;
      const edges=crossings[mask];
      let px=0,py=0,pz=0;
      for(let j=0;j<edges.length;j+=2){
        const a=edges[j],b=edges[j+1],t=samples[a]/(samples[a]-samples[b]);
        px+=a&1;py+=(a>>1)&1;pz+=a>>2;
        if((a^b)===1)px+=t;
        else if((a^b)===2)py+=t;
        else pz+=t;
      }
      const unit=2/edges.length;
      px=origin[0]+hx*(x+px*unit);
      py=origin[1]+hy*(y+py*unit);
      pz=origin[2]+hz*(z+pz*unit);
      min.x=Math.min(min.x,px);min.y=Math.min(min.y,py);min.z=Math.min(min.z,pz);
      max.x=Math.max(max.x,px);max.y=Math.max(max.y,py);max.z=Math.max(max.z,pz);
      const id=ids[i]=vertices.length;
      vertices.push({x:px,y:py,z:pz});
      const s=samples;
      const gx=(s[0]+s[2]+s[4]+s[6]-s[1]-s[3]-s[5]-s[7])/hx;
      const gy=(s[0]+s[1]+s[4]+s[5]-s[2]-s[3]-s[6]-s[7])/hy;
      const gz=(s[0]+s[1]+s[2]+s[3]-s[4]-s[5]-s[6]-s[7])/hz;
      const norm=Math.hypot(gx,gy,gz)||1;
      normals.push({x:gx/norm,y:gy/norm,z:gz/norm});
      const patch=tiled?bands[0][x]+bands[1][y]+bands[2][z]:0;
      const faces=patches[patch]??=[];
      // The other three vertices around each leading edge have already
      // been visited. The empty padding guarantees closed outer faces.
      for(let k=0;k<3;k++)if((mask^(mask>>(1<<k)))&1){
        const u=stride[(k+1)%3],v=stride[(k+2)%3];
        const b=ids[i-u],c=ids[i-u-v],d=ids[i-v];
        if(mask&1)faces.push(id,b,c,id,c,d);
        else faces.push(id,d,c,id,c,b);
      }
    }
    const parts=[];
    let triangles=0;
    for(const [key,faces] of patches.entries()){
      if(!faces?.length)continue;
      const band=axes.map((_,k)=>Math.floor(key/3**k)%3);
      const shift=tiled?axes.map((a,k)=>band[k]===2?a.extension:0):null;
      const copies=axes.map((a,k)=>band[k]===1?a.extra+1:1);
      for(const part of split(vertices,normals,faces,shift))parts.push({...part,copies});
      triangles+=faces.length/3;
    }
    max.x+=axes[0].extension;max.y+=axes[1].extension;max.z+=axes[2].extension;
    return triangles?{parts,triangles,spacing:Math.max(...stepSize),min,max}:null;
  }

  // Keep just one mesh, shared by panes, snapshots and material-only changes.
  // The displayed basis can change between NPT frames even with fixed oxygens.
  let previous;
  function resample(layer,sigma,atomCount,images){
    if(!layer?.points)return layer;
    const {points,count}=layer;
    const latticeKey=images?images.counts.join(',')+':'+images.basis.join(','):'';
    if(previous?.sigma===sigma&&previous.atomCount===atomCount&&previous.latticeKey===latticeKey&&
       previous.layer.points.length===points.length&&points.every((n,i)=>n===previous.layer.points[i]))
      return previous.layer;
    const grid=density(points,sigma,atomCount,images);
    const mesh=grid&&contour(grid);
    const result={points,count,mesh,fallback:!mesh};
    previous={sigma,atomCount,latticeKey,layer:result};
    return result;
  }
  function prepare(frame,rules,options,images=lattice.plan(frame,options.repeat)){
    const {solvent,waterGroups,local,protein}=options;
    if(!waterGroups)return null;
    const shown=[];
    for(const group of waterGroups){
      const i=group[0],atom=frame.atoms[i];
      if(!rules[i].visible)continue;
      if(frame.protein&&(local?!local.members.has(i):
        protein?.chain!=null&&(atom.segment??atom.chain)!==protein.chain))continue;
      shown.push(group);
    }
    let layer={count:shown.length,mesh:null};
    if(shown.length&&solvent.mode==='gel'){
      const points=new Float64Array(shown.length*3);
      for(let i=0;i<shown.length;i++){
        const atom=frame.atoms[shown[i][0]];
        points[3*i]=atom.x;points[3*i+1]=atom.y;points[3*i+2]=atom.z;
      }
      layer=resample({points,count:shown.length},solvent.sigma,frame.atoms.length,images);
      // Do not silently drop the atoms if the requested extent is too large.
      if(layer.fallback)return layer;
    }
    for(const group of waterGroups)for(const i of group)rules[i].visible=false;
    return layer;
  }

  function draw(viewer,layer,style){
    if(!layer?.mesh)return [];
    return layer.mesh.parts.map(({copies,...part})=>{
      const shape=viewer.addCustom({...part,color:style.color,opacity:style.opacity,clickable:false});
      shape.geo.lensFinish=5;
      shape.geo.lensCopies=copies;
      return shape;
    });
  }
  const api={defaults,groups,prepare,resample,draw,clear(){previous=null;}};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.StructureSolvent=api;
})(typeof window!=='undefined'?window:globalThis);
