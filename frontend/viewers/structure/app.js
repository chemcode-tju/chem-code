"use strict";
const $ = id => document.getElementById(id);
let doc,frameIndex=0,frameData,views,originalPick=null;
let selection=[],timer=null,readGeneration=0,openGeneration=0;
let displayState=new StructureSelection.DisplayState();
let streamComplete=true;
let drift=null,paintTicket=0,selectionTicket=0,snapshotTicket=0,snapshotData=null;
let activeRecord=null,navigationTarget=null,navigationTask=null;
let playbackGeneration=0,framePress=null;
let timelineSeek=null,viewVisible=true,resumeWhenVisible=false,tickLayout='';
let inspector,analysis;
let ionScope=null;
const repeatControl=StructureRepeat.controls($("cell-repeat"),applyRepeat);
function applyRepeat(counts) {
  views.changeRepeat(counts);
  // A wider water grid may switch between a contour and individual atoms.
  repeatControl.setVisible(views.visibleIndices.length);
  sceneControls.sync(frameData,views.solvent);
}
const sceneControls=StructureSceneControls.create($,patch=>views?.changeMaterials(patch),()=>{
  if(savedAtomicControls)syncProteinControls();
  scheduleRender();
});
let playback = {fps:60, speed:1, step:1, loop:true};
function afterPaint(callback) { requestAnimationFrame(() => setTimeout(callback, 0)); }
function scheduleRender(reset = false) { const ticket=++paintTicket; afterPaint(() => { if(ticket===paintTicket)render(reset); }); }
function clearFollow() { drift=null;$("drift-enabled").checked=false;$("drift-state").textContent="未启用"; }
const defaultAtoms={style:"sphere",palette:"jmol",scale:1,labels:false};
const atomDefaults={...defaultAtoms};
let savedAtomicControls=null;
function syncProteinControls() {
  const active=!!savedAtomicControls;
  $("palette").parentElement.hidden=active&&!selection.length&&$("protein-color").value!=="element";
  $("protein-key").hidden=!active||$("protein-color").value!=="structure";
  const skeleton=StructureProtein.cartoons.has(atomDefaults.style);
  $("protein-sidechains").parentElement.hidden=!skeleton;
  const detail=selection.length||analysis?.near||$("protein-sidechains").checked||
    (savedAtomicControls?.hasWater&&$("solvent-mode").value==="atoms")||($("protein-ligands").checked&&savedAtomicControls?.ligandHydrogen);
  $("protein-hydrogens").parentElement.hidden=!savedAtomicControls?.hasHydrogen||(skeleton&&!detail);
}
function setupProtein(frame) {
  const protein=frame?.protein;
  if(!protein&&!savedAtomicControls)return;
  $("protein-controls").hidden=$("protein-styles").hidden=$("protein-summary").hidden=!protein;
  if(!protein) {
    atomDefaults.style=savedAtomicControls.style;atomDefaults.labels=savedAtomicControls.labels;
    for(const id of ["cell","wrap","hbonds"]) {
      $(id).checked=savedAtomicControls[id];$(id).disabled=false;
    }
    savedAtomicControls=null;
  } else {
    savedAtomicControls={style:atomDefaults.style,labels:atomDefaults.labels,hasHydrogen:protein.hasHydrogen,hasWater:protein.hasWater,
      ligandHydrogen:protein.hasHydrogen&&frame.atoms.some(a=>a.kind==='ligand'&&StructureProteinBonds.hydrogen(a.elem))};
    atomDefaults.labels=false;
    for(const id of ["cell","wrap","hbonds"]){
      savedAtomicControls[id]=$(id).checked;$(id).checked=false;
    }
    $("cell").disabled=$("wrap").disabled=!frame.cell;
    const chains=[...protein.chains.values()];
    const count=chains.reduce((n,c)=>n+c.count,0);
    $("protein-summary").textContent=protein.unknownChains?count+" 个残基 · 未标链":chains.length+" 条链 · "+count+" 个残基"+(!protein.md&&doc.count>1?" · "+doc.count+" 个模型":"");
    atomDefaults.style=protein.defaultStyle;
    $("protein-color").value=protein.unknownChains?"sequence":chains.length===1?"structure":"chain";
    const chain=$("protein-chain");
    chain.replaceChildren(chain.options[0],...chains.map(c=>{
      const option=new Option([c.name||"未命名链",c.polymer,c.count].filter(Boolean).join(" · "),String(c.index));
      option.dataset.chain=c.name;
      return option;
    }));
    chain.selectedIndex=0;chain.parentElement.hidden=chains.length===1;
    for(const [i,color] of Object.values(StructureProtein.secondary).entries())
      $("protein-key").children[i].style.setProperty("--key-color","#"+color.toString(16).padStart(6,"0"));
    $("protein-ligands").parentElement.hidden=!protein.hasLigand;
    $("protein-ligands").checked=true;
    $("protein-sidechains").checked=$("protein-hydrogens").checked=false;
  }
  syncProteinControls();
  $("style").value=atomDefaults.style;
}
function proteinSettings() {
  if(!frameData?.protein)return null;
  return Object.freeze({chain:$("protein-chain").selectedOptions[0]?.dataset.chain??null,
    color:$("protein-color").value,sidechains:$("protein-sidechains").checked,
    ligands:$("protein-ligands").checked,water:$("solvent-mode").value!=="hidden",
    hydrogens:$("protein-hydrogens").checked});
}
function sceneSettings() {
  return StructureScene.settings(frameData,{...atomDefaults,...analysis?.settings(),light:$("lighting").value,
    water:$("ion-enabled").checked?{cutoff:Number($("ion-cutoff").value),only:$("ion-only").checked,scope:ionScope}:null,
    protein:proteinSettings(),cell:$("cell").checked,repeat:repeatControl.value,
    cellStyle:sceneControls.cellStyle(),solvent:sceneControls.solvent(),
    hbonds:$("hbonds").checked,wrap:$("wrap").checked,drift,display:displayState});
}
function gridProgress(generation) {
  return ratio=>{
    if(generation!==openGeneration)throw Error('结构文件已关闭');
    $("status").hidden=false;$("status").classList.add("loading-grid");
    $("status").textContent="正在读取体数据 · "+Math.round(100*ratio)+"%";
  };
}
function showImportNote(text) {
  const fragments=document.createDocumentFragment();
  for(const [i,part] of text.split(/ · |；(?=部分元素|未提供 units)/).entries()) {
    if(i)fragments.append(' · ');
    const span=document.createElement('span');
    span.textContent=part;
    fragments.append(span);
  }
  $("import-note").replaceChildren(fragments);
}
function status(text, error = false) { $("status").classList.remove("loading-grid"); $("status").textContent = error ? text : ""; $("status").hidden = !error; }
function displayPlayback(playing) {
  const button = $("play"), label = playing ? "暂停轨迹" : "播放轨迹";
  button.querySelector("use").setAttribute("href", "/assets/design/ui-icons.svg#i-" + (playing ? "pause" : "play"));
  button.setAttribute("aria-label", label);
  button.title = label;
}
function stop() {
  if(framePress){
    clearTimeout(framePress.delay);framePress=null;
    $("speed-label").textContent=playback.speed+"×";
  }
  ++playbackGeneration;
  cancelAnimationFrame(timer);timer=null;timelineSeek=null;resumeWhenVisible=false;
  doc?.setPlayback?.(frameIndex,false);displayPlayback(false);
}
function setTrajectoryExpanded(expanded) {
  const button = $("trajectory-toggle"), label = expanded ? "收起轨迹工具" : "展开轨迹工具";
  $("bottom-toolbar").classList.toggle("trajectory-collapsed", !expanded);
  button.setAttribute("aria-expanded", String(expanded));
  button.setAttribute("aria-label", label); button.title = label;
  if (!expanded) for (const id of ["playback-menu", "viewport-menu", "mode-menu"]) $(id).open = false;
  // Folding only changes chrome: the active frame and playback loop stay intact.
  views?.resizeToLayout();
  updateTimeline();
}
$("trajectory-toggle").onclick = () => setTrajectoryExpanded($("trajectory-toggle").getAttribute("aria-expanded") !== "true");
function updateTimeline() {
  if (!doc) return;
  $("timeline").max = doc.count - 1; if(!timelineSeek)$("timeline").value = frameIndex; $("timeline").disabled = doc.count < 2;
  $("frame-number").max = doc.count;
  if(!timelineSeek?.finishing&&document.activeElement!==$("frame-number"))$("frame-number").value = frameIndex + 1;
  const slider=$("timeline");
  const fraction=doc.count>1 ? Number(slider.value)/(doc.count-1) : 0;
  slider.style?.setProperty("--played", (fraction*100)+"%");
  // Playback can stop on a scan error before the final frame count is known.
  const tailHint=!doc.complete?'':doc.source?.incompleteGzip?
    'gzip 数据尚未写完或已截断，仅显示完整帧。请重新打开以读取新增帧。':
    doc.source?.incompleteTail?'末帧数据不完整，仅计入本次打开时的完整帧。':'';
  const total = String(doc.count) + (!doc.complete ? "+" : tailHint ? "*" : "");
  const countChanged=$("frame-total").textContent!==total;
  if(countChanged){
    $("frame-total").textContent=total;
    $("frame-total").title=tailHint;
    $("trajectory-warning").hidden=!tailHint;
    $("trajectory-warning").textContent=tailHint;
    $("frame-number").style?.setProperty("--frame-width",Math.max(3,String(doc.count).length)+"ch");
  }
  const single = streamComplete && doc.count === 1;
  $("trajectory-tools").classList.toggle("single-frame", single);
  $("frame-number").readOnly = single;
  $("first").disabled = $("previous").disabled = frameIndex === 0;
  $("next").disabled = $("last").disabled = frameIndex === doc.count - 1;
  $("play").disabled = !doc.count || single;
  $("animation-export").disabled = doc.count<2;
  if (!single&&countChanged)updateTicks();
}
function updateTicks() {
  const width=$("ticks").clientWidth;
  if(!doc||!width)return;
  const key=doc.count+'-'+width;
  if(tickLayout===key)return;tickLayout=key;
  const marks=StructureControls.timelineTicks(doc.count,width,()=>0);
  $("ticks").replaceChildren(...marks.slice(1,-1).map(({tickX})=>{
    const mark=document.createElement('span');mark.style.left=tickX+'px';return mark;
  }));
}
function render(reset = false, strict = false, refreshControls = true) {
  if (!doc) return;
  try {
    if(!activeRecord)return;
    frameData = activeRecord.frame;
    if (!views) views = new StructureViews($("viewports"), chooseAtom, chooseBox);
    selection = selection.filter(i => i < frameData.atoms.length);
    repeatControl.sync(frameData);
    const scene=StructureScene.build(frameData,sceneSettings());
    views.renderScene(scene,selection,reset);
    repeatControl.setVisible(views.visibleIndices.length);
    sceneControls.sync(frameData,views.solvent);
    analysis?.rendered();
    const ions=scene.options.ions;
    $("ion-summary").hidden=!ions;
    if(ions)for(const kind of ["plus","minus","shared"]){
      const counter=$("ion-"+kind),text=String(ions.counts[kind]);
      if(counter.textContent!==text)counter.textContent=text;
    }
    updateTimeline();
    if (!$("source-panel").hidden) $("source").value = doc.source?.original??activeRecord.text;
    $("source-title").textContent = doc.source?.original ? "文件源码" :
      doc.source?.modelCoordinates ? `第 ${frameIndex + 1} 个模型的坐标` :
      doc.vaspPreview ? `第 ${frameIndex + 1} 帧 VASP 源码` : doc.xyz ? `第 ${frameIndex + 1} 帧源码` : "VASP 文件源码";
    updateSelection(refreshControls);
    inspector?.update(frameData,frameIndex,selection,false,ions);
  } catch (error) { stop(); status(error.message, true); if(strict)throw error; }
}
function describeSelection(atoms,indices) {
  const count=indices.length,panel=$("atom-panel");
  panel.hidden=!count;
  if(!count)return;
  const single=count===1,group=count>4;
  const title=$("atom-title"),measurement=$("measurement"),list=$("atom-list");
  const first=atoms[indices[0]];
  const identity=a=>a.kind?[a.chain,a.residue+a.resid,a.name].filter(Boolean).join(" · "):null;
  title.textContent=single?identity(first)||`${first.elem} #${indices[0]+1}`:group?`已选 ${count}`:'';
  const pbc=views.scene?.options.measurePbc;
  measurement.textContent=single||group?'':StructureSelection.measure(frameData.atoms,indices,StructureFields.image(frameData,pbc));
  measurement.title=pbc?'按最近周期镜像测量':'按原始坐标测量';
  if(single){
    if(panel.dataset.kind!=='atom'){
      list.replaceChildren(...['X','Y','Z'].map(axis=>{
        const pair=document.createElement('span'),label=document.createElement('b');
        label.textContent=axis;
        pair.append(label,document.createTextNode(''));return pair;
      }),document.createTextNode('Å'));
    }
    ['x','y','z'].forEach((axis,i)=>{list.children[i].lastChild.data=(first[axis]+(frameData.origin?.[i]??0)).toFixed(4);});
  }else{
    list.textContent=group?StructureSelection.formula(atoms,indices):
      indices.map(i=>identity(atoms[i])||`${atoms[i].elem} #${i+1}`).join('  →  ');
  }
  panel.dataset.kind=single?'atom':group?'group':'measure';
}
function updateSelection(refreshControls = true) {
  if(!frameData)return;
  $("ion-scope").disabled=!ionScope&&!selection.some(i=>frameData.atoms[i]?.elem==='O');
  const atoms=views?.scene?.frame.atoms||frameData.atoms;
  describeSelection(atoms,selection);
  analysis?.selectionInfo();
  $("clear-selection").disabled=!selection.length;
  if(refreshControls && $("view-menu").open)syncDisplayControls();
}
function selectionChanged() {
  stop();
  updateSelection();
  inspector?.update(frameData,frameIndex,selection,true);
  const ticket=++selectionTicket;
  afterPaint(()=>{if(ticket===selectionTicket)views?.updateSelection(selection);});
}
function chooseAtom(index, shortcut = false) {
  if(!shortcut&&views?.mode!=="select")return;
  selection=StructureContext.toggle(frameData,selection,[index],$("select-unit").value);selectionChanged();
}
function chooseBox(indices) {
  if(!indices.length)return;
  selection=StructureContext.toggle(frameData,selection,indices,$("select-unit").value);selectionChanged();
}
function resetDisplayState() {
  displayState = new StructureSelection.DisplayState(); selection = []; ++selectionTicket;
  $("atom-panel").hidden = true;
}
// Form values reflect the current target. Never use a selection's values as scene defaults.
const atomFields = {style:"style",palette:"palette","radius-scale":"scale",labels:"labels","atom-visible":"visible"};
function syncDisplayControls(){
  const local=selection.length>0;
  $("display-scope").textContent=local?"选中原子 · "+selection.length:"全部原子";
  $("scope-clear").hidden=!local;
  $("atom-visible").parentElement.hidden=!local;
  $("selection-color").parentElement.hidden=!local;
  if(local){
    const color=displayState.valueFor(frameData,selection,atomDefaults,'color');
    if(Number.isInteger(color))$("selection-color").value='#'+color.toString(16).padStart(6,'0');
  }
  $("show-elements").hidden=local||!frameData;
  $("element-list").hidden=local||!frameData;
  for(const [id,field] of Object.entries(atomFields)){
    if(!local&&field==="visible")continue;
    const value=displayState.valueFor(frameData,selection,atomDefaults,field);
    const control=$(id);
    if(control.type==="checkbox"){
      control.indeterminate=value==="mixed";
      control.checked=value===true;
    }else{
      if(field==='scale'&&control.options){
        const custom=control.querySelector('option[data-custom]');
        if(custom&&custom.value!==String(value))custom.remove();
        if(Number.isFinite(value)&&![...control.options].some(o=>o.value===String(value))){
          const option=new Option(Number((value*100).toPrecision(5))+'%',String(value));
          option.dataset.custom='';control.append(option);
        }
      }
      control.value=String(value);
    }
  }
  if(savedAtomicControls)syncProteinControls();
  if(!local&&frameData)populateElements();
}
function populateElements(){
  // Aggregate in a single pass only while the menu is open.
  const elements=new Map();
  for(const [i,atom] of frameData.atoms.entries()){
    if(atom.virtual)continue;
    const visible=displayState.overrides.get(i)?.visible??!displayState.hiddenElements.has(atom.elem);
    elements.set(atom.elem,(elements.get(atom.elem)||0)|(visible?1:2));
  }
  const list=$("element-list");
  $("show-elements").disabled=![...elements.values()].some(mask=>mask&2);
  const names=[...elements.keys()].sort();
  if(list.dataset.elements!==names.join(" ")){
    list.dataset.elements=names.join(" ");
    list.replaceChildren(...names.map(elem=>{
      const button=document.createElement('button');
      button.type='button';button.dataset.noI18n='';button.textContent=elem;
      button.onclick=()=>{
        displayState.setElement(frameData,elem,button.getAttribute('aria-pressed')!=='true');
        syncDisplayControls();scheduleRender();
      };
      return button;
    }));
  }
  for(const button of list.children){
    const mask=elements.get(button.textContent);
    button.setAttribute('aria-pressed',mask===3?'mixed':String(mask===1));
  }
}
$("clear-selection").onclick=$("scope-clear").onclick=()=>{selection=[];selectionChanged();};
$("show-elements").onclick=()=>{displayState.showAll();syncDisplayControls();scheduleRender();};
for(const [id,field] of Object.entries(atomFields)){
  const control=$(id);
  control.onchange=()=>{
    const value=control.type==="checkbox"?control.checked:field==="scale"?Number(control.value):control.value;
    if(value==="mixed"||(field==="scale"&&!Number.isFinite(value)))return;
    if(selection.length){
      displayState.apply(frameData,selection,{[field]:value,...(field==='palette'?{color:null}:{})});
    }else if(field!=="visible"){
      atomDefaults[field]=value;
      // An all-atoms edit replaces only this field, preserving other overrides.
      displayState.clearField(field);
      if(field==="palette")displayState.clearField("color");
    }
    syncDisplayControls();scheduleRender();
  };
}
$("selection-color").onchange=event=>{
  if(!frameData||!selection.length)return;
  displayState.apply(frameData,selection,{color:parseInt(event.target.value.slice(1),16)});
  scheduleRender();
};
$("reset-display").onclick=()=>{
  if(selection.length)displayState.reset(frameData,selection);
  else {
    displayState=new StructureSelection.DisplayState();
    Object.assign(atomDefaults,defaultAtoms);
    if(savedAtomicControls)atomDefaults.style=frameData.protein.defaultStyle;
  }
  syncDisplayControls();scheduleRender();
};
async function go(index, playbackRun = null, ticket = ++latestNavigation) {
  if(!doc)return;
  navigationTarget={index:Math.max(0,Math.min(doc.count-1,Number(index)||0)), playbackRun, ticket};
  go.target=navigationTarget.index;
  if(navigationTask)return navigationTask;
  const currentDoc=doc,generation=readGeneration;
  navigationTask=(async()=>{
    try {
      while(navigationTarget!==null&&doc===currentDoc&&generation===readGeneration) {
        const {index:target,playbackRun:run,ticket:request}=navigationTarget;navigationTarget=null;
        let record;
        try { record=await currentDoc.get(target); }
        catch(error) {
          // A newer scrub or step lookup supersedes this read, including its failure.
          if(request!==latestNavigation || (run!==null&&run!==playbackGeneration))continue;
          throw error;
        }
        if(doc!==currentDoc||generation!==readGeneration)return;
        if(request!==latestNavigation || (run!==null&&run!==playbackGeneration))continue;
        if(target === frameIndex)continue;
        // Coordinates change every frame. Rebuild the open display menu only if its targets change.
        const nextAtoms=record.frame.atoms;
        const refreshControls=$("view-menu").open && (frameData.atoms.length!==nextAtoms.length ||
          frameData.atoms.some((a,i)=>a.elem!==nextAtoms[i].elem || a.id!==nextAtoms[i].id));
        selection=StructureSelection.remap(frameData,record.frame,selection);

        displayState.transition(frameData,record.frame);
        activeRecord=record;frameData=record.frame;frameIndex=target;status("");
        let driftStopped=false;
        if(drift&&StructureSelection.remap(drift.referenceFrame,frameData,drift.indices).length!==drift.indices.length){clearFollow();driftStopped=true;}
        render(false,false,refreshControls);
        window.dispatchEvent(new CustomEvent('structure-frame-change',{detail:{generation,frameIndex,frameCount:doc.count,ionicStep:doc.source.ionicSteps?.[frameIndex] ?? null,simulationStep:doc.source.simulationSteps?.[frameIndex] ?? null}}));
        if(driftStopped)status('当前帧的原子无法与参考帧对应，已停用质心校正',true);
      }
    }catch(error){if(doc===currentDoc){stop();status(error.message,true);}}
    finally{if(generation===readGeneration)navigationTask=null;}
  })();
  return navigationTask;
}
function setExportAvailable(available) {
  $("snapshot").disabled=!available;
  const trigger=$("export-menu").querySelector("summary");
  trigger.setAttribute("aria-disabled",String(!available));trigger.tabIndex=available?0:-1;
  if(!available)$("export-menu").open=false;
}
$("export-menu").querySelector("summary").addEventListener("click",event=>{if($("snapshot").disabled)event.preventDefault();});
function discardDocument() {
  $("snapshot-dialog").close();
  clearSnapshot();
  $("source").value='';
  $("structure-dialog")?.close();
  $("animation-dialog")?.close();
  ++paintTicket;
  globalThis.StructureDownloads?.cancel();
  originalPick=null;
  setExportAvailable(false);
  repeatControl.sync(null);
  StructureSolvent.clear();
  ionScope=null;
  $("ion-enabled").checked=$("ion-only").checked=false;
  $("ion-controls").hidden=$("ion-summary").hidden=$("ion-options").hidden=true;
  $("ion-scope").textContent="限定到所选氧";
  setupProtein(null);
  doc?.dispose(); doc=null; activeRecord=null; navigationTarget=null; navigationTask=null;
  document.body.classList.remove("has-structure");
  $("drift-settings").disabled = true;
  inspector?.clear();
}
function showDocument(store,target,record) {
  doc=store;store.setActive?.(viewVisible);
  activeRecord=record;
  const elements=new Set(record.frame.atoms.map(atom=>atom.elem));
  sceneControls.setup(record.frame,elements);
  setupProtein(record.frame);
  analysis.setup(store,record.frame);
  $("ion-controls").hidden=!!record.frame.protein||!elements.has("O")||!(elements.has("H")||elements.has("D")||elements.has("T"));
  document.body.classList.add("has-structure");$("drift-settings").disabled=false;
  frameIndex=target;streamComplete=store.complete;render(true,true);status('');player.show();
  setExportAvailable(true);
  if(record.frame.volume){analysis.open('volume');views.setOrientation('perspective');}
  // Render the first frame before starting any background index batch.
  afterPaint(()=>store.scan(()=>{if(doc===store){streamComplete=store.complete;updateTimeline();analysis.indexing();}})
    .catch(error=>{if(doc===store){stop();streamComplete=true;updateTimeline();status(`加载停止：${error.message}（保留已加载的 ${store.count} 帧）`,true);}}));
}
function beginTimelineSeek() {
  if(timelineSeek)return;
  const playing=timer!==null;stop();
  timelineSeek={playing,document:doc,generation:readGeneration};doc?.setPlayback?.(frameIndex,true);displayPlayback(playing);
}
async function finishTimelineSeek(target=$("timeline").value) {
  const seek=timelineSeek;if(!seek||seek.finishing)return;
  seek.finishing=true;
  await go(target);
  if(timelineSeek!==seek||seek.document!==doc||seek.generation!==readGeneration)return;
  timelineSeek=null;updateTimeline();
  if(timer!==null)return;
  if(seek.playing&&viewVisible)startPlayback(false);else {doc?.setPlayback?.(frameIndex,false);displayPlayback(false);}
}
$("timeline").addEventListener("pointerdown",beginTimelineSeek);
$("timeline").addEventListener("input",e=>{beginTimelineSeek();go(e.target.value);});
for(const event of ["change","blur"])$("timeline").addEventListener(event,()=>finishTimelineSeek());
for(const event of ["pointerup","pointercancel"])window.addEventListener(event,()=>finishTimelineSeek());
function seekFrameNumber(input) {
  if(!doc||!/^\d+$/.test(input.value)){
    input.value=frameIndex+1;
    return;
  }
  input.value=Math.max(1,Math.min(doc.count,Number(input.value)));
  beginTimelineSeek();
  return finishTimelineSeek(Number(input.value)-1);
}
$("frame-number").addEventListener("change", e => seekFrameNumber(e.target));
$("frame-number").addEventListener("keydown", e => {
  if(e.isComposing)return;
  if(e.key==="Escape"){
    e.preventDefault();e.target.value=frameIndex+1;e.target.blur();return;
  }
  if(e.key!=="Enter")return;
  e.preventDefault();
  const seek=seekFrameNumber(e.target);
  e.target.blur();
  return seek;
});
function singleStep(direction){
  if(!doc)return;
  const base=navigationTask?go.target:frameIndex;
  stop();go(base+direction);
}
function beginFramePress(direction,source){
  if(!viewVisible||!doc||doc.count<2||framePress||timelineSeek)return;
  const resume=timer!==null;
  stop();
  const press=framePress={direction,source,resume,held:false};
  press.delay=setTimeout(()=>{
    if(framePress!==press)return;
    press.held=true;
    $("speed-label").textContent=direction<0?"−2×":"2×";
    startPlayback(false,direction);
  },300);
}
function endFramePress(source,cancel=false){
  if(!framePress||source!==framePress.source)return;
  const {direction,held,resume}=framePress;
  stop();
  if(!held&&!cancel)singleStep(direction);
  else if(resume&&viewVisible)startPlayback(false);
}
for(const [id,direction] of [["previous",-1],["next",1]]){
  const button=$(id);
  button.addEventListener("pointerdown",event=>{
    if(event.button!==0||!event.isPrimary||button.disabled)return;
    button.setPointerCapture(event.pointerId);
    beginFramePress(direction,event.pointerId);
  });
  button.addEventListener("pointerup",e=>endFramePress(e.pointerId));
  for(const type of ["pointercancel","lostpointercapture"])button.addEventListener(type,e=>endFramePress(e.pointerId,true));
  // Keyboard activation and assistive clicks have no pointer sequence.
  button.onclick=event=>{if(!event.detail)singleStep(direction);};
}
function transportKey(code,down){
  if(!down){endFramePress(code);return;}
  if(!doc||!viewVisible||document.querySelector("dialog[open],.header-menu[open],.bottom-menu[open],#chem-choice-menu"))return;
  if(code==="KeyW"){
    if(frameData?.cell&&!$("wrap").disabled)$("wrap").click();
  }else if(code==="Space")$("play").click();
  else if(code==="ArrowLeft"||code==="ArrowRight"){
    beginFramePress(code==="ArrowLeft"?-1:1,code);
    player.show();
  }
}
window.addEventListener("keyup",event=>endFramePress(event.code));
window.addEventListener("blur",()=>{if(framePress)endFramePress(framePress.source,true);});
document.addEventListener("visibilitychange",()=>{if(document.hidden&&framePress)endFramePress(framePress.source,true);});
function setEmbedVisible(visible) {
  if (visible === viewVisible) return;
  viewVisible = visible;
  doc?.setActive?.(visible);
  if (!visible && framePress) endFramePress(framePress.source,true);
  if (!visible && timer !== null) {
    stop();
    resumeWhenVisible = true;
  } else if (visible && resumeWhenVisible) {
    resumeWhenVisible = false;
    startPlayback(false);
  }
}
function startPlayback(restart=true,shuttle=0) {
  if (timer!==null||!viewVisible||!doc || (streamComplete && doc.count < 2)) return;
  const run=++playbackGeneration;
  let restartPending=restart && frameIndex===doc.count-1 && streamComplete;
  let nextAt=performance.now();
  function timing() {
    const framesPerSecond=playback.fps*(shuttle?2:playback.speed);
    if(shuttle)return {stride:shuttle*2,interval:1000/playback.fps};
    // Higher speeds sample farther along the trajectory at each paint rather
    // than asking the display to present several frames in one refresh.
    const sample=playback.speed>1 ? Math.ceil(framesPerSecond / Math.max(60,playback.fps)) : 1;
    return {stride:playback.step*sample, interval:1000*sample/framesPerSecond};
  }
  displayPlayback(true);
  const initialStride=timing().stride;
  doc.prefetch?.(restartPending ? -initialStride : frameIndex, initialStride);
  const tick=async now=>{
    if(timer===null||run!==playbackGeneration)return;
    const {stride,interval}=timing();
    if(now >= nextAt - 0.5) {
      let target=restartPending ? 0 : frameIndex + stride;
      restartPending=false;
      if(shuttle)target=Math.max(0,Math.min(target,doc.count-1));
      else if(target>=doc.count){
        if(!streamComplete) target=frameIndex;
        else if(!playback.loop) target=doc.count - 1;
        else target%=doc.count;
      }
      if(target!==frameIndex) await go(target,run);
      if(timer===null||run!==playbackGeneration)return;
      if(streamComplete && (doc.count<2 || (!shuttle && !playback.loop && frameIndex===doc.count-1))){stop();return;}
      // Retain the requested cadence without catching up after a read stall.
      nextAt=Math.max(nextAt + interval,performance.now());
    }
    const following=!shuttle && streamComplete && playback.loop && frameIndex + stride >= doc.count
      ? (frameIndex + stride) % doc.count : frameIndex + stride;
    doc.prefetch?.(following - stride,stride);
    timer=requestAnimationFrame(tick);
  };
  timer=requestAnimationFrame(tick);
}
$("play").onclick=()=>{if(timer!==null||timelineSeek?.playing)return stop();startPlayback();};
function updatePlaybackSettings(){
  const fps=Number($("animation-fps").value),step=Number($("playback-step").value),speed=Number($("playback-speed").value);
  if(!Number.isInteger(fps)||fps<1||fps>120||!Number.isInteger(step)||step<1||step>10000||!Number.isFinite(speed)||speed<=0)return;
  playback={fps,speed,step,loop:$("playback-loop").checked};
  $("speed-label").textContent=speed+"×";
}
for(const id of ['animation-fps','playback-speed','playback-step','playback-loop'])$(id).addEventListener('input',updatePlaybackSettings);
$("reset").onclick = () => views?.fit();
$("view-reset").onclick = () => views?.fit();
$("orientation").onchange = event => views?.setOrientation(event.target.value);
$("layout").onchange = event => views?.setLayout(event.target.value);
$("expand").onclick = () => views?.toggleExpand();
for (const mode of ["rotate", "pan", "zoom", "select"]) $(mode).onclick = () => views?.setMode(mode);
$("first").onclick = () => { stop(); go(0); };
$("last").onclick = () => { stop(); if (doc) go(doc.count - 1); };
// Display changes repaint the current scene without altering playback intent.
// The existing playback loop reads these same settings for subsequent frames.
$("lighting").onchange = () => views?.changeLighting($("lighting").value);
for (const id of ["cell", "hbonds", "wrap", "protein-chain",
  "protein-color", "protein-ligands", "protein-sidechains", "protein-hydrogens"]) {
  $(id).onchange=()=>{
    status("");
    if(savedAtomicControls)syncProteinControls();
    if(id==="wrap"&&$("wrap").checked)$("protein-whole").checked=false;
    if(id==="protein-chain"){
      selection=[];render();
      for(const pane of views.panes)views.fit(pane);
    }else scheduleRender();
  };
}
function openPanel(panel) { if(!panel.open)panel.show(); }
StructureControls.draggable($('drift-dialog'));
new ResizeObserver(updateTicks).observe($("ticks"));
inspector=new StructureInspector.Panel(()=>views?.resizeToLayout(),async(index,locate,target)=>{
  if(locate){
    const source=doc;
    stop();
    // The table refreshes less often than the canvas. Locate the displayed row.
    if(target!==frameIndex||navigationTask)await go(target);
    if(source!==doc||target!==frameIndex)return;
    const atom=views.scene.frame.atoms[index],viewer=views.panes[views.active].viewer;
    const view=viewer.getView();
    view.splice(0,3,-atom.x,-atom.y,-atom.z);view[8]=view[9]=0;
    viewer.setView(view);viewer.render();
  }
  selection=locate?[index]:StructureContext.expand(frameData,[index],$("select-unit").value);selectionChanged();
});
analysis=inspector.analysis=new StructureAnalysis.Panel(inspector,{
  get frame(){return frameData;},get index(){return frameIndex;},get views(){return views;},
  get selection(){return selection;},select(ids,rebuild=false){
    selection=ids;
    if(!rebuild){selectionChanged();return;}
    stop();selectionTicket++;render();
    inspector.update(frameData,frameIndex,selection,true);
  },
  go,stop,render,status,scheduleRender
});
for(const [kind,color] of Object.entries(StructureWaterIons.colors)){
  $("ion-"+kind).parentElement.style.setProperty("--mark","#"+color.toString(16).padStart(6,"0"));
}
$("ion-summary").onclick=()=>{
  inspector.tab="ions";inspector.page=0;inspector.open(true);
};
$("ion-enabled").onchange=()=>{
  $("ion-options").hidden=!$("ion-enabled").checked;
  render();
};
$("ion-only").onchange=()=>render();
$("ion-cutoff").onchange=event=>{
  const value=event.target.valueAsNumber;
  event.target.value=Number.isFinite(value)?Math.max(1,Math.min(value,2)):1.35;
  render();
};
$("ion-scope").onclick=()=>{
  ionScope=ionScope?null:{frame:frameData,indices:selection.filter(i=>frameData.atoms[i]?.elem==='O')};
  $("ion-scope").textContent=ionScope?"恢复全部氧":"限定到所选氧";
  render();
};
$("drift-settings").onclick=()=>{
  $("drift-reference").max=doc?.count||1;
  syncDriftScope();
  openPanel($("drift-dialog"));
};
function syncDriftScope(){
  const specified=$("drift-source").value==='indices';
  $("drift-atoms").parentElement.hidden=!specified;
  $("drift-use-selection").hidden=!specified;
}
$("drift-source").onchange=syncDriftScope;
$("drift-close").onclick=()=>$("drift-dialog").close();
$("drift-use-selection").onclick=()=>{
  $("drift-atoms").value=selection.map(i=>i+1).join(', ');
  $("drift-source").value='indices';
};
$("drift-apply").onclick=async()=>{
  if(!doc)return;
  if(!$("drift-enabled").checked){clearFollow();$("drift-error").textContent='';render();return;}
  $("drift-apply").disabled=true;
  try {
    const reference=StructureControls.referenceIndex($("drift-reference").value,doc.count);
    const currentDoc=doc,generation=readGeneration,currentFrame=frameData;
    const currentIndices=$("drift-source").value==='all'?currentFrame.atoms.map((_,i)=>i):StructureControls.atomIndices($("drift-atoms").value,currentFrame.atoms.length);
    const referenceFrame=(await currentDoc.get(reference)).frame;
    if(doc!==currentDoc||generation!==readGeneration)return;
    let candidate=null;
    if($("drift-enabled").checked){
      const indices=StructureSelection.remap(currentFrame,referenceFrame,currentIndices);
      if(indices.length!==currentIndices.length)throw Error('所指定原子无法与参考帧对应');
      candidate={reference,referenceFrame,indices};
      StructureGeometry.removeDrift(frameData,referenceFrame,StructureSelection.remap(referenceFrame,frameData,indices),indices);
    }
    drift=candidate;$("drift-error").textContent='';render();
    $("drift-state").textContent=drift?`已应用：${drift.indices.length} 个原子 · 参考帧 ${reference+1}`:'';
    $("drift-state").hidden=!drift;
  }catch(error){$("drift-error").textContent=error.message;}finally{$("drift-apply").disabled=false;}
};
$("source-toggle").onclick = () => {
  stop();
  const panel=$("source-panel");
  panel.hidden=!panel.hidden;
  $("source").value=panel.hidden||!activeRecord?'':doc.source?.original??activeRecord.text;
};
// Request topology explicitly. The selected file fixes the particle order
// and is never inferred from a similarly named file or a matching atom count.
let cancelTopology,openingController;
function chooseTopology(file,options){
  const dialog=$('topology-dialog'),list=$('topology-files'),picker=$('topology-picker');
  const names=options.topologies||[];
  $('topology-trajectory').textContent=file.name;
  $('topology-siblings').hidden=$('topology-open').hidden=!names.length;
  list.replaceChildren(...names.map(name=>new Option(name,name)));
  picker.value='';
  return new Promise((resolve,reject)=>{
    function finish(files){
      cancelTopology=null;
      dialog.oncancel=picker.onchange=null;
      $('topology-local').onclick=$('topology-open').onclick=$('topology-cancel').onclick=null;
      dialog.close();
      if(files?.length)resolve([file,...files]);else reject(Error('未选择轨迹拓扑。'));
    }
    cancelTopology=()=>finish();
    dialog.oncancel=event=>{event.preventDefault();finish();};
    $('topology-cancel').onclick=cancelTopology;
    $('topology-local').onclick=()=>picker.click();
    picker.onchange=()=>{if(picker.files.length)finish(Array.from(picker.files));};
    $('topology-open').onclick=()=>{
      if(!names.includes(list.value))return;
      try {finish([options.companion(list.value)]);}
      catch(error){finish();status(error.message,true);}
    };
    dialog.showModal();
  });
}
async function openStructure(files, format = $("import-format").value, selection=null, options={}) {
  if(options.signal?.aborted)return;
  const file = files[0];
  const opening = ++openGeneration;
  openingController?.abort();
  const controller=openingController=new AbortController();
  const abort=()=>controller.abort();
  options.signal?.addEventListener('abort',abort,{once:true});
  let imported, target, record;
  cancelTopology?.();
  controller.signal.addEventListener('abort',()=>{
    cancelTopology?.();
    imported?.store.dispose();
  },{once:true});
  status('');
  try {
    if(files.length===1&&/\.(?:xtc|trr)$/i.test(file.name))files=await chooseTopology(file,options);
    if(opening!==openGeneration||controller.signal.aborted)return;
    imported = await StructureImport.open(files, {format,progress:gridProgress(opening),...options,signal:controller.signal});
    controller.signal.throwIfAborted();
    target = selection ? await resolveStructureSelection(imported.store,selection) : 0;
    record = await imported.store.get(target);
  } catch (error) {
    imported?.store.dispose();
    if (opening !== openGeneration || controller.signal.aborted) return;
    status(error.message,true);
    return {name:file.name,error:error.message};
  } finally {
    options.signal?.removeEventListener('abort',abort);
    if(openingController===controller)openingController=null;
  }
  if (opening !== openGeneration || controller.signal.aborted) { imported.store.dispose(); return; }
  const generation = ++readGeneration;
  stop(); clearFollow(); resetDisplayState(); discardDocument();
  $("drift-dialog").close();
  frameIndex = 0; frameData = null; streamComplete = false;
  if (views) {
    for (const pane of views.panes) {
      if (!pane.ready) continue;
      pane.ready = false;
      pane.sphereFrame = null;
      pane.viewer.removeAllModels(); pane.viewer.removeAllShapes(); pane.viewer.removeAllLabels();
      pane.viewer.render();
    }
  }
  $("atom-title").textContent = $("measurement").textContent = $("atom-list").textContent = "";
  delete $("atom-panel").dataset.kind;
  $("frame-total").textContent = "—"; tickLayout=''; $("timeline").disabled = true;
  $("source-panel").hidden = true; $("source-toggle").hidden = /\.(?:traj|xtc|trr)$/i.test(imported.name);
  $("filename").removeAttribute("data-empty-title");
  $("filename").textContent = imported.name;
  $("filename").title=imported.name;
  originalPick=options.sequence?null:Array.from(files).find(item=>item.name===imported.name)||null;
  try {
    showDocument(imported.store, target, record);
    showImportNote(imported.note||"");
    return {name: imported.name,generation,frameIndex,frameCount:doc.count,ionicStep:doc.source.ionicSteps?.[frameIndex] ?? null,simulationStep:doc.source.simulationSteps?.[frameIndex] ?? null};
  } catch (error) {
    discardDocument();
    status(error.message, true);
    $("import-note").textContent = "";
    return {name: file.name, error: error.message};
  }
}
async function resolveStructureSelection(store,selection) {
  let index;
  if(Number.isSafeInteger(selection?.simulationStep)) {
    index=await store.findSimulationStep(selection.simulationStep,{nearest:true});
  } else if(Number.isSafeInteger(selection?.ionicStep)) {
    if(selection.stride && selection.stride!==1)throw Error('该轨迹不是逐离子步保存，无法确认所选步对应的结构');
    index=await store.findIonicStep(selection.ionicStep);
  } else if(Number.isSafeInteger(selection?.frameIndex)) {
    while(store.count<=selection.frameIndex && !store.complete && !store.disposed)await store.advance();
    index=selection.frameIndex;
  } else throw Error('请选择有效的轨迹帧');
  if(store.disposed)throw Error('结构文件已关闭');
  if(index<0 || index>=store.count)throw Error('所选帧尚未写入轨迹');
  return index;
}
// Step-to-frame lookup may index the entire trajectory. A later user request
// must win even if its lookup completes earlier.
let latestNavigation=0;
async function seekStructure(selection, generation=readGeneration) {
  const currentDoc=doc;
  if(!currentDoc || generation!==readGeneration)throw Error('结构已切换，请重新打开该步骤的轨迹');
  const ticket=++latestNavigation;
  stop();
  const index=await resolveStructureSelection(currentDoc,selection);
  if(doc!==currentDoc || generation!==readGeneration || ticket!==latestNavigation)return;
  await go(index,null,ticket);
  if(doc!==currentDoc || generation!==readGeneration || ticket!==latestNavigation)return;
  if(frameIndex!==index)throw Error('轨迹帧读取未完成，请重试');
  return {frameIndex,frameCount:doc.count,ionicStep:currentDoc.source.ionicSteps?.[frameIndex] ?? null,simulationStep:currentDoc.source.simulationSteps?.[frameIndex] ?? null};
}
$("open-empty").onclick = $("open-file").onclick = () => $("file-picker").click();
$("file-picker").onchange = () => {
  const files = Array.from($("file-picker").files); $("file-picker").value = "";
  if (files.length) openStructure(files);
};
document.addEventListener("dragover", event => event.preventDefault());
document.addEventListener("drop", event => {
  event.preventDefault(); const files = Array.from(event.dataTransfer.files);
  if (files.length) openStructure(files);
});
window.addEventListener("pagehide", () => { ++openGeneration; openingController?.abort(); stop(); discardDocument(); });
function snapshotOptions(){
  return {dpi:Number($("snapshot-dpi").value),format:$("snapshot-format").value,
    transparent:$("snapshot-transparent").checked,crop:$("snapshot-crop").checked,
    legend:!$("snapshot-legend").parentElement.hidden&&$("snapshot-legend").checked};
}
function clearSnapshot(){
  ++snapshotTicket;
  if(snapshotData?.url)URL.revokeObjectURL(snapshotData.url);
  snapshotData=null;
  $("snapshot-preview").removeAttribute('src');
  $("snapshot-preview").hidden=true;
  $("snapshot-save").disabled=true;
  if(!$("snapshot-dialog").open)views?.releaseExport();
}
function refreshSnapshot(){
  clearSnapshot();
  const ticket=snapshotTicket,options=snapshotOptions(),result=$("snapshot-result");
  let scene;
  try {
    scene=views.captureScene();
    const {width,height}=StructureSnapshot.dimensions(views,options.dpi,scene);
    const mib=Math.ceil(width*height*4/1024**2);
    result.textContent=mib>=128?'大图 '+width+'×'+height+'，单个 RGBA 缓冲约 '+mib+' MiB。':'';
  }catch(error){views.releaseExport();result.textContent=error.message;return;}
  afterPaint(async()=>{
    if(ticket!==snapshotTicket||!$("snapshot-dialog").open)return;
    try {
      const image=await StructureSnapshot.capture(views,options,scene);
      if(ticket!==snapshotTicket||!$("snapshot-dialog").open)return;
      snapshotData={bytes:image.bytes,mime:image.mime,url:URL.createObjectURL(image.preview)};
      $("snapshot-preview").src=snapshotData.url;
      $("snapshot-preview").hidden=false;
      $("snapshot-save").disabled=false;
    } catch(error) {
      if(ticket!==snapshotTicket)return;
      views.releaseExport();
      result.textContent=error instanceof RangeError||error instanceof DOMException?
        '无法创建快照画布，请降低 DPI 或缩小视图。':error.message;
    }
  });
}
$("snapshot").onclick=async()=>{
  if(!views||!doc)return;stop();$("snapshot-name").value=$("filename").textContent.replace(/\.[^.]+$/,'').replace(/[^\p{L}\p{N}_ .()\-]/gu,'_')+'-frame-'+(frameIndex+1);
  $("snapshot-legend").parentElement.hidden=!StructureSnapshot.hasScale(views.scene);
  $("snapshot-dialog").showModal();
  refreshSnapshot();
};
for(const id of ["snapshot-format","snapshot-dpi","snapshot-transparent","snapshot-crop","snapshot-legend"])$(id).onchange=()=>{
  $("snapshot-transparent").disabled=$("snapshot-format").value!=='png';
  $("snapshot-transparent").parentElement.hidden=$("snapshot-transparent").disabled;refreshSnapshot();
};
$("snapshot-close").onclick=()=>{$("snapshot-dialog").close();clearSnapshot();};
$("snapshot-dialog").addEventListener('close',()=>{if(!$("snapshot-dialog").open)clearSnapshot();});
$("snapshot-save").onclick = () => {
  if (!snapshotData) return;
  const format = $("snapshot-format").value;
  const name = $("snapshot-name").value.replace(/[^\p{L}\p{N}_ .()\-]/gu, "_") || "structure";
  StructureDownloads.download(`${name}.${format}`,new Blob([snapshotData.bytes],{type:snapshotData.mime}));
  $("snapshot-result").textContent = "已开始下载";
};

