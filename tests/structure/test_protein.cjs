'use strict';
const assert=require('node:assert/strict');
// Use the bundled reader, without a network request, graphics context or ASE.
global.window=global;global.self=global;global.document={};
global.$3Dmol=require('../../src/chemistry_agent/web/structure/vendor/3Dmol-min.js');
global.StructureTrajectory=require('../../src/chemistry_agent/web/structure/trajectory-store.js');
global.StructureAppearance=require('../../src/chemistry_agent/web/structure/appearance.js');
global.StructureSelection=require('../../src/chemistry_agent/web/structure/selection.js');
global.StructureProtein=require('../../src/chemistry_agent/web/structure/protein.js');
const Scene=require('../../src/chemistry_agent/web/structure/scene.js');
const {open}=require('../../src/chemistry_agent/web/structure/import.js');

const pdb=[
  'ATOM      1  N   GLY A   1       0.000   0.000   0.000  1.00  5.00           N  ',
  'ATOM      2  CA AGLY A   1       1.450   0.000   0.000  0.50  5.00           C  ',
  'ATOM      3  CA BGLY A   1       1.350   0.000   0.000  0.50  5.00           C  ',
  'ATOM      4  C   GLY A   1       2.010   1.400   0.000  1.00  5.00           C  ',
  'ATOM      5  O   GLY A   1       2.460   1.900   1.020  1.00  5.00           O  ',
  'ATOM      6  N   ALA A   2       2.100   2.040  -1.000  1.00  5.00           N  ',
  'ATOM      7  CA  ALA A   2       2.600   3.410  -1.110  1.00  5.00           C  ',
  'ATOM      8  C   ALA A   2       4.120   3.500  -1.040  1.00  5.00           C  ',
  'ATOM      9  O   ALA A   2       4.520   4.650  -1.010  1.00  5.00           O  ',
  'ATOM     10  CB  ALA A   2       1.970   4.230  -2.150  1.00  5.00           C  ',
  'HETATM   11 ZN    ZN A 101       7.000   6.000   5.000  1.00  5.00          ZN  ',
  'HETATM   12  O   HOH A 102       9.000   7.000   6.000  1.00  5.00           O  '
].join('\n');
const tags='group_PDB id type_symbol label_atom_id label_alt_id label_comp_id label_asym_id label_seq_id pdbx_PDB_ins_code Cartn_x Cartn_y Cartn_z pdbx_PDB_model_num';
const cif='data_sample\nloop_\n'+tags.split(' ').map(tag=>'_atom_site.'+tag).join('\n')+'\n'+[
  'ATOM 1 C CA B GLY AA 1 ? 0 0 0 1',
  'ATOM 2 C CA . ALA AA 2 A 3.8 0 0 1',
  'ATOM 3 C CA . GLY BB 1 ? 0 9 0 1',
  'ATOM 4 C CA . ALA BB 2 ? 3.8 9 0 1',
  'ATOM 5 C CA B GLY AA 1 ? 1 0 0 2',
  'ATOM 6 C CA . ALA AA 2 A 4.8 0 0 2',
  'ATOM 7 C CA . GLY BB 1 ? 1 9 0 2',
  'ATOM 8 C CA . ALA BB 2 ? 4.8 9 0 2','#'
].join('\n');
function model(frame,style,overrides={}) {
  const options=Scene.settings(frame,{style,scale:1,palette:'jmol',protein:{color:'chain',chain:null,ligands:true,...overrides}});
  const rules=frame.atoms.map((a,i)=>options.display.resolve(a,i,options));
  return StructureProtein.prepare(frame,options,rules);
}

