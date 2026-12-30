/* Shrake–Rupley solvent-accessible area, in Å². A probe center moves
 * on R = R_vdw + probe. Styling, selection highlights and camera transforms
 * never change a radius. The triangulation is not the area estimator. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const fields=node?require('./fields.js'):root.StructureFields;
  const metrics=node?require('./metrics.js'):root.StructureMetrics;
  const spatial=node?require('./spatial.js'):root.StructureSpatial;
  // S. Alvarez, Dalton Trans. 42 (2013) 8617, doi:10.1039/C3DT50599E.
  // Å, as tabulated in ase.data.vdw_alvarez. D and T use hydrogen.
  const radii=Object.freeze({
    H:1.2,D:1.2,T:1.2,He:1.43,Li:2.12,Be:1.98,B:1.91,C:1.77,N:1.66,O:1.5,F:1.46,Ne:1.58,
    Na:2.5,Mg:2.51,Al:2.25,Si:2.19,P:1.9,S:1.89,Cl:1.82,Ar:1.83,K:2.73,Ca:2.62,Sc:2.58,Ti:2.46,
    V:2.42,Cr:2.45,Mn:2.45,Fe:2.44,Co:2.4,Ni:2.4,Cu:2.38,Zn:2.39,Ga:2.32,Ge:2.29,As:1.88,Se:1.82,
    Br:1.86,Kr:2.25,Rb:3.21,Sr:2.84,Y:2.75,Zr:2.52,Nb:2.56,Mo:2.45,Tc:2.44,Ru:2.46,Rh:2.44,
    Pd:2.15,Ag:2.53,Cd:2.49,In:2.43,Sn:2.42,Sb:2.47,Te:1.99,I:2.04,Xe:2.06,Cs:3.48,Ba:3.03,
    La:2.98,Ce:2.88,Pr:2.92,Nd:2.95,Sm:2.9,Eu:2.87,Gd:2.83,Tb:2.79,Dy:2.87,Ho:2.81,Er:2.83,
    Tm:2.79,Yb:2.8,Lu:2.74,Hf:2.63,Ta:2.53,W:2.57,Re:2.49,Os:2.48,Ir:2.41,Pt:2.29,Au:2.32,
    Hg:2.45,Tl:2.47,Pb:2.6,Bi:2.54,Ac:2.8,Th:2.93,Pa:2.88,U:2.71,Np:2.82,Pu:2.81,Am:2.83,
    Cm:3.05,Bk:3.4,Cf:3.05,Es:2.7
  });
  const directions=new Map();
  function sphere(count){
    if(directions.has(count))return directions.get(count);
    const points=new Float64Array(3*count),angle=Math.PI*(3-Math.sqrt(5));
    for(let i=0;i<count;i++){
      const z=1-(2*i+1)/count,r=Math.sqrt(1-z*z);
      points[3*i]=r*Math.cos(angle*i);points[3*i+1]=r*Math.sin(angle*i);points[3*i+2]=z;
    }
    if(directions.size>=6)directions.delete(directions.keys().next().value);
    directions.set(count,points);return points;
  }

  function targets(frame,spec={},selected=[]){
    const {scope='all',element}=spec;
    const ids=metrics.scope(frame,scope,selected).filter(i=>{
      const atom=frame.atoms[i];
      return atom&&(!element||element==='*'||atom.elem===element)&&(!spec.excludeWater||atom.kind!=='water');
    });
    if(!ids.length)throw Error('没有可用于表面分析的原子');
    return ids;
  }
  function parameters(frame,spec={}){
    const {probe=1.4,points=960,periodic=fields.periodic(frame),environment='isolated'}=spec;
    if(!Number.isFinite(probe)||probe<0||probe>10)throw Error('探针半径应在 0–10 Å 之间');
    if(!Number.isSafeInteger(points)||points<32||points>16384)throw Error('每个原子的采样点数应在 32–16384 之间');
    if(!['isolated','context'].includes(environment))throw Error('表面遮挡设置无效');
    if(periodic&&(!frame.cell||!frame.pbc?.some(Boolean)))throw Error('缺少周期晶胞');
    const {side='all',axis=2}=spec;
    if(!['all','top','bottom'].includes(side)||![0,1,2].includes(axis))throw Error('表面方向无效');
    return {probe,points,periodic,environment,side,axis};
  }
  // The same grid also supplies image blockers for the contour. Keep
  // temporary neighbor lists local to one atom, even for condensed phases.
  function system(frame,indices,options){
    const {probe,periodic,environment}=options;
    const target=new Uint8Array(frame.atoms.length),radius=new Float64Array(target.length);
    for(const i of indices)target[i]=1;
    let largest=0;
    for(let i=0;i<radius.length;i++){
      const a=frame.atoms[i];
      if(a.virtual||(!target[i]&&environment==='isolated'))continue;
      if(!Number.isFinite(a.x+a.y+a.z))throw Error('没有可用的原子坐标');
      if(!Object.hasOwn(radii,a.elem))throw Error('缺少范德华半径'+' · '+String(a.elem).slice(0,32));
      radius[i]=radii[a.elem]+probe;largest=Math.max(largest,radius[i]);
    }
    const grid=spatial.grid(frame,2*largest,(_,i)=>radius[i]>0,periodic?frame.pbc:[]);
    return {target,radius,grid};
  }
  function countFree(samples,caps){
    // A neighbor excludes a spherical cap. Test large caps first and try
    // the previous blocker first for each new point.
    if(!caps.length)return samples.length/3;
    caps.sort((a,b)=>a.angle-b.angle);
    let last=caps[0],free=0;
    outer:for(let p=0;p<samples.length;p+=3){
      const x=samples[p],y=samples[p+1],z=samples[p+2];
      if(x*last.x+y*last.y+z*last.z>last.limit)continue;
      for(let k=0;k<caps.length;k++){
        const c=caps[k];
        if(x*c.x+y*c.y+z*c.z>c.limit){last=c;continue outer;}
      }
      free++;
    }
    return free;
  }
  function analyze(frame,spec={},selected=[]){
    const options=parameters(frame,spec),indices=targets(frame,spec,selected);
    const {points,side,periodic,axis}=options,samples=sphere(points);
    // Split probe centers, not the blocking group. A monolayer can have
    // both an upper and a lower surface on the very same atoms.
    const plane=side==='all'?null:spatial.slabProjection(periodic?frame:{...frame,pbc:[]},indices,axis);
    const sign=side==='bottom'?-1:1;
    const {target,radius,grid}=system(frame,indices,options);
    const areas=new Float64Array(radius.length),free=new Uint16Array(radius.length);
    let total=0,exposed=0;
    for(const i of indices){
      const r=radius[i],caps=[];
      if(plane){
        const height=sign*plane.offsets[i];
        if(height<=-r)continue;
        if(height<r){
          const [x,y,z]=plane.normal.map(v=>-sign*v);
          caps.push({x,y,z,limit:height/r,angle:height/r});
        }
      }
      let buried=false;
      grid.visit(i,(j,d2,x,y,z)=>{
        const other=radius[j];
        if(buried||d2>=(r+other)**2)return;
        // A coincident equal sphere belongs to the lowest index once.
        // A coincident context atom occludes its target completely.
        if(d2<1e-20){
          buried=other>r||other===r&&(!target[j]||j<i);return;
        }
        if(d2<=(r-other)**2){buried=other>r;return;}
        const limit=(d2+r*r-other*other)/(2*r);
        caps.push({x,y,z,limit,angle:limit/Math.sqrt(d2)});
      });
      if(buried)continue;
      const n=countFree(samples,caps);
      if(!n)continue;
      free[i]=n;areas[i]=4*Math.PI*r*r*(n/points);total+=areas[i];exposed++;
    }
    return {...options,indices,areas,free,exposed,total,plane,unit:'Å²',radii:'Alvarez 2013'};
  }
  function row(frame,result,i){
    const atom=frame.atoms[i];
    return {atom:i+1,element:atom.elem,vdw:radii[atom.elem],area:result.areas[i],fraction:result.free[i]/result.points};
  }
  function csv(frame,result,index){
    const lines=['frame,atom,element,vdw_A,probe_A,samples,accessible_fraction,sasa_A2,environment,pbc,side,axis'];
    for(const i of result.indices){
      const {atom,element,vdw,area,fraction}=row(frame,result,i);
      lines.push([index+1,atom,element,vdw,result.probe,result.points,fraction,area,result.environment,result.periodic,result.side,result.axis].join(','));
    }
    return lines.join('\n')+'\n';
  }
  const api={radii,analyze,targets,parameters,system,csv,row};
  if(node)module.exports=api;else root.StructureSASA=api;
})(typeof window!=='undefined'?window:globalThis);