const headerMenus = [...document.querySelectorAll(".header-menu,.bottom-menu")];
// Only the controls fade. The scene, playback and camera keep their current state.
function installPlayer(stage,bar) {
  let idleTimer, dismissed=false, pinned=false;
  const pin=$('pin-player');
  function setPinned(value) {
    if(value===pinned)return;
    pinned=value;
    pin.setAttribute('aria-pressed',String(pinned));
    pin.title=pinned?'取消固定工具栏':'固定工具栏';
    pin.setAttribute('aria-label',pin.title);
    if(pinned)show();else delayHide();
    if(typeof views!=='undefined')views?.refitForControls?.();
  }
  pin.onclick=()=>{
    setPinned(!pinned);
    try{localStorage.setItem('chemistry.viewer.playerPinned',String(pinned));}catch{}
  };
  function hide(manual=false) {
    clearTimeout(idleTimer);
    if(!manual&&pinned)return;
    if(!manual&&timelineSeek){delayHide();return;}
    if(!manual&&(bar.matches(':hover')||
      bar.querySelector('details[open],#frame-number:focus,:focus-visible')))return;
    dismissed=manual;
    for(const menu of bar.querySelectorAll('details[open]'))menu.open=false;
    if(bar.contains(document.activeElement))stage.focus({preventScroll:true});
    bar.removeAttribute('data-visible');
    bar.inert=true;
  }
  function delayHide(delay=950) {
    clearTimeout(idleTimer);
    if(!pinned)idleTimer=setTimeout(()=>hide(),delay);
  }
  function show(){
    if(!doc)return;
    dismissed=false;
    bar.inert=false;
    bar.setAttribute('data-visible','');
    delayHide(2600);
  }
  function reveal(event) {
    if(!doc||event.buttons||bar.contains(event.target))return;
    const distance=stage.getBoundingClientRect().bottom-event.clientY;
    if(distance>Math.min(104,stage.clientHeight*.35)){
      dismissed=false;
      return;
    }
    if(!dismissed&&!bar.hasAttribute('data-visible'))show();
  }
  stage.addEventListener('pointermove',reveal);
  stage.addEventListener('pointerleave',()=>{dismissed=false;delayHide();});
  stage.addEventListener('pointerup',event=>{
    if(event.pointerType==='touch'&&!bar.contains(event.target))show();
    if(bar.hasAttribute('data-visible'))delayHide();
  });
  bar.addEventListener('pointerleave',()=>delayHide());
  bar.addEventListener('focusout',()=>delayHide());
  bar.addEventListener('toggle',event=>{if(!event.target.open)delayHide();},true);
  const toggle=()=>bar.hasAttribute('data-visible')?hide(true):show();
  $('hide-player').onclick=()=>hide(true);
  window.addEventListener('keydown',event=>{
    if(!doc||event.repeat||event.defaultPrevented||event.isComposing||event.altKey||event.ctrlKey||event.metaKey||
      event.target.closest('input,select,textarea,dialog,[contenteditable]')||
      document.querySelector('dialog[open],.header-menu[open],.bottom-menu[open],#chem-choice-menu'))return;
    const visible=bar.hasAttribute('data-visible');
    if(event.key==='Escape'&&analysis?.near){
      event.preventDefault();analysis.exit();return;
    }
    if(event.code==='KeyH'||(event.key==='Escape'&&visible)){
      event.preventDefault();
      toggle();
    }
  });
  return {show,toggle,setPinned};
}
const player=installPlayer($('stage'),$('bottom-toolbar'));
$('timeline').addEventListener('pointermove',event=>{
  if(!doc)return;
  const rect=event.currentTarget.getBoundingClientRect();
  const x=Math.min(rect.width-6,Math.max(6,event.clientX-rect.left));
  const fraction=(x-6)/Math.max(1,rect.width-12);
  const preview=$('scrub-label');
  preview.textContent=String(1+Math.round(fraction*(doc.count-1)));
  preview.style.left=x+'px';
});
$('timeline').addEventListener('pointerleave',()=>{$('scrub-label').textContent='';});
$("compact-inspector").onclick=()=>inspector.open($("structure-inspector").hidden);
for (const menu of headerMenus) {
  menu.addEventListener("toggle", () => {
    if(menu.open){
      if(menu===$("view-menu"))syncDisplayControls();
      for(const other of headerMenus)if(other!==menu)other.open=false;
    }
  });
  menu.addEventListener("click", event => {
    // Leave selects and checkboxes open for repeated adjustments. An action
    // can open its own dialog; do not steal focus back from that dialog.
    if(event.target.closest("[data-close-menu]"))menu.open=false;
  });
}
document.addEventListener("pointerdown", event => {
  if(event.target.closest("#chem-choice-menu"))return;
  for(const menu of headerMenus)if(menu.open&&!menu.contains(event.target))menu.open=false;
});
window.addEventListener("keydown", event => {
  const wrapKey=event.code==="KeyW"&&event.altKey;
  const arrow=!event.altKey&&["ArrowLeft","ArrowRight"].includes(event.code);
  if((wrapKey||arrow)&&doc&&!event.defaultPrevented&&!event.isComposing&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&
     !event.target.closest("input,select,textarea,dialog,summary,[contenteditable],[role=tab],[role=listbox]")&&
     !document.querySelector("dialog[open],.header-menu[open],.bottom-menu[open],#chem-choice-menu")){
    event.preventDefault();if(!event.repeat)transportKey(event.code,true);return;
  }
  if(event.code==="Space"&&doc&&!event.repeat&&!event.altKey&&!event.ctrlKey&&!event.metaKey&&
      !event.target.closest("input,select,textarea,button,summary,dialog,[contenteditable]")&&!document.querySelector("dialog:modal")){
    event.preventDefault();$("play").click();return;
  }
  const preset=axisShortcut(event);
  if(preset && views?.panes[views.active].ready && !document.querySelector("dialog:modal")){
    event.preventDefault();
    views.setOrientation(preset);
  }
  if (event.key === "Escape" && !document.querySelector("#chem-choice-menu")) {
    const menu=headerMenus.find(menu=>menu.open);
    if(menu){
      menu.open=false;const summary=menu.querySelector("summary");
      (summary.getClientRects().length?summary:$("more-tools")).focus();event.preventDefault();
    }
  }
});
const themeControls = {mode: $("theme-mode"), fontSize: $("theme-size")};
function syncThemeControls() {
  const settings = chemistryTheme.read();
  themeControls.mode.value = settings.mode;
  themeControls.fontSize.value = String(settings.fontSize);
}
for (const control of Object.values(themeControls)) control.onchange = () => {
  chemistryTheme.save({mode:themeControls.mode.value,fontSize:Number(themeControls.fontSize.value)});
};
syncThemeControls();
const syncBackground=()=>views?.setDark(document.documentElement.dataset.theme==='dark');
new MutationObserver(syncBackground).observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
window.addEventListener('storage',event=>{
  if(event.key==='chemistry.appearance')syncThemeControls();
  if(event.key==='chemistry.viewer.playerPinned')player.setPinned(event.newValue==='true');
});
try{player.setPinned(localStorage.getItem('chemistry.viewer.playerPinned')!=='false');}catch{player.setPinned(true);}
