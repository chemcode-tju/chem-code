"use strict";
const latticeImages=typeof module!=='undefined'&&module.exports?require('./repeat'):StructureRepeat;
const solventLayer=typeof module!=='undefined'&&module.exports?require('./solvent'):StructureSolvent;
const viewQuaternions = {
  xy:[0,0,0,1], bottom:[0,1,0,0],
  xz:[-Math.SQRT1_2,0,0,Math.SQRT1_2], back:[0,Math.SQRT1_2,Math.SQRT1_2,0],
  yz:[-0.5,0.5,0.5,0.5], right:[-0.5,-0.5,-0.5,0.5],
  perspective:[-Math.SQRT1_2,0,0,Math.SQRT1_2],
};
const axisViews={KeyX:["right","yz"],KeyY:["back","xz"],KeyZ:["xy","bottom"]};
function axisShortcut(event) {
  // Option can produce a different character on macOS; code identifies the key.
  if(event.defaultPrevented||event.isComposing||event.repeat||event.metaKey||event.ctrlKey||event.shiftKey)return;
  if(event.target?.isContentEditable||event.target?.closest?.("input,textarea,select,dialog,[role=textbox],[role=listbox]"))return;
  return axisViews[event.code]?.[event.altKey?1:0];
}
function projectToView([a,b,c], [x,y,z,w]) {
  // Match the renderer's model matrix (3Dmol Vector3.applyQuaternion uses its inverse).
  return [(1-2*(y*y+z*z))*a + 2*(x*y-z*w)*b + 2*(x*z+y*w)*c,
    2*(x*y+z*w)*a + (1-2*(x*x+z*z))*b + 2*(y*z-x*w)*c,
    2*(x*z-y*w)*a + 2*(y*z+x*w)*b + (1-2*(x*x+y*y))*c];
}
function labelScreenScale(diameter, fontSize, textWidth) {
  // No minimum: distant tiny atoms must not be buried under oversized IDs.
  if(!Number.isFinite(diameter)||diameter<=0)return 0;
  return Math.min(1,0.85*diameter/Math.max(fontSize,textWidth));
}
function cameraView(viewer) {
  const view=viewer.getView(), offset=viewer.rotationGroup?.position;
  // The renderer's getView returns eight values. setView also accepts the
  // screen-plane translation as the ninth and tenth values.
  if(offset)view.push(offset.x,offset.y);
  return view;
}
function atFittedView(pane) {
  return pane.fittedView&&cameraView(pane.viewer).every((n,i)=>Math.abs(n-pane.fittedView[i])<1e-6);
}
function sceneExtentChanged(before,after) {
  if(before&&(before.solvent?.mode!==after.solvent?.mode||
    (after.solvent?.mode==='gel'&&before.solvent?.sigma!==after.solvent.sigma)))return true;
  if(!before?.protein||!after.protein||before.local||after.local)return false;
  return before.style!==after.style||before.scale!==after.scale||before.cell!==after.cell||
    ['ligands','water','sidechains','hydrogens'].some(k=>before.protein[k]!==after.protein[k]);
}
// The atom model and cell are instanced. The gel is already in world space.
function displayBounds(base,images,mesh){
  const bounds=latticeImages.bounds(base,images);
  if(!mesh)return bounds;
  const axes=['x','y','z'];
  return {fullScene:true,
    min:axes.map((axis,i)=>Math.min(bounds.min[i],mesh.min[axis])),
    max:axes.map((axis,i)=>Math.max(bounds.max[i],mesh.max[axis]))};
}
class StructureViews {
  constructor(container, onAtom, onBox, comparison = false) {
    this.container = container;
    this.dark = container.ownerDocument?.documentElement.dataset.theme === "dark";
    this.onAtom = onAtom; this.onBox = onBox;
    this.panes = [];
    this.active = 1;
    this.layout = "single";
    this.previousLayout = "quad";
    this.mode = "rotate";
    this.comparison = comparison;
    ["xy", "xz", "yz", "perspective"].forEach((preset, index) => this.createPane(preset, index));
    this.setLayout("single");
  }
  createPane(preset, index) {
    const element = document.createElement("section");
    element.className = "viewport";
    element.tabIndex = -1;
    element.innerHTML = '<button class="view-title" type="button"></button><div class="view-canvas"></div><div class="pointer-layer"></div><div class="selection-rectangle shortcut-rectangle" hidden></div><svg class="axis-gizmo" viewBox="0 0 78 78" aria-label="坐标轴"></svg>';
    this.container.append(element);
    const canvas = element.querySelector(".view-canvas");
    let renderer;
    const createRenderer = () => {
      // Only the on-screen backdrop follows CSS. Switching themes should neither
      // rebuild a large atom model nor change the background of exported images.
      const viewer = $3Dmol.createViewer(canvas, {canvas: document.createElement("canvas"), row:0, col:0, rows:1, cols:1, backgroundColor: "#000000", backgroundAlpha:0, antialias: true, orthographic: true, disableFog: true, manualResize: true});
      viewer.setViewChangeCallback(() => { this.drawAxes(pane); this.drawSelection(pane); });
      return viewer;
    };
    const pane = {element, canvas, preset, ready: false, get viewer() {
      return renderer ??= createRenderer();
    }};
    this.panes.push(pane);
    element.querySelector(".view-title").textContent = this.title(preset);
    element.querySelector(".view-title").onclick = () => this.activate(index);
    element.querySelector(".view-title").ondblclick = () => { this.activate(index); this.toggleExpand(); };
    element.addEventListener("pointerdown", event => {
      if(!event.target.closest("button"))element.focus({preventScroll:true});
      this.commitResize(pane); this.activate(index);
    }, true);
    element.addEventListener("mousedown", () => this.activate(index), true);
    // Own resize scheduling; the pinned renderer's automatic listeners are
    // disabled with manualResize. resize() already paints the existing scene.
    new ResizeObserver(() => this.scheduleResize(pane)).observe(canvas);
    this.bindSelection(pane);
    let rightPointer=null;
    element.addEventListener('contextmenu',event=>event.preventDefault());
    element.addEventListener('mousedown',event=>{if(event.button===2){event.preventDefault();event.stopImmediatePropagation();}},true);
    element.addEventListener('pointerdown',event=>{
      if(event.button!==2||event.target.closest('button'))return;
      rightPointer={id:event.pointerId,x:event.clientX,y:event.clientY,dragged:false};
      element.setPointerCapture(event.pointerId);event.preventDefault();event.stopImmediatePropagation();
    },true);
    element.addEventListener('pointermove',event=>{
      if(!rightPointer||event.pointerId!==rightPointer.id)return;
      const dx=event.clientX-rightPointer.x,dy=event.clientY-rightPointer.y;
      if(!rightPointer.dragged&&Math.hypot(dx,dy)<=4)return;
      rightPointer.dragged=true;
      this.pan(pane,dx,dy);
      rightPointer.x=event.clientX;rightPointer.y=event.clientY;event.stopImmediatePropagation();
    },true);
    for(const name of ['pointerup','pointercancel','lostpointercapture'])element.addEventListener(name,event=>{
      if(rightPointer?.id===event.pointerId){rightPointer=null;event.stopImmediatePropagation();}
    },true);
    const layer = element.querySelector(".pointer-layer");
    let pointer = null;
    layer.onpointerdown = event => {
      if (event.button !== 0) return;
      pointer = {id: event.pointerId, x: event.clientX, y: event.clientY, startX:event.clientX, startY:event.clientY,mode:this.mode,dragged:false};
      layer.setPointerCapture(event.pointerId); event.preventDefault();
    };
    layer.onpointermove = event => {
      if (!pointer || pointer.id !== event.pointerId) return;
      const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
      if(Math.hypot(event.clientX-pointer.startX,event.clientY-pointer.startY)>4)pointer.dragged=true;
      if(!pointer.dragged)return;
      if (pointer.mode === "pan") this.pan(pane,dx,dy);
      else pane.viewer.zoom(Math.exp(-dy * 0.012));
      pointer.x = event.clientX; pointer.y = event.clientY;
    };
    layer.onpointerup=layer.onpointercancel=layer.onlostpointercapture=()=>{pointer=null;};
    layer.addEventListener("wheel", event => { event.preventDefault(); pane.viewer.zoom(Math.exp(-event.deltaY * 0.001)); }, {passive: false});
  }
  scheduleResize(pane) {
    const width=pane.canvas.clientWidth,height=pane.canvas.clientHeight;
    const size=`${width}:${height}:${globalThis.devicePixelRatio||1}`;
    if(pane.element.hidden||width<=0||height<=0)return;
    if(!pane.resizeTimer&&pane.lastSize===size)return;
    // Keep an opaque copy over the WebGL surface while the host changes its
    // compositor backing layer. Only resize the GPU buffer after dragging stops.
    if(!pane.resizeCover&&pane.ready){
      const source=pane.canvas.querySelector('canvas');
      if(source?.width&&source?.height){
        const cover=document.createElement('canvas');cover.className='resize-cover';
        cover.width=source.width;cover.height=source.height;
        cover.style.width=pane.viewer.WIDTH+'px';cover.style.height=pane.viewer.HEIGHT+'px';
        try{cover.getContext('2d').drawImage(source,0,0);pane.element.append(cover);pane.resizeCover=cover;}catch{}
      }
    }
    clearTimeout(pane.resizeTimer);
    cancelAnimationFrame(pane.resizeReveal);
    pane.resizeTimer=setTimeout(()=>this.commitResize(pane),140);
  }
  commitResize(pane) {
    if(!pane.resizeTimer)return;
    clearTimeout(pane.resizeTimer);pane.resizeTimer=null;
    cancelAnimationFrame(pane.resizeReveal);
    const width=pane.canvas.clientWidth,height=pane.canvas.clientHeight;
    if(!pane.element.hidden&&width>0&&height>0){
      const size=`${width}:${height}:${globalThis.devicePixelRatio||1}`;
      this.resizePane(pane,width,height,size);
    }
    // Let the new WebGL frame reach the compositor before uncovering it.
    pane.resizeReveal=requestAnimationFrame(()=>{
      pane.resizeReveal=requestAnimationFrame(()=>{
        if(!pane.resizeTimer){pane.resizeCover?.remove();pane.resizeCover=null;}
      });
    });
  }
  resizeToLayout() {
    for(const pane of this.panes){
      clearTimeout(pane.resizeTimer);pane.resizeTimer=null;
      cancelAnimationFrame(pane.resizeReveal);
      const width=pane.canvas.clientWidth,height=pane.canvas.clientHeight;
      if(!pane.element.hidden&&width>0&&height>0){
        this.resizePane(pane,width,height,`${width}:${height}:${globalThis.devicePixelRatio||1}`);
      }
      // A footer toggle can also interrupt an unfinished width resize. Do not
      // leave its stale, white-backed snapshot over the freshly painted scene.
      pane.resizeCover?.remove();pane.resizeCover=null;
    }
  }
  setComparison(comparison) {
    if(this.comparison===comparison)return;
    this.comparison=comparison;
    for(const pane of this.panes)pane.lastSize=null;
    this.resizeToLayout();
  }
  resizePane(pane,width,height,size) {
    if(pane.lastSize===size)return;
    let autoFit=false;
    if(pane.projectionSize){
      // Keep the same camera, scaling its framing to fit a smaller comparison pane.
      const perspective=pane.preset==='perspective';
      const widthRatio=width/pane.projectionSize.width,heightRatio=height/pane.projectionSize.height;
      // A fitted molecule should remain fully visible after an inspector
      // toggle. Preserve a manually framed detail, including its pixel scale.
      autoFit=atFittedView(pane)&&!this.comparison&&!pane.fitting&&!!pane.fitBounds;
      const scale=this.comparison?Math.min(1,widthRatio,heightRatio):1;
      const ratio=(perspective?heightRatio:widthRatio)/scale;
      const halfAngle=perspective?10:20;
      const angle=Math.atan(Math.tan(halfAngle*Math.PI/180)*ratio)*180/Math.PI;
      pane.viewer.setCameraParameters({fov:perspective?2*angle:angle});
    }
    pane.viewer.resize();
    pane.lastSize=size;
    if(pane.pendingFit||autoFit)this.fit(pane,autoFit?pane.fitBounds:this.bounds);
  }
  bindSelection(pane) {
    const {element,canvas}=pane;
    const rectangle=element.querySelector('.shortcut-rectangle');
    let gesture=null;
    const stop=event=>{event.preventDefault();event.stopImmediatePropagation();};
    const finish=()=>{rectangle.hidden=true;gesture=null;};
    // Capture before either 3Dmol or the active navigation overlay handles input.
    element.addEventListener('pointerdown',event=>{
      if(event.button!==0||(!event.shiftKey&&this.mode!=='select')||event.target.closest('button'))return;
      gesture={id:event.pointerId,x:event.clientX,y:event.clientY,dragged:false};
      element.setPointerCapture(event.pointerId);stop(event);
    },true);
    element.addEventListener('pointermove',event=>{
      if(!gesture||gesture.id!==event.pointerId)return;
      if(Math.hypot(event.clientX-gesture.x,event.clientY-gesture.y)>4)gesture.dragged=true;
      if(gesture.dragged){
        const rect=canvas.getBoundingClientRect();rectangle.hidden=false;
        rectangle.style.cssText=`left:${Math.min(gesture.x,event.clientX)-rect.left}px;top:${Math.min(gesture.y,event.clientY)-rect.top}px;width:${Math.abs(event.clientX-gesture.x)}px;height:${Math.abs(event.clientY-gesture.y)}px`;
      }
      stop(event);
    },true);
    element.addEventListener('pointerup',event=>{
      if(!gesture||gesture.id!==event.pointerId)return;
      stop(event);
      const current=gesture;finish();
      const viewer=pane.viewer;
      if(current.dragged){
        const atoms=this.latest?.[0].atoms||[];
        if(this.images){
          this.onBox(latticeImages.box(viewer,canvas.getBoundingClientRect(),atoms,this.visibleIndices,
            this.images,current,{x:event.clientX,y:event.clientY}));
          return;
        }
        const points=this.visibleIndices.map(index=>({...viewer.modelToScreen(atoms[index]),index}));
        this.onBox(StructureSelection.inRectangle(points,{x:current.x+scrollX,y:current.y+scrollY},{x:event.clientX+scrollX,y:event.clientY+scrollY}));
      }else{
        const rect=canvas.getBoundingClientRect();
        if(!rect.width||!rect.height)return;
        const hit=latticeImages.pick(viewer,2*(event.clientX-rect.left)/rect.width-1,
          1-2*(event.clientY-rect.top)/rect.height,this.images,this.baseBounds);
        if(hit!==undefined&&this.visibleIndices[hit]!==undefined)this.onAtom(this.visibleIndices[hit],true);
      }
    },true);
    for(const name of ['pointercancel','lostpointercapture'])element.addEventListener(name,event=>{
      if(gesture?.id===event.pointerId)finish();
    },true);
    for(const name of ['mousedown','mouseup','click'])element.addEventListener(name,event=>{
      if((gesture||event.shiftKey||this.mode==='select')&&!event.target.closest('button'))stop(event);
    },true);
  }
  title(preset) { return document.querySelector(`#orientation option[value="${preset}"]`).label; }
  activate(index) {
    this.active = index;
    this.panes.forEach((pane, i) => pane.element.classList.toggle("active", i === index));
    const orientation = document.getElementById("orientation");
    orientation.value = this.panes[index].preset;
    const shortcut = orientation.selectedOptions[0]?.dataset.shortcut;
    const badge = document.getElementById("orientation-key");
    badge.textContent = shortcut || "";
    badge.hidden = !shortcut;
  }
  setLayout(layout) {
    this.layout = layout;
    this.container.dataset.layout = layout;
    const visible = layout === "single" ? [this.active] : layout === "dual" ? [0, 1] : [0, 1, 2, 3];
    if (!visible.includes(this.active)) this.activate(1);
    this.panes.forEach((pane, index) => { pane.element.hidden = !visible.includes(index); });
    this.activate(this.active);
    this.panes.forEach(pane=>{
      if(pane.element.hidden)return;
      const width=pane.canvas.clientWidth,height=pane.canvas.clientHeight;
      if(width&&height)this.resizePane(pane,width,height,`${width}:${height}:${globalThis.devicePixelRatio||1}`);
    });
    if (this.scene) this.renderScene(this.scene,this.latest[2],false);
    document.getElementById("layout").value = layout;
    const single = layout === "single";
    document.getElementById("expand").querySelector("use").setAttribute("href", "/assets/design/ui-icons.svg#i-" + (single ? "multi-view" : "expand"));
  }
  toggleExpand() {
    if (this.layout === "single") this.setLayout(this.previousLayout);
    else { this.previousLayout = this.layout; this.setLayout("single"); }
  }
  setMode(mode) {
    this.mode = mode;
    const icon=document.getElementById(mode).querySelector('use');
    document.getElementById('active-mode').setAttribute('href',icon.getAttribute('href'));
    this.container.dataset.mode = mode;
    document.querySelectorAll("[data-mode-button]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.modeButton === mode)));
  }
  orient(pane, preset) {
    pane.preset = preset;
    const gridView=preset==='perspective'&&this.scene?.frame?.volume;
    // Turn the ab plane toward the viewer. This also opens up the long
    // diagonal of rhombohedral cells that projects edge-on in the default.
    const tilt=-Math.PI/6,bearing=-Math.PI/8;
    const q = gridView?[Math.sin(tilt)*Math.cos(bearing),-Math.sin(tilt)*Math.sin(bearing),
      Math.cos(tilt)*Math.sin(bearing),Math.cos(tilt)*Math.cos(bearing)]:viewQuaternions[preset];
    const view = pane.viewer.getView();
    view.splice(4, 4, ...q);
    pane.viewer.setView(view);
    pane.viewer.setProjection(preset === "perspective" ? "perspective" : "orthographic");
    if (preset === "perspective"&&!gridView) { pane.viewer.rotate(18, "x"); pane.viewer.rotate(-25, "y"); }
    pane.element.querySelector(".view-title").textContent = this.title(preset);
    this.fit(pane);
  }
  setOrientation(preset) { this.orient(this.panes[this.active], preset); this.activate(this.active); }
  refitForControls() {
    const pane=this.panes[this.active];
    if(this.layout==='single'&&pane?.ready&&!this.comparison&&pane.fitBounds&&atFittedView(pane))
      this.fit(pane,pane.fitBounds);
  }
  faceNormal(normal) {
    const pane=this.panes[this.active],view=pane.viewer.getView();
    view.splice(4,4,...StructureLayers.orientation(normal));
    pane.viewer.setProjection('orthographic');
    pane.preset='xy';
    pane.viewer.setView(view);
    pane.element.querySelector('.view-title').textContent=StructureI18n.translate('截面',StructureI18n.language);
    this.fit(pane);this.activate(this.active);
  }
  pan(pane,dx,dy) {
    const viewer=pane.viewer, view=cameraView(viewer);
    const center={x:-view[0],y:-view[1],z:-view[2]}, screen=viewer.modelToScreen(center);
    const unitsPerPixel=viewer.screenToModelDistance({x:screen.x+1,y:screen.y},center);
    // Move the projected structure while keeping its world-space rotation center.
    view[8]+=dx*unitsPerPixel;view[9]-=dy*unitsPerPixel;
    viewer.setView(view);
  }
  fit(pane = this.panes[this.active],bounds=this.bounds) {
    if (!pane.ready || pane.element.hidden || !bounds) return;
    const width=pane.canvas.clientWidth,height=pane.canvas.clientHeight;
    if(!width||!height){pane.pendingFit=true;return;}
    pane.pendingFit=false;
    pane.projectionSize={width,height};
    pane.fitting=true;
    pane.viewer.setCameraParameters({fov:20});
    this.resizePane(pane,width,height,`${width}:${height}:${globalThis.devicePixelRatio||1}`);
    pane.fitting=false;
    const {min,max}=bounds;
    const center = this.follow ? [this.follow.x,this.follow.y,this.follow.z] : min.map((n, i) => (n + max[i]) / 2);
    const view = pane.viewer.getView();
    const points=bounds.points||Array.from({length:8},(_,mask)=>min.map((n,i)=>((mask>>i)&1?max[i]:n)));
    const projected=points.map(p=>projectToView(p.map((x,i)=>x-center[i]),view.slice(4,8)));
    const halfX = Math.max(...projected.map(v => Math.abs(v[0]))), halfY = Math.max(...projected.map(v => Math.abs(v[1]))), halfZ = Math.max(...projected.map(v => Math.abs(v[2])));
    const owner=this.container?.ownerDocument;
    const pinned=this.layout==='single'&&owner?.getElementById?.('pin-player')?.getAttribute('aria-pressed')==='true';
    const inset=pinned?Math.min(height*.3,(owner.getElementById('bottom-toolbar')?.offsetHeight||0)+16):0;
    const selection=owner?.getElementById?.('atom-panel');
    const legend=owner?.getElementById?.('lab-legend');
    let top=0;
    if(this.layout==='single'){
      const fittedWidth=Math.min(width,(height-inset)*halfX/Math.max(.001,halfY))/1.15;
      if(legend&&!legend.hidden&&legend.offsetLeft+legend.offsetWidth+8>(width-fittedWidth)/2)
        top=Math.min(height*.2,legend.offsetTop+legend.offsetHeight+4);
      if(selection&&!selection.hidden&&(width<940||selection.offsetWidth>width*.31))
        top=Math.max(top,Math.min(height*.40,selection.offsetTop+selection.offsetHeight+6));
    }
    const usable=Math.max(1,height-inset-top),aspect=width/usable;
    const distance = pane.preset === "perspective" ? Math.max(halfY, halfX/aspect)*height/usable/Math.tan(Math.PI/18) + halfZ : Math.max(halfX, halfY*aspect)/Math.tan(Math.PI/9);
    view.splice(0, 4, ...center.map(n => -n), 150 - Math.max(5, distance)*1.15);
    view[8]=0;view[9]=(inset-top)*(150-view[3])*(pane.preset==='perspective'?Math.tan(Math.PI/18)/height:Math.tan(Math.PI/9)/width);
    pane.viewer.setSlab(-Math.hypot(...max.map((n,i) => n-min[i]))*2, Math.hypot(...max.map((n,i) => n-min[i]))*2);
    // setView already draws the scene. A second render() would rebuild and
    // re-upload every shape even for a camera or lattice-uniform change.
    pane.viewer.setView(view);pane.fittedView=cameraView(pane.viewer);pane.fitBounds=bounds;
  }
  saveCameras(){
    return this.panes.map(pane=>pane.ready&&!pane.element.hidden?{
      view:cameraView(pane.viewer),fov:pane.viewer.fov,preset:pane.preset,fittedView:pane.fittedView,
      projectionSize:pane.projectionSize,fitBounds:pane.fitBounds,
      slab:pane.viewer.getSlab?.()
    }:null);
  }
  restoreCameras(saved){
    for(const [i,pane] of this.panes.entries()){
      const prior=saved?.[i];
      if(!prior||!pane.ready||pane.element.hidden)continue;
      const viewer=pane.viewer;
      if(pane.preset!==prior.preset)this.orient(pane,prior.preset);
      viewer.setCameraParameters({fov:prior.fov});
      if(prior.slab)viewer.setSlab(prior.slab.near,prior.slab.far);
      else if(this.bounds){
        const {min,max}=this.bounds,d=2*Math.hypot(...max.map((x,k)=>x-min[k]));
        viewer.setSlab(-d,d);
      }
      pane.fittedView=prior.fittedView;pane.fitBounds=prior.fitBounds;pane.projectionSize=prior.projectionSize;
      viewer.setView(prior.view.slice());viewer.render();
    }
  }
  focus(indices,padding=2.2){
    if(!this.scene||!indices?.length)return;
    const {atoms}=this.scene.frame;
    const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
    for(const i of indices){
      const atom=atoms[i];if(!atom||atom.virtual)continue;
      for(const [k,x] of [atom.x,atom.y,atom.z].entries()){
        min[k]=Math.min(min[k],x-padding);max[k]=Math.max(max[k],x+padding);
      }
    }
    if(!Number.isFinite(min[0]))return;
    const follow=this.follow;
    try{
      this.follow=null;
      this.fit(this.panes[this.active],{min,max});
    }finally{this.follow=follow;}
  }
  drawAxes(pane) {
    const q = pane.viewer.getView().slice(4, 8), [x, y, z, w] = q;
    const axes = [[1-2*(y*y+z*z), 2*(x*y+z*w)], [2*(x*y-z*w), 1-2*(x*x+z*z)], [2*(x*z+y*w), 2*(y*z-x*w)]];
    pane.element.querySelector(".axis-gizmo").innerHTML = axes.map(([dx, dy], index) => {
      const endX = 31 + 26*dx, endY = 46 - 26*dy, color = ["#db3434", "#259942", "#4964e9"][index];
      return `<line x1="31" y1="46" x2="${endX}" y2="${endY}" stroke="${color}" stroke-width="1.5"/><text x="${endX+3}" y="${endY-3}" fill="${color}">${["x", "y", "z"][index]}</text>`;
    }).join("");
  }
  drawSelection(pane) {
    if(pane.drawingSelection)return;
    const viewer=pane.viewer,view=cameraView(viewer),key=JSON.stringify([view,pane.preset,pane.canvas.clientWidth,pane.canvas.clientHeight]);
    // Context recovery recreates label materials and resets sprite scales even
    // when the camera is unchanged. Reapply position/scale in that case.
    const labelMaterial=pane.atomLabels?.[0]?.label.sprite.material;
    if(pane.markerView===key&&pane.labelMaterial===labelMaterial)return;
    pane.labelMaterial=labelMaterial;
    if(!pane.markers?.length&&!pane.atomLabels?.length){pane.markerView=key;return;}
    pane.drawingSelection=true;
    try {
      for(const shape of [...(pane.markerShapes||[])].reverse())viewer.removeShape(shape);
      pane.markerShapes=[];
      const inverse=new $3Dmol.Matrix4().getInverse(viewer.modelGroup.matrixWorld);
      const camera=viewer.camera.position.clone().applyMatrix4(inverse);
      const q=view.slice(4,8),[x,y,z,w]=q;
      const forward=[inverse.elements[8],inverse.elements[9],inverse.elements[10]];
      for(const {label,atom,radius,sampling,fontSize,textWidth} of pane.atomLabels||[]) {
        const delta=pane.preset==='perspective'?[camera.x-atom.x,camera.y-atom.y,camera.z-atom.z]:forward;
        const norm=Math.hypot(...delta),offset=radius*1.01;
        label.sprite.position.set(atom.x+delta[0]/norm*offset,atom.y+delta[1]/norm*offset,atom.z+delta[2]/norm*offset);
        const origin=viewer.modelToScreen(atom);
        const unitsPerPixel=viewer.screenToModelDistance({x:origin.x+1,y:origin.y},atom);
        const factor=labelScreenScale(2*radius/unitsPerPixel,fontSize,textWidth)/sampling;
        label.sprite.scale.set(factor,factor,1);
      }
      // Two depth-tested bands keep the selected edge visible on dark atoms and white space.
      // Batch each material separately and use a single, simpler band for large box selections.
      const bands=[{color:StructureSelection.selectionColor,inner:0,outer:1}];
      if(pane.markers?.length<=32)bands.push({color:0x103e43,inner:1,outer:1.4});
      const flush=band=>{
        if(band.mesh?.vertexArr.length)pane.markerShapes.push(viewer.addCustom(band.mesh));
        band.mesh={vertexArr:[],normalArr:[],faceArr:[],color:band.color,opacity:1};
      };
      for(const {atom,radius} of pane.markers||[]) {
        const delta=[camera.x-atom.x,camera.y-atom.y,camera.z-atom.z];
        const distance=pane.preset==='perspective'?Math.hypot(...delta):Infinity;
        const normal=Number.isFinite(distance)?delta:forward;
        const origin=viewer.modelToScreen(atom);
        const pixel=viewer.screenToModelDistance({x:origin.x+1,y:origin.y},atom);
        const width=Math.min(radius*.23,pixel*2.2);
        const segments=radius<16*pixel?24:48;
        for(const band of bands){
          if(!band.mesh||band.mesh.vertexArr.length>32000)flush(band);
          const mesh=StructureSelection.outlineRing(atom,radius,normal,width*band.outer,distance,segments,width*band.inner);
          const offset=band.mesh.vertexArr.length;
          band.mesh.vertexArr.push(...mesh.vertexArr);band.mesh.normalArr.push(...mesh.normalArr);
          for(const index of mesh.faceArr)band.mesh.faceArr.push(index+offset);
        }
      }
      bands.forEach(flush);
      pane.markerView=key;viewer.render();
    } finally {pane.drawingSelection=false;}
  }
  updateSelection(selected) {
    if(!this.latest)return;
    // Thousands of camera-facing rings would rebuild millions of vertices
    // on every drag. Use the model's own atom colors for bulk selection.
    if(this.scene?.frame?.protein||selected.length>256||this.latest[2]?.length>256){
      this.renderScene(this.scene,selected);return;
    }
    this.latest[2]=selected;
    const [frame,options]=this.latest;
    for(const pane of this.panes) {
      if(pane.element.hidden)continue;
      for(const shape of [...(pane.markerShapes||[]),...(pane.measureShapes||[])].sort((a,b)=>b.shapePosition-a.shapePosition))pane.viewer.removeShape(shape);
      pane.markerShapes=[];pane.measureShapes=[];pane.markers=[];pane.markerView=null;
      this.prepareSelection(pane,frame,options,selected);
      pane.viewer.render();
    }
  }
  prepareSelection(pane,frame,options,selected) {
    const visible=i=>this.rules[i]&&this.rules[i].visible!==false;
    pane.markers=(selected.length>256?[]:selected.filter(i=>visible(i)&&!this.rules[i].noRing)).map(i=>{
      const atom=frame.atoms[i],rule=this.rules[i];
      return {atom,radius:rule.markerRadius??(rule.style==='stick'?.19:StructureAppearance.radius(atom.elem)*(rule.scale??options.scale)*(rule.style==='ballstick'?.45:1))};
    });
    pane.measureShapes=[];
    if(selected.length>=2&&selected.length<=4){
      const image=options.measurePbc?StructureFields.image(frame,true):undefined;
      const edges=StructureSelection.links(frame.atoms,selected,image);
      for(const {from,to,start,end,dashed} of edges)if(visible(from)&&visible(to))
        pane.measureShapes.push(pane.viewer.addLine({start,end,dashed,dashLength:.12,gapLength:.08,color:'#087d79',linewidth:2}));
    }
  }
  get cellColor() {
    const color=this.scene?.options.cellStyle?.color;
    return color&&color!=='auto'?color:this.dark?'#c6cbd2':'#333333';
  }
  drawCell(pane,vertices,style={}) {
    const {viewer}=pane;
    pane.cellLines=[];
    for(let mask=0;mask<8;mask++)for(let k=0;k<3;k++)if(!(mask&(1<<k))){
      const start=vertices[mask],end=vertices[mask|(1<<k)];
      const length=Math.hypot(end.x-start.x,end.y-start.y,end.z-start.z);
      if(length<1e-8)continue;
      const segment=length/(Math.max(2,Math.min(80,Math.round(length/1.35)))-.36);
      const spec={start,end,color:this.cellColor,dashed:style.dashed,dashLength:.64*segment,gapLength:.36*segment};
      // WebGL only guarantees a one-pixel line. A tube has a reproducible
      // physical diameter across platforms, zoom levels and export sizes.
      const line=style.width>0?viewer.addCylinder({...spec,radius:style.width/2,fromCap:1,toCap:1}):
        viewer.addLine({...spec,linewidth:1});
      line.geo.lensFinish=6;
      pane.cellLines.push(line);
    }
  }
  // Reuse all atom buffers, solvent geometry and camera for purely visual edits.
  changeMaterials({cellStyle,solvent}) {
    if(!this.scene)return;
    const before=this.scene.options;
    const options=Object.freeze({...before,cellStyle:cellStyle||before.cellStyle,solvent:solvent||before.solvent});
    this.scene=Object.freeze({...this.scene,options});
    this.latest[1]=options;
    for(const pane of this.panes){
      if(pane.element.hidden||!pane.ready)continue;
      if(cellStyle&&pane.cellLines?.length){
        if(cellStyle.width!==before.cellStyle.width||cellStyle.dashed!==before.cellStyle.dashed){
          for(const line of pane.cellLines)pane.viewer.removeShape(line);
          this.drawCell(pane,this.cellVertices,cellStyle);
        }else for(const line of pane.cellLines)line.updateStyle({color:this.cellColor});
      }
      if(solvent)for(const shape of pane.solventShapes||[])
        shape.updateStyle({color:solvent.color,opacity:solvent.opacity});
      pane.viewer.render();
    }
  }
  setDark(dark) {
    if (this.dark === dark) return;
    this.dark = dark;
    if(this.scene?.options.cellStyle&&this.scene.options.cellStyle.color!=='auto')return;
    for (const pane of this.panes) {
      if (pane.element.hidden || !pane.cellLines?.length) continue;
      for (const line of pane.cellLines) line.updateStyle({color:this.cellColor});
      pane.viewer.render();
    }
  }
  setLighting(viewer, profile = StructureScene.lights.studio) {
    const renderer = viewer.getRenderer();
    renderer.atomLight = profile.material;
    renderer.lensFinish = profile.finish;
    viewer.scene?.__lights?.[0]?.position.set(...profile.direction).normalize();
    const ao = profile.occlusion && !renderer.isWebGL1();
    viewer.setViewStyle(ao ? {style:"ambientOcclusion", strength:profile.occlusion} : {style:""});
  }
  // Reuse the source atoms and classified oxygens. Only the continuous
  // contour depends on the size of the displayed lattice.
  changeRepeat(repeat) {
    if(!this.scene)return;
    const {frame}=this.scene;
    const images=latticeImages.plan(frame,repeat);
    const options=Object.freeze({...this.scene.options,repeat:images?.counts||latticeImages.single});
    const scene=Object.freeze({...this.scene,options});
    const layer=solventLayer.resample(this.solvent,options.solvent?.sigma,frame.atoms.length,images);
    // Entering or leaving the safety fallback changes which atoms are drawn.
    if(!!layer?.fallback!==!!this.solvent?.fallback){
      this.renderScene(scene,this.latest[2]);return;
    }
    const updateGel=layer?.mesh!==this.solvent?.mesh;
    this.solvent=layer;
    this.scene=scene;
    this.latest[1]=options;
    this.images=images;
    this.bounds=displayBounds(this.baseBounds,images,layer?.mesh);
    for(const pane of this.panes){
      if(pane.element.hidden||!pane.ready){pane.stale=true;continue;}
      this.applyImages(pane);
      if(updateGel){
        for(const shape of pane.solventShapes)pane.viewer.removeShape(shape);
        pane.solventShapes=solventLayer.draw(pane.viewer,layer,options.solvent);
        pane.viewer.render();
      }
      this.fit(pane);
    }
  }
  applyImages(pane) {
    const key=this.images?.counts.join('x');
    const changed=pane.repeatKey!==key;
    if(changed||this.images){
      pane.viewer.getRenderer().cellImages=this.images;
      pane.repeatKey=key;
    }
    return changed;
  }
  changeLighting(light) {
    if (!this.scene) return;
    const lighting=StructureScene.lightingFor(light);
    const options=Object.freeze({...this.scene.options,light,lighting});
    this.scene=Object.freeze({...this.scene,options});
    this.latest[1]=options;
    // Only the light uniforms and the optional AO pass change. Reuse atom buffers and camera.
    for (const pane of this.panes) {
      if (pane.element.hidden || !pane.ready) continue;
      this.setLighting(pane.viewer,lighting);
      pane.viewer.render();
    }
  }
  captureScene() {
    const pane=this.panes[this.active];
    this.commitResize(pane);
    return Object.freeze({scene:this.scene,preset:pane.preset,fov:pane.viewer.fov,view:cameraView(pane.viewer),
      width:pane.canvas.clientWidth,height:pane.canvas.clientHeight,
      pixelRatio:pane.canvas.querySelector('canvas').width/pane.canvas.clientWidth});
  }
  renderScene(scene,selected=[],reset=false) {
    this.scene=scene;
    this.render(scene.frame,scene.options,selected,reset);
  }
  releaseExport() {
    if(!this.exportView)return;
    const {pane}=this.exportView;
    this.exportView=null;
    pane.element.remove();
    const gl=pane.viewer.getRenderer().getContext();
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
  exportPane(width, height, capture=this.captureScene()) {
    if (!this.exportView) {
      const element=document.createElement('div');
      element.setAttribute('aria-hidden','true');
      element.style.cssText='position:fixed;left:-20000px;top:0;pointer-events:none';
      element.innerHTML='<div class="view-title"></div><svg class="axis-gizmo"></svg><div class="export-canvas"></div>';
      const canvas=element.querySelector('.export-canvas');
      canvas.style.width=width+'px';canvas.style.height=height+'px';
      document.body.append(element);
      let viewer;
      try {
        viewer=$3Dmol.createViewer(canvas,{canvas:document.createElement('canvas'),row:0,col:0,rows:1,cols:1,backgroundColor:'#000000',backgroundAlpha:0,antialias:true,orthographic:true,disableFog:true,nomouse:true,manualResize:true});
      } catch(error) {element.remove();throw error;}
      const pane={element,canvas,viewer,preset:'xz',ready:false};
      const exporter=Object.create(StructureViews.prototype);
      Object.assign(exporter,{panes:[pane],onAtom:()=>{},active:0});
      this.exportView={pane,exporter};
    }
    const {pane,exporter}=this.exportView;
    pane.canvas.style.width=width+'px';pane.canvas.style.height=height+'px';pane.element.style.width=width+'px';pane.element.style.height=height+'px';
    pane.viewer.resize();pane.preset=capture.preset;
    exporter.renderScene({...capture.scene,options:{...capture.scene.options,labelScale:width/capture.width}},[],false);
    pane.viewer.setProjection(pane.preset==='perspective'?'perspective':'orthographic');
    pane.viewer.setCameraParameters({fov:capture.fov});
    pane.viewer.setView(capture.view.slice());
    // A premultiplied transparent clear must be transparent black. The
    // output canvas adds a white background only after surface blending.
    pane.viewer.setBackgroundColor('#000000',0);pane.viewer.render();
    exporter.drawSelection(pane);
    return pane;
  }
  // All visible panes use the same model data. Keep camera and renderer state per pane.
  prepareModel(frame,options,rules) {
    const groups=new Map(),palettes=new Map(),lines=[];
    const molecular=frame.bonded?[]:null;
    const styles=options.labData?.colors||options.labData?.sizes?[]:null;
    let assignBonds=false;
    this.visibleIndices=[];
    for(let index=0;index<rules.length;index++){
      const rule=rules[index];
      if(!rule.visible)continue;
      const {elem,x,y,z}=frame.atoms[index];
      const highlight=rule.color??options.ions?.marks.get(index);
      const key=styles?null:rule.style+'|'+rule.palette+'|'+rule.scale+'|'+elem+'|'+(highlight??'');
      let group=groups.get(key);
      if(!group){
        if(!palettes.has(rule.palette))palettes.set(rule.palette,StructureAppearance.palette(rule.palette,$3Dmol.elementColors));
        const symbol=elem==='D'||elem==='T'?'H':elem;
        const color=highlight??palettes.get(rule.palette)[symbol]??0xff1493;
        const radius=StructureAppearance.radius(symbol)*(rule.scale??options.scale);
        const style=rule.style==='sphere'?{sphere:{radius,color}}:rule.style==='stick'?{stick:{radius:.16,color}}:{sphere:{radius:radius*.45,color},stick:{radius:.10,color}};
        if(style.stick&&rule.sizeFactor)style.stick.radius*=rule.sizeFactor;
        group={style,members:styles?null:new Set()};
        if(options.ions?.marks.has(index)&&elem==='O')style.sphere={radius:rule.markerRadius,color};
        if(!styles)groups.set(key,group);
        if(rule.style!=='sphere')assignBonds=true;
      }
      this.visibleIndices.push(index);
      if(molecular){
        molecular.push({...frame.atoms[index],index,style:{...group.style}});
        continue;
      }
      if(styles)styles.push(group.style);
      else group.members.add(lines.length);
      lines.push(`${elem} ${x} ${y} ${z}`);
    }
    if(molecular){
      StructureProtein.visibleConnectivity(molecular,rules,frame.atoms.length);
      return {atoms:molecular};
    }
    return {xyz:`${lines.length}\n\n${lines.join("\n")}\n`,groups,styles,assignBonds};
  }
  render(frame, options, selected, reset) {
    this.images=latticeImages.plan(frame,options.repeat);
    const extentChanged=sceneExtentChanged(this.latest?.[1],options);
    this.latest = [frame, options, selected];
    this.follow = options.follow || null;
    // Keep per-atom rules small even for assemblies with hundreds of thousands of atoms.
    const defaults={style:options.style,palette:options.palette,scale:options.scale,labels:options.labels};
    const rules=frame.atoms.map((atom,index)=>options.display?.resolve(atom,index,defaults)||{...defaults,visible:true});
    const cn=options.cn,local=options.local;
    for(let i=0;i<rules.length;i++){
      const rule=rules[i];
      if(frame.atoms[i].virtual||options.volume?.atoms===false){rule.visible=false;continue;}
      if(options.volume?.visible&&rule.style==='sphere'&&!options.display?.overrides.get(i)?.scale)rule.scale*=.27;
      if(cn){
        const {filter,only}=options.coordination;
        const match=cn.active[i]&&(filter==null||cn.counts[i]===filter);
        if(match)rule.color=StructureSpatial.color(cn.counts[i]);
        else if(only)rule.visible=false;
        else {rule.color=this.dark?0x545d6a:0xbdc5cc;rule.scale*=.74;}
      }
      if(local&&!frame.protein&&!local.members.has(i)){
        if(local.only)rule.visible=false;
        else {rule.color=this.dark?0x535e69:0xc2cad0;rule.scale*=.6;}
      }
    }
    if(options.labData)StructureFieldRender.apply(options.labData,rules,frame);
    if(selected.length>256){
      for(const i of selected){
        if(!rules[i])continue;
        // A large selection is painted without thousands of extra rings.
        // The displayed CN must continue to match its color key.
        if(options.labData?.colors||cn?.active[i]&&(options.coordination.filter==null||options.coordination.filter===cn.counts[i]))
          rules[i].scale*=1.08;
        else rules[i].color=StructureSelection.selectionColor;
      }
    }
    if(options.ions)rules.forEach((rule,i)=>{
      if(!options.ions.marks.has(i)){
        if(options.water.only)rules[i]={...rule,visible:false};
      }else if(frame.atoms[i].elem==='O'){
        const markerRadius=StructureAppearance.radius('O')*(rule.scale??options.scale)*(rule.style==='sphere'?1.12:.65);
        rules[i]={...rule,markerRadius};
      }
    });
    this.solvent=solventLayer.prepare(frame,rules,options,this.images);
    this.rules=rules;
    const protein=frame.protein&&options.protein?StructureProtein.prepare(frame,options,rules,selected):null;
    const modelData=protein||this.prepareModel(frame,options,rules);
    if(protein)this.visibleIndices=protein.indices;
    this.bonds=options.hbonds?StructureGeometry.visibleBonds(frame,rules,local):null;
    const hydrogenBonds=this.bonds?.lines||[];

    const vertices = (options.cell||options.volume) && frame.cell ? Array.from({length:8}, (_,mask) => Object.fromEntries(["x","y","z"].map((axis,j) => [axis, frame.cell.reduce((sum,v,k) => sum + ((mask>>k)&1)*v[j], 0)]))) : [];
    this.bounds = {min:[Infinity,Infinity,Infinity], max:[-Infinity,-Infinity,-Infinity]};
    const includePoint=(atom,scale)=>{
      const radius=atom.elem?StructureAppearance.radius(atom.elem)*scale:0;
      ["x","y","z"].forEach((axis,i) => { this.bounds.min[i] = Math.min(this.bounds.min[i], atom[axis]-radius); this.bounds.max[i] = Math.max(this.bounds.max[i], atom[axis]+radius); });
    };
    for(const index of this.visibleIndices)includePoint(frame.atoms[index],rules[index].scale??options.scale);
    this.cellVertices=vertices;
    vertices.forEach(includePoint);
    const extras=options.labData?StructureFieldRender.prepare(options.labData,frame,this.visibleIndices,rules,this.dark,includePoint):null;
    if(options.volume&&!this.solvent?.mesh&&vertices.length&&this.visibleIndices.length<10000){
      const points=vertices.map(a=>[a.x,a.y,a.z]);
      for(const i of this.visibleIndices){
        const a=frame.atoms[i],r=StructureAppearance.radius(a.elem)*(rules[i].scale??options.scale);
        for(let mask=0;mask<8;mask++)points.push([a.x,a.y,a.z].map((n,k)=>n+(mask>>k&1?r:-r)));
      }
      this.bounds.points=points;
    }
    if(!Number.isFinite(this.bounds.min[0])){
      // A water-only view with hidden cell edges has no atom bounds.
      if(this.solvent?.mesh){
        const [x,y,z]=this.solvent.points;
        includePoint({x,y,z});
      }else this.bounds={min:[-1,-1,-1],max:[1,1,1]};
    }
    this.bounds.fullScene=true;
    this.baseBounds=this.bounds;
    this.bounds=displayBounds(this.baseBounds,this.images,this.solvent?.mesh);
    for (const pane of this.panes) {
      if (pane.element.hidden) { pane.stale = true; continue; }
      const viewer = pane.viewer;
      // A full-scene fit should still encompass newly shown side chains,
      // solvent and hydrogens. Leave playback, focused sites and user
      // zoom/rotation/pan alone.
      const refit=extentChanged&&!this.comparison&&pane.fitBounds?.fullScene&&atFittedView(pane);
      const initialize = !pane.ready;
      const wrapped = Boolean(options.wrap);
      const wrapChanged = !initialize && pane.wrapped !== wrapped;
      const repeatChanged=this.applyImages(pane);
      this.setLighting(viewer, options.lighting);
      pane.drawingSelection=true;
      pane.markers=[];pane.markerShapes=[];pane.markerView=null;
      viewer.removeAllModels(); viewer.removeAllShapes();
      // removeAllLabels() submits a full empty frame, even with no labels.
      if(pane.atomLabels?.length)viewer.removeAllLabels();
      if(this.visibleIndices.length) {
        if(modelData.atoms) {
          const model=viewer.addModel();
          model.addAtoms(modelData.atoms);
          model.setClickable({},true,atom=>this.onAtom(this.visibleIndices[atom.index]));
        } else {
          const {xyz,groups,styles,assignBonds}=modelData;
          const model = viewer.addModel(xyz, "xyz", {assignBonds});
          model.selectedAtoms({}).forEach((atom,index)=>{
            atom.index=index;
            // Continuous fields may give every atom its own RGB and radius.
            // Assign in one linear pass instead of one selection per style.
            if(styles)atom.style=styles[index];
          });
          if(!styles)viewer.setStyle({},{});
          // 3Dmol checks index arrays linearly for every atom. Set membership
          // keeps each style pass linear, including for large water boxes.
          for(const {style,members} of groups.values()){
            viewer.setStyle({predicate:atom=>members.has(atom.index)},style);
          }
          model.setClickable({},true,atom=>this.onAtom(this.visibleIndices[atom.index]));
        }
      }
      if(extras)StructureFieldRender.draw(viewer,extras);
      if(options.volume)StructureIsoSurface.draw(viewer,frame,options.volume);
      if(options.volume?.plane){
        const {axis,depth}=options.volume.plane;
        const corners=StructureDensity.planeCorners(frame.cell,axis,depth);
        for(const [i,p] of corners.entries()){
          viewer.addCylinder({start:p,end:corners[(i+1)%4],radius:.016,color:0x0da79a});
        }
      }
      pane.solventShapes=solventLayer.draw(viewer,this.solvent,options.solvent);
      pane.cellLines=[];
      if(options.cell&&frame.cell)this.drawCell(pane,vertices,options.cellStyle);
      for (const bond of hydrogenBonds) {
        if(hydrogenBonds.length>180){
          const pos=([x,y,z])=>({x,y,z});
          viewer.addLine({start:pos(bond.start),end:pos(bond.end),dashed:true,dashLength:.15,gapLength:.12,color:0x3699ae});
          continue;
        }
        const length = Math.hypot(...bond.end.map((x,i)=>x-bond.start[i]));
        const steps = Math.max(2, Math.ceil(length / 0.16));
        for(let i=0;i<steps;i+=2) {
          const p=t=>Object.fromEntries(["x","y","z"].map((axis,j)=>[axis,bond.start[j]+(bond.end[j]-bond.start[j])*t/steps]));
          viewer.addCylinder({start:p(i),end:p(Math.min(i+1,steps)),radius:0.035,color:0x3699ae,fromCap:1,toCap:1});
        }
      }
      pane.atomLabels=[];
      this.visibleIndices.forEach(i=>{
        if(!rules[i].labels)return;
        const atom=frame.atoms[i],rule=rules[i];
        const radius=rule.markerRadius??(rule.style==='stick'?.19:StructureAppearance.radius(atom.elem)*(rule.scale??options.scale)*(rule.style==='ballstick'?.45:1));
        // Rasterize above device resolution, then shrink the sprite to keep
        // the same screen size. A 13px texture was enlarged on Retina screens.
        const sampling=Math.max(3,Math.ceil(globalThis.devicePixelRatio||1));
        const fontSize=14*(options.labelScale||1);
        const label=viewer.addLabel(String(i+1),{position:atom,font:'Arial',fontSize:Math.round(fontSize*sampling),bold:true,fontColor:'#000000',fontOpacity:1,borderThickness:0,padding:4*sampling,showBackground:false,inFront:false,alignment:'center'},undefined,true);
        label.sprite.scale.set(1/sampling,1/sampling,1);
        pane.atomLabels.push({atom,radius,label,sampling,fontSize,textWidth:label.context.measureText(String(i+1)).width/sampling});
      });
      this.prepareSelection(pane,frame,options,selected);
      pane.ready = true;
      pane.wrapped = wrapped;
      if (reset || initialize) this.orient(pane, pane.preset);
      // Folding periodic images moves the displayed bounds, so the old
      // rotation center can lie far outside the cell. Refit once per toggle.
      else if (wrapChanged||repeatChanged||refit) this.fit(pane);
      else if(this.follow){
        const view=cameraView(viewer);
        view.splice(0,3,-this.follow.x,-this.follow.y,-this.follow.z);
        viewer.setView(view);
      }
      // render() keeps the current camera. Calling setView() on every
      // unchanged frame would draw the cleared viewport before the atoms.
      pane.drawingSelection=false;pane.markerView=null;
      if (!pane.element.hidden) { viewer.render(); this.drawSelection(pane); }
    }
  }
}
if (typeof module !== "undefined" && module.exports) module.exports = {projectToView, viewQuaternions, StructureViews, labelScreenScale, axisShortcut};
