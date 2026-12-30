import {escapeHtml as esc} from '../components/core.mjs';
import {linearScale, formatTick} from './convergence-model.mjs';
import {loadParser} from './file-preview-text.mjs';
import {t} from '../components/i18n.mjs';
import {fileIcon} from '../workspace/files/file-actions.mjs';

// Match the table preview. Never request further rows from the original file.
const maxRows = 300, maxColumns = 80, rowNumber = -1;

function numeric(cell) {
  const text = cell.trim().replace(/^−/, '-');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/.test(text)) return null;
  const value = Number(text.replace(/[dD]/, 'e'));
  if (!Number.isFinite(value) || (!value && /[1-9]/.test(text.split(/[eEdD]/)[0]))) return null;
  return value;
}

export function curveTable(papa, name, data) {
  const result = papa.parse(data.text, {preview:maxRows+1, delimiter:/\.tsv$/i.test(name)?'\t':''});
  const rows = result.data;
  // Never turn a cut-off number at the end of a byte-limited excerpt into a sample.
  const partial = data.truncated && !result.meta.truncated;
  const broken = result.errors.filter(error=>error.type==='Quotes');
  if (broken.some(error=>!partial || error.row!==rows.length-1))
    throw Error(t('表格引号不完整，请检查原件。'));
  if (!result.meta.truncated && /[\r\n]$/.test(data.text) && rows.at(-1)?.length===1 && !rows.at(-1)[0])
    rows.pop();
  else if (partial) rows.pop();
  const records = rows.slice(0,maxRows).map(row=>row.slice(0,maxColumns));
  const first = records[0] || [];
  const header = first.every(value=>numeric(value)===null) &&
    first.some(value=>!/^(?:nan|n\/?a|null|none|[-−—]*)$/i.test(value.trim()));
  const values = records.slice(header?1:0).map((row,index)=>({
    number:index+(header?2:1), cells:row.map(numeric),
  }));
  const columns = [];
  const width = Math.max(0,...records.map(row=>row.length));
  for (let index=0; index<width; index++) {
    if (!values.some(row=>Number.isFinite(row.cells[index]))) continue;
    const label = header ? first[index]?.trim() : '';
    const duplicate = label && first.some((value,i)=>i!==index && value.trim()===label);
    columns.push({index,label:label ? label+(duplicate?' · #'+(index+1):'') : t('列')+' '+(index+1)});
  }
  return {columns,values};
}

export function curvePoints({values}, xIndex, yIndex) {
  const points = [];
  for (const {number,cells} of values) {
    const x = xIndex===rowNumber ? number : cells[xIndex];
    const y = yIndex===rowNumber ? number : cells[yIndex];
    if (Number.isFinite(x) && Number.isFinite(y))
      points.push({x,y,number,start:points.at(-1)?.number!==number-1});
  }
  return points;
}

function axis(values) {
  // Put extreme scientific notation into a safe range for the shared scale.
  const peak = Math.max(...values.map(Math.abs));
  const factor = peak && (peak < 1e-5 || peak >= 1e7) ? 10**Math.floor(Math.log10(peak)) || peak : 1;
  const {min,max,ticks,step} = linearScale(values.map(value=>value/factor));
  const position = value=>(value/factor-min)/(max-min);
  const marks = ticks.map(tick=>tick*factor).filter(Number.isFinite);
  let labels = marks.map(value=>formatTick(value,{step:step*factor}));
  if (new Set(labels).size < labels.length) labels = marks.map(value=>String(value));
  return {position,ticks:marks.map((value,index)=>({value,label:labels[index]}))};
}

function drawChart(plot, points, xLabel, yLabel) {
  const width = plot.clientWidth;
  if (!width || !points.length) return;
  const xs = axis(points.map(point=>point.x)), ys = axis(points.map(point=>point.y));
  const left = Math.max(40,...ys.ticks.map(tick=>tick.label.length*7.5+12));
  const right = width-10, top = 10, bottom = Math.max(176,Math.min(366,Math.round(width*0.36)));
  const x = value=>left+xs.position(value)*(right-left);
  const y = value=>bottom-ys.position(value)*(bottom-top);
  const line = points.map(point=>(point.start?'M':'L')+x(point.x)+' '+y(point.y)).join('');
  let edge = 0;
  const labels = xs.ticks.map(({value,label})=>{
    const half = label.length*3.75;
    const center = Math.min(width-half,x(value));
    if (center-half < edge) return '';
    edge = center+half+10;
    return '<text x="'+center+'" y="'+(bottom+21)+'" text-anchor="middle">'+esc(label)+'</text>';
  });
  const grid = ys.ticks.map(({value,label})=>
    '<path class="result-grid" d="M'+left+' '+y(value)+'H'+right+'"/>'+
    '<text x="'+(left-8)+'" y="'+(y(value)+4)+'" text-anchor="end">'+esc(label)+'</text>');
  const dots = points.map(point=>
    '<circle cx="'+x(point.x)+'" cy="'+y(point.y)+'" r="'+(points.length>80?2:3)+'">'+
    '<title>#'+point.number+' · '+point.x+' · '+point.y+'</title></circle>');
  plot.innerHTML = '<figcaption>'+esc(yLabel)+'</figcaption>'+
    '<svg role="img" aria-label="'+esc(xLabel+' · '+yLabel)+'" viewBox="0 0 '+width+' '+(bottom+28)+'">'+
    grid.join('')+labels.join('')+'<path class="result-line" d="'+line+'"/>'+dots.join('')+'</svg>'+
    '<div class="material-curve-x">'+esc(xLabel)+'</div>';
}

