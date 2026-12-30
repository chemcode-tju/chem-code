/* Same-origin parent bridge. A selection is applied only after its file loads. */
(() => {
  const parentWindow=window.parent,origin=window.location.origin;
  if(parentWindow===window || origin==='null' || new URLSearchParams(window.location.search).get('embed')!=='1')return;
  document.documentElement.classList.add('embedded-viewer');
  let activeRequest=null,activeGeneration=null,operation=0,loadingRequest;
  const reply=(type,fields={})=>parentWindow.postMessage({type,...fields},origin);
  async function readCompanions(url, signal) {
    const endpoint = new URL(url, origin);
    if (endpoint.origin !== origin || endpoint.pathname !== '/api/file-browser/companions') return [];
    const response = await fetch(endpoint,{signal,credentials:'same-origin',redirect:'error'});
    if (!response.ok) return [];
    const {companions} = await response.json();
    return Array.isArray(companions) ? companions : [];
  }
  window.addEventListener('structure-frame-change',event=>{
    if(activeGeneration!==null && event.detail.generation===activeGeneration)
      reply('chem:viewer-position',{requestId:activeRequest,...event.detail,...StructureTrajectory.frameCounts(doc)});
  });
  window.addEventListener('message',async event=>{
    if(event.source!==parentWindow || event.origin!==origin)return;
    const message=event.data;
    if (message?.type==='chem:viewer-visibility') {
      setEmbedVisible(message.visible === true);
      return;
    }
    if(!['chem:open-structure','chem:seek-structure'].includes(message?.type))return;
    const {requestId,selection,navigationId}=message;
    if(message.type==='chem:seek-structure' && (requestId!==activeRequest || activeGeneration===null))return;
    const ticket=++operation;
    let pending;
    try {
      if(message.type==='chem:open-structure') {
        const {file,trajectory}=message;
        // Keep the active file readable until its replacement succeeds.
        loadingRequest?.abort();
        activeRequest=requestId;activeGeneration=null;
        let files, companions, topologies, companion;
        if (trajectory) {
          pending=loadingRequest=new AbortController();
          files = [StructureBrowserTrajectory.open(trajectory, pending.signal),
            ...(message.companions || []).filter(item=>item instanceof File)];
          if (Array.isArray(trajectory.topologies)) {
            topologies = trajectory.topologies.filter(name=>typeof name==='string' && /\.(?:gro|pdb)$/i.test(name));
            companion = name=>StructureBrowserTrajectory.companion(trajectory,name,pending.signal);
          }
          if (trajectory.companionsUrl) {
            companions = readCompanions(trajectory.companionsUrl,pending.signal).catch(()=>[]);
          }
        } else {
          if(!(file instanceof File))throw Error('请选择结构文件。');
          files=message.sequence?message.files:[file,...(message.companions || []).filter(item=>item instanceof File)];
          if(!Array.isArray(files)||!files.length||files.some(item=>!(item instanceof File)))throw Error('路径结构文件无效');
        }
        const opened=await openStructure(files,'auto',selection,{sequence:message.sequence===true,
          name:message.name,companions,topologies,companion,signal:pending?.signal});
        if(!opened || ticket!==operation)return;
        if(opened.error)throw Error(opened.error);
        if(pending){
          // Tie all outstanding range work to the lifetime of this document.
          const controller=pending,source=doc.source,dispose=source.dispose?.bind(source);
          source.dispose=()=>{controller.abort();dispose?.();};
          loadingRequest=pending=null;
        }
        activeGeneration=opened.generation;
        reply('chem:viewer-loaded',{requestId,...opened,...StructureTrajectory.frameCounts(doc)});
      } else {
        if(requestId!==activeRequest || activeGeneration===null)return;
        const position=await seekStructure(selection,activeGeneration);
        if(position && ticket===operation)reply('chem:viewer-frame',{requestId,navigationId,...position,...StructureTrajectory.frameCounts(doc)});
      }
    } catch(error) {
      if(ticket===operation)reply('chem:viewer-error',{requestId,navigationId,message:error.message});
    } finally {
      if(pending){
        pending.abort();
        if(loadingRequest===pending)loadingRequest=null;
      }
    }
  });
  window.addEventListener('pagehide',()=>loadingRequest?.abort());
  reply('chem:viewer-ready');
})();
