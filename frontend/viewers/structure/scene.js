/* Shared scene settings for interactive preview, stills and animation. */
(function(root) {
  'use strict';
  const waterLayer=typeof module!=='undefined'&&module.exports?require('./solvent.js'):root.StructureSolvent;
  const cellDefaults=Object.freeze({color:'auto',width:0,dashed:false});
  // Camera-space key direction, fill, diffuse, specular, exponent and optional SSAO.
  function profile(direction, fill, diffuse, specular, exponent, occlusion=0, finish=0) {
    return Object.freeze({direction:Object.freeze(direction),
      material:Object.freeze([fill,diffuse,specular,exponent]),occlusion,finish});
  }
  const lights=Object.freeze({
    studio:profile([-.45,.65,1], .34,.62,.04,10),
    matte: profile([-.2,.45,1], .66,.34,0,1),
    // Finish numbers match the camera-space material branches in materials.glsl.
    porcelain:profile([-.56,.82,1], .46,.52,.24,82,0,1),
    alloy:profile([-.65,.75,1], .42,.52,.19,30,0,2),
    rim:profile([-.85,.55,.83], .31,.67,.31,30,0,3),
    ink:profile([-.49,.75,1], .62,.38,.16,26,0,4),
    gloss: profile([.55,.8,1], .23,.74,.62,55),
    side:  profile([-1,.35,.28], .19,.81,.10,18),
    depth: profile([-.35,.55,1], .51,.48,.08,16,.7)
  });
  function cloneDisplay(display) {
    const copy=new StructureSelection.DisplayState();
    copy.hiddenElements=new Set(display?.hiddenElements);
    copy.overrides=new Map([...(display?.overrides||[])].map(([index,rule])=>[index,{...rule}]));
    return copy;
  }
  function lightingFor(name) {
    return Object.hasOwn(lights,name)?lights[name]:lights.studio;
  }
  function settings(frame,options) {
    const lighting=lightingFor(options.light);
    const repeat=options.repeat&&!Object.isFrozen(options.repeat)?Object.freeze([...options.repeat]):options.repeat;
    const cellStyle=Object.freeze({...cellDefaults,...options.cellStyle});
    const solvent=Object.freeze({...waterLayer.defaults,...options.solvent});
    return Object.freeze({...options,repeat,cellStyle,solvent,sourceFrame:frame,display:cloneDisplay(options.display),
      drift:options.drift?Object.freeze({...options.drift,indices:[...options.drift.indices]}):null,lighting});
  }
  function transform(frame,settings) {
    if(settings.drift) {
      const {referenceFrame,indices}=settings.drift;
      const current=StructureSelection.remap(referenceFrame,frame,indices);
      frame=StructureGeometry.removeDrift(frame,referenceFrame,current,indices);
    }
    if(settings.whole&&frame.protein?.md&&frame.cell&&frame.pbc?.some(Boolean))return StructureContext.whole(frame);
    return settings.wrap?StructureGeometry.wrap(frame):frame;
  }
  function build(frame,settings) {
    const display=cloneDisplay(settings.display);
    if(settings.sourceFrame!==frame)display.transition(settings.sourceFrame,frame);
    let ions=null;
    if(settings.water && !frame.protein){
      const {cutoff,scope}=settings.water;
      const mapped=scope?StructureSelection.remap(scope.frame,frame,scope.indices):null;
      // Account for all oxygens before applying an optional reporting mask.
      ions=StructureWaterIons.analyze(frame,{cutoff,scope:mapped&&new Set(mapped)});
    }
    // Keep native residue visibility for protein atom/hidden modes so that
    // the separate hydration-shell toggle in a local neighborhood still works.
    const layer=settings.solvent?.mode;
    const waterGroups=layer==='gel'||(layer==='hidden'&&!frame.protein)?waterLayer.groups(frame,ions):null;
    const coordination=settings.coordination?StructureSpatial.coordination(frame,settings.coordination):null;
    let shown=transform(frame,settings),local=null;
    if(settings.neighborhood){
      // The seed indices refer to the original frame. Re-evaluate contacts
      // in displayed coordinates without changing the selection or source.
      local=StructureContext.environment(shown,settings.neighborhood);
      if(local)shown=StructureContext.localFrame(shown,local);
    }
    if(settings.lab?.trail?.focus&&!local&&!settings.drift){
      // The path renderer reports a missing ID without blocking frame display.
      try{shown=StructurePaths.neighborhood(frame,shown,settings.lab.trail,settings.lab.index);}
      catch{/* The shared identity check in build() reports the error. */}
    }
    const wrapped=!!settings.wrap&&!settings.whole&&!local&&!shown.pathNeighborhood;
    const labData=settings.lab?StructureFieldRender.build(frame,shown,{...settings.lab,wrapped}):null;
    return Object.freeze({frame:shown,options:Object.freeze({...settings,display,ions,waterGroups,local,cn:coordination,labData})});
  }
  const api={settings,build,transform,lights,lightingFor,cellDefaults};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.StructureScene=api;
})(typeof window!=='undefined'?window:globalThis);
