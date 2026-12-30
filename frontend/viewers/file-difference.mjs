// Compare only bounded preview text. Never fetch, execute, or interpret a file.
export const maxCompareLines = 8000;
export const maxCompareBytes = 256 * 1024;
const maxCells = 2_000_000;

export function previewLines(preview) {
  if (preview?.kind !== 'text' || typeof preview.text !== 'string') return {error:'仅支持可预览的文本文件。'};
  // The API already enforces the byte cap. Repeat it for decoded UTF-16/32 and old clients.
  let text = preview.text.slice(0,maxCompareBytes);
  let truncated = !!preview.truncated || preview.text.length > text.length;
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > maxCompareBytes) {
    text = new TextDecoder().decode(bytes.subarray(0,maxCompareBytes));
    truncated = true;
  }
  const parts = text.replace(/\r\n?/g,'\n').split('\n',maxCompareLines+2);
  const ended = /[\r\n]$/.test(text);
  if (parts.length>maxCompareLines+1) {
    // The extra split entry makes an exact 8,000-line file with a trailing newline unambiguous.
    truncated=true;
    parts.length=maxCompareLines;
  } else {
    // A bounded fragment may end halfway through a line. Never quote that prefix as a full row.
    if (ended || truncated || !text) parts.pop();
    if (parts.length>maxCompareLines) {parts.length=maxCompareLines;truncated=true;}
  }
  if (truncated && !parts.length) return {error:'没有可比较的完整行。'};
  return {lines:parts,truncated,noNewline:!ended && !truncated && parts.length > 0};
}

// A line that differs only by its final newline is still a change.
// Horizontal whitespace can be ignored explicitly. Line count and content are retained.
function lineKeys(file,ignoreWhitespace) {
  return file.lines.map((line,index)=>{
    const text=ignoreWhitespace ? line.replace(/[ \t]+/g,'') : line;
    return (file.noNewline && index===file.lines.length-1 ? '0' : '1') + text;
  });
}

// For very large ranges use stable unique lines as non-crossing anchors (patience diff).
function anchors(left,right,a,b,endA,endB) {
  const unique = (values,start,end)=>{
    const index=new Map();
    for (let i=start;i<end;i++) index.set(values[i],index.has(values[i]) ? -1 : i);
    return index;
  };
  const leftIndex=unique(left,a,endA),rightIndex=unique(right,b,endB);
  const tails=[];
  for (const [key,i] of leftIndex) {
    const j=rightIndex.get(key);
    if (i<0 || j===undefined || j<0) continue;
    let low=0,high=tails.length;
    while (low<high) {
      const mid=(low+high)>>>1;
      if (tails[mid].j < j) low=mid+1;
      else high=mid;
    }
    tails[low]={i,j,previous:tails[low-1]};
  }
  const pairs=[];
  for (let tail=tails.at(-1);tail;tail=tail.previous) pairs.push([tail.i,tail.j]);
  return pairs.reverse();
}

function matchingLines(left,right) {
  const matches=[];
  let budget=maxCells,coarse=false;
  function visit(a,b,endA,endB,depth) {
    while (a<endA && b<endB && left[a]===right[b]) matches.push([a++,b++]);
    let suffix=0;
    while (a<endA && b<endB && left[endA-1]===right[endB-1]) {endA--;endB--;suffix++;}
    const height=endA-a,width=endB-b;
    if (height && width) {
      const stride=width+1,cells=(height+1)*stride;
      if (cells<=budget) {
        budget-=cells;
        const lcs=new Uint16Array(cells);
        for (let i=height-1;i>=0;i--) {
          for (let j=width-1;j>=0;j--) {
            const k=i*stride+j;
            lcs[k]=left[a+i]===right[b+j] ? 1+lcs[k+stride+1] : Math.max(lcs[k+stride],lcs[k+1]);
          }
        }
        let i=0,j=0;
        while (i<height && j<width) {
          const k=i*stride+j;
          if (left[a+i]===right[b+j]) {matches.push([a+i,b+j]);i++;j++;}
          else if (lcs[k+stride]>=lcs[k+1]) i++;
          else j++;
        }
      } else {
        const pairs=depth<5 ? anchors(left,right,a,b,endA,endB) : [];
        if (!pairs.length) coarse=true;
        else {
          for (const [x,y] of pairs) {
            visit(a,b,x,y,depth+1);
            matches.push([x,y]);
            a=x+1;b=y+1;
          }
          visit(a,b,endA,endB,depth+1);
        }
      }
    }
    for (let n=0;n<suffix;n++) matches.push([endA+n,endB+n]);
  }
  visit(0,0,left.length,right.length,0);
  return {matches,coarse};
}

// Pair unmatched adjacent lines as edits. Only excess lines count as additions/removals.
export function compareFiles(first,second,ignoreWhitespace=false) {
  const left=previewLines(first),right=previewLines(second);
  if (left.error || right.error) return {error:left.error || right.error,invalid:left.error?0:1};
  const {matches,coarse}=matchingLines(lineKeys(left,ignoreWhitespace),lineKeys(right,ignoreWhitespace));
  const rows=[],changes=[],counts={added:0,deleted:0,changed:0};
  let a=0,b=0;
  matches.push([left.lines.length,right.lines.length]);
  for (const [x,y] of matches) {
    const start=rows.length;
    while (a<x || b<y) {
      const kind=a===x ? 'added' : b===y ? 'deleted' : 'changed';
      counts[kind]++;
      rows.push({kind,a:a<x ? a++ : null,b:b<y ? b++ : null});
    }
    if (rows.length>start) changes.push({start,end:rows.length});
    if (x<left.lines.length) rows.push({kind:'same',a:a++,b:b++});
  }
  return {left,right,rows,changes,counts,coarse,ignoreWhitespace,truncated:left.truncated || right.truncated};
}

export function changeWindow(model,index,offset=0,onlyChanges=false) {
  const change=model.changes[index];
  if (!change) return null;
  const step=80;
  const from=change.start+Math.min(Math.max(offset,0),Math.floor((change.end-change.start-1)/step)*step);
  const to=Math.min(from+step,change.end);
  // Keep small inputs in view as a whole, while retaining a bounded number of DOM rows for logs.
  const whole=model.rows.length<=250 && change.end-change.start<=step;
  let start=whole?0:from,end=whole?model.rows.length:to;
  for (let i=0;!onlyChanges && i<3 && model.rows[start-1]?.kind==='same';i++) start--;
  for (let i=0;!onlyChanges && i<3 && model.rows[end]?.kind==='same';i++) end++;
  return {start,end,from,to,first:change.start,last:change.end,step,whole};
}