function message(parent,text) {
  const status = document.createElement('p');
  status.className = 'file-browser-message';
  status.textContent = t(text);
  parent.replaceChildren(status);
}

function showCurve(container, table, signal) {
  const {columns} = table;
  if (!columns.length) return message(container,'没有可绘制的数值列。');
  const controls = document.createElement('div');
  controls.className = 'result-controls';
  const selects = ['横轴','纵轴'].map((label,i)=>{
    const field = document.createElement('label');
    const select = document.createElement('select');
    select.dataset.noI18n = '';
    select.add(new Option(t('行号'),rowNumber));
    for (const column of columns) select.add(new Option(column.label,column.index));
    select.value = String(columns.length>1 ? columns[i].index : i ? columns[0].index : rowNumber);
    field.append(t(label),select);
    controls.append(field);
    return select;
  });
  const [horizontal,vertical] = selects;
  const stats = document.createElement('div');
  stats.className = 'result-metrics';
  stats.setAttribute('aria-live','polite');
  const plot = document.createElement('figure');
  plot.className = 'result-chart';
  plot.dataset.noI18n = '';
  const note = document.createElement('p');
  note.className = 'result-note';
  note.textContent = t('仅绘制预览中的完整行，最多 300 行、80 列。');
  container.replaceChildren(controls,stats,plot,note);
  let points;
  function draw() {
    drawChart(plot,points,horizontal.selectedOptions[0].text,vertical.selectedOptions[0].text);
  }
  function refresh() {
    points = curvePoints(table,Number(horizontal.value),Number(vertical.value));
    plot.replaceChildren();
    if (!points.length) return message(stats,'所选列没有成对的有效数值。');
    const values = points.map(point=>point.y);
    const metrics = [['有效点数',points.length],['纵轴范围',Math.min(...values)+' – '+Math.max(...values)],
      ['最后有效值',values.at(-1)]];
    stats.replaceChildren(...metrics.map(([label,value])=>{
      const field = document.createElement('span');
      const number = document.createElement('strong');
      number.textContent = value;
      field.append(t(label)+' ',number);
      return field;
    }));
    draw();
  }
  for (const select of selects) select.addEventListener('change',refresh,{signal});
  refresh();
  const observer = new ResizeObserver(draw);
  observer.observe(plot);
  signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
}

export function attachCurve(target,name,data,signal) {
  if (signal.aborted || !/\.(csv|tsv)$/i.test(name)) return;
  const controls = target.querySelector('.file-preview-controls');
  const defaults = [...(controls?.querySelectorAll('button') || [])];
  if (defaults.length !== 2) return;
  const content = target.lastElementChild;
  const tableNote = content.previousElementSibling;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = t('曲线');
  button.setAttribute('aria-pressed','false');
  controls.append(button);
  controls.classList.add('material-table-tabs');
  const glyphs=['file-code','table','chart-line'];
  [...defaults,button].forEach((tab,index)=>tab.insertAdjacentHTML('afterbegin',fileIcon(glyphs[index])));
  // Leave the original table in place. Its pending asynchronous render may finish at any time.
  const panel = document.createElement('section');
  panel.className = 'material-curve';
  panel.hidden = true;
  target.append(panel);
  let generation = 0, rendered = false;
  function select(active) {
    generation++;
    button.setAttribute('aria-pressed',String(active));
    if (active) for (const other of defaults) other.setAttribute('aria-pressed','false');
    for (const node of [content,tableNote]) node.classList.toggle('material-curve-inactive',active);
    panel.hidden = !active;
  }
  for (const other of defaults) other.addEventListener('click',()=>select(false),{signal});
  button.addEventListener('click',async()=>{
    if (!panel.hidden) return;
    select(true);
    if (rendered) return;
    const current = generation;
    message(panel,'正在读取表格…');
    try {
      const papa = await loadParser();
      if (signal.aborted || current !== generation) return;
      showCurve(panel,curveTable(papa,name,data),signal);
      rendered = true;
    } catch (error) {
      if (!signal.aborted && current === generation) message(panel,error.message);
    }
  },{signal});
}