(async()=>{
  const text='CRYST1   10.000   12.000   13.000  90.00  90.00  90.00 P 1           1\n'+
    'MODEL        1\n'+pdb+'\nENDMDL\nMODEL        2\n'+pdb.replace('1.450','1.550')+'\nENDMDL\nEND\n';
  const {store}=await open(new File([text],'models.PDB'));
  assert.equal(store.count,2);
  const {frame}=await store.get(0);
  assert.equal(frame.atoms.length,11);
  assert.equal(frame.protein.chains.get('A').count,2);
  assert.equal(frame.atoms[1].x,1.45);
  assert.equal(frame.atoms[1].elem,'C');
  assert.equal(frame.atoms[1].id,'A:GLY:1:CA');
  assert.equal(frame.cell[0][0],10);
  assert.equal((await store.get(1)).frame.atoms[1].x,1.55);
  assert.equal(store.source.original,text);
  const original=JSON.stringify(frame.atoms),cartoon=model(frame,'cartoon');
  assert.equal(cartoon.atoms.length,9);
  assert.equal(cartoon.atoms.at(-1).kind,'ligand');
  assert.ok(cartoon.atoms.at(-1).style.sphere);
  assert.equal(model(frame,'ribbon',{ligands:false}).atoms[1].style.cartoon.ribbon,true);
  assert.equal(model(frame,'trace',{ligands:false}).atoms.length,2);
  assert.equal(model(frame,'cartoon',{water:true,sidechains:true}).atoms.length,11);
  assert.equal(model(frame,'ballstick').atoms.length,10);
  assert.equal(JSON.stringify(frame.atoms),original);
  for(const extension of ['cif','mmcif']){
    const {store}=await open(new File([cif],'two.'+extension));
    assert.equal(store.count,2);
    const a=(await store.get(0)).frame,b=(await store.get(1)).frame;
    assert.equal(a.atoms.length,4);
    assert.equal(a.atoms[1].resid,'2A');
    assert.deepEqual(StructureSelection.remap(a,b,[1,3]),[1,3]);
    assert.equal(b.atoms[0].x,1);
    const subset=model(a,'cartoon',{chain:'BB'});
    assert.deepEqual(subset.indices,[2,3]);
    assert.equal(subset.atoms[0].style.cartoon.style,'trace');
    assert.notEqual(model(a,'cartoon').atoms[0].style.cartoon.color,subset.atoms[0].style.cartoon.color);
  }
  assert.equal((await StructureProtein.open(new File(['data_xtal\n_cell_length_a 3.0'],'a.cif'),'cif')),null);
  await assert.rejects(open(new File(['invalid'],'bad.pdb')),/没有可用/);
  await assert.rejects(open(new File([cif.replace('4.8 9 0 2','4.8 9 0')],'broken.mmcif')),/不完整/);
  // A-only and B-only atom names must not produce a hybrid of two different
  // residue identities at one position. A later A supersedes the whole B group.
  const micro=pdb.replace(' CA AGLY',' OG BSER').replace(' CA BGLY',' CA AGLY');
  const picked=(await (await open(new File([micro],'alt.pdb'))).store.get(0)).frame;
  assert(!picked.atoms.some(a=>a.residue==='SER'));
  assert.equal(picked.atoms[1].x,1.35);
  const mixed=cif.replace('ATOM 1 C CA B GLY','ATOM 11 O OG B SER AA 1 ? 0 0 1 1\nATOM 1 C CA A GLY')
    .replace('C CA . GLY BB','P P . G BB').replace('C CA . ALA BB','P P . A BB');
  const complex=(await (await open(new File([mixed],'mixed.cif'))).store.get(0)).frame;
  assert.equal(complex.atoms.length,4);
  assert.equal(complex.protein.chains.get('BB').polymer,'RNA');
  assert.deepEqual(model(complex,'trace',{chain:'BB'}).indices,[2,3]);
  assert.equal(model(complex,'trace',{chain:'BB'}).atoms[0].style.cartoon.style,'trace');
  const inline=cif.replaceAll('\n_atom_site.',' _atom_site.').replaceAll(' CA '," 'CA' ");
  const packed=(await open(new File([inline],'inline.cif'))).store;
  assert.equal((await packed.get(1)).frame.atoms[0].id,'AA:GLY:1:CA');

  const modifiedPdb='MODRES 1ABC MSE A    2  MET\n'+pdb.replace(/^ATOM  (.*)ALA A/gm,'HETATM$1MSE A');
  const modifiedCif=cif.replace('ATOM 2 C CA . ALA','HETATM 2 C CA . MSE')
    .replace('ATOM 3 C CA . GLY','HETATM 9 C CA1 . CRO AA 5 ? 1 1 1 1\nATOM 3 C CA . GLY');
  for(const file of [new File([modifiedPdb],'modified.pdb'),new File([modifiedCif],'modified.cif')]){
    const frame=(await (await open(file)).store.get(0)).frame;
    const trace=model(frame,'trace',{ligands:false});
    const mse=trace.atoms.find(a=>a.residue==='MSE');
    assert.equal(mse.kind,'protein');
    assert.equal(mse.hetflag,false);
    assert(!trace.atoms.some(a=>a.elem==='Zn'));
    if(file.name.endsWith('.cif')){
      assert.equal(frame.protein.chains.get('AA').count,3);
      assert.equal(trace.atoms.find(a=>a.residue==='CRO').kind,'modified');
    }
  }

  // Range-only host: a real >32 MiB byte stream, no file.text(), CRLF,
  // non-ASCII before the atom table and a record crossing a chunk boundary.
  const chunk=1024*1024;
  function largeFile(name,body,comment) {
    const padding=(comment+'x'.repeat(1022-comment.length)+'\r\n').repeat(32*1024-1);
    const prefix=comment+'示例\r\n';
    const fill=chunk-1024-new Blob([prefix]).size-11;
    const file=new File([padding,prefix,comment+' '.repeat(fill-comment.length-2)+'\r\n',body],name);
    assert(file.size>32*chunk);
    return {name,size:file.size,slice(start,end){
      assert(end-start<=chunk,'unbounded read');
      return file.slice(start,end);
    }};
  }
  const largePdb=(await open(largeFile('large.pdb',text.replace(/\n/g,'\r\n'),'REMARK '))).store;
  assert.equal(largePdb.source.original,undefined);
  assert.equal(largePdb.cache.size,1);
  assert.equal(largePdb.count,2);
  assert.equal((await largePdb.get(1)).frame.atoms[1].x,1.55);
  assert.equal((await largePdb.get(1)).frame.cell[0][0],10);
  const wrapped=cif.replace('C CA B GLY AA 1 ? 1','C "CA" B GLY\nAA 1 ? 1')
    .replace('9 0 1\nATOM 5','9 0 1 ATOM 5').replace(/\n/g,'\r\n');
  const largeCif=(await open(largeFile('large.mmcif',wrapped,'#'))).store;
  assert.equal(largeCif.count,2);
  assert.equal(largeCif.cache.size,1);
  const second=(await largeCif.get(1)).frame;
  assert.deepEqual(second.atoms.map(a=>a.x),[1,4.8,1,4.8]);
  assert.equal(second.atoms[1].resid,'2A');
  largeCif.cache.clear();
  assert.equal((await largeCif.get(0)).frame.atoms.length,4);
  await assert.rejects(open(largeFile('large.cif','data_xtal\n_cell_length_a 3.0','#')),/晶体 CIF/);
  const excessive=new File(['MODEL        1\n',pdb,'\nENDMDL\nMODEL        2\n','ATOM  \n'.repeat(1000001)],'huge.pdb');
  await assert.rejects(open(excessive),/单个模型超过/);
  console.log('PDB and mmCIF residue identity, model separation, altlocs, chain filtering, ligand and cartoon styles passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
