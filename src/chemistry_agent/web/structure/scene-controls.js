/* Shared display controls. Only a change of water representation or kernel
 * needs a new scene. Color, opacity and edge edits keep the same atom model. */
(function(root){
  'use strict';
  function create($,restyle,rebuild){
    const mode=$('solvent-mode'),edges=$('cell-edges'),sample=$('cell-sample');
    let auto=true;
    const input=id=>Number($(id).value);
    const cellStyle=()=>Object.freeze({color:auto?'auto':$('cell-color').value,
      width:input('cell-width'),dashed:$('cell-dashed').checked});
    const solvent=()=>Object.freeze({mode:mode.value,color:$('solvent-color').value,
      opacity:input('solvent-opacity'),sigma:input('solvent-sigma')});
    function output(id,value){
      const slider=$(id);
      slider.nextElementSibling.textContent=value;
      slider.setAttribute('aria-valuetext',value);
    }
    function refresh(){
      const cell=cellStyle(),water=solvent();
      sample.style.borderTopColor=auto?'currentColor':cell.color;
      sample.style.borderTopStyle=cell.dashed?'dashed':'solid';
      sample.style.borderTopWidth=Math.max(1,Math.round(cell.width*19))+'px';
      output('cell-width',cell.width?cell.width.toFixed(2)+' Å':'1 px');
      output('solvent-opacity',Math.round(100*water.opacity)+'%');
      output('solvent-sigma',water.sigma.toFixed(2)+' Å');
      $('solvent-options').hidden=$('solvent-field').hidden||water.mode!=='gel';
      for(const [key,style] of [['cell',cell],['solvent',water]]){
        const palette=$(key+'-color').parentElement;
        for(const button of palette.querySelectorAll('button'))
          button.setAttribute('aria-pressed',String(button.dataset.color===style.color));
      }
    }
    function patch({cellStyle:cell,solvent:water,protein}){
      if(cell?.color){
        auto=cell.color==='auto';
        if(!auto)$('cell-color').value=cell.color;
      }
      if(cell?.width!=null)$('cell-width').value=cell.width;
      if(cell?.dashed!=null)$('cell-dashed').checked=cell.dashed;
      // Preserve the existing MCP protein.water boolean as a shorthand.
      if(protein?.water!=null)mode.value=protein.water?'atoms':'hidden';
      if(water)for(const key of ['mode','color','opacity','sigma'])
        if(water[key]!=null)$('solvent-'+key).value=water[key];
      refresh();
    }
    function setup(frame,elements){
      const possible=frame.protein?frame.protein.hasWater:
        elements.has('O')&&(['H','D','T'].some(elem=>elements.has(elem))||frame.atoms.some(a=>a.kind==='water'));
      $('solvent-field').hidden=!possible;
      mode.value=frame.protein?'hidden':'atoms';
      edges.open=false;
      refresh();
    }
    function sync(frame,layer){
      edges.hidden=!frame?.cell||!$('cell').checked;
      if(mode.value!=='gel')return;
      const count=layer?.count??0;
      const label=count.toLocaleString('en-US')+' H₂O';
      if($('solvent-count').textContent!==label)$('solvent-count').textContent=label;
      $('solvent-empty').hidden=count!==0;
      $('solvent-fallback').hidden=!layer?.fallback;
    }
    function changeCell(){
      refresh();restyle({cellStyle:cellStyle()});
    }
    function changeWater(){
      refresh();restyle({solvent:solvent()});
    }
    for(const key of ['cell','solvent']){
      const control=$(key+'-color');
      control.oninput=()=>{
        if(key==='cell')auto=false;
        (key==='cell'?changeCell:changeWater)();
      };
      for(const button of control.parentElement.querySelectorAll('button')){
        const color=button.dataset.color;
        if(color!=='auto')button.style.setProperty('--swatch',color);
        button.onclick=()=>{
          if(color!=='auto')control.value=color;
          if(key==='cell')auto=color==='auto';
          (key==='cell'?changeCell:changeWater)();
        };
      }
    }
    $('cell-width').oninput=$('cell-dashed').onchange=changeCell;
    $('solvent-opacity').oninput=changeWater;
    $('solvent-sigma').oninput=refresh;
    mode.onchange=$('solvent-sigma').onchange=()=>{refresh();rebuild();};
    return {setup,sync,patch,cellStyle,solvent};
  }
  root.StructureSceneControls={create};
})(window);
