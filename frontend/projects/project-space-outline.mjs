import {t} from '../components/i18n.mjs';
import {fileIcon} from '../workspace/files/file-actions.mjs';

/** Build the outline only from rendered Markdown headings, preserving the underlying record. */
export function documentOutline(layout,scroll,signal) {
  const paper=layout.querySelector('.ps-paper');
  const markdown=paper?.querySelector('.markdown');
  if (!markdown) return;
  const first=markdown.firstElementChild;
  const title=paper.querySelector(':scope > h2');
  if (title && first?.matches('h1,h2') && first.textContent.trim()===title.textContent.trim()) first.hidden=true;
  const headings=[...markdown.querySelectorAll(':scope > :is(h1,h2,h3,h4):not([hidden])')].filter(el=>el.textContent.trim());
  if (headings.length<2) return;
  const outline=document.createElement('details');
  outline.className='ps-outline';
  outline.innerHTML=`<summary>${fileIcon('list-tree')}<span>${t('内容目录')}</span>${fileIcon('chevron')}</summary>`;
  const list=document.createElement('nav');
  list.setAttribute('aria-label',t('内容目录'));
  const minLevel=headings.reduce((level,h)=>Math.min(level,Number(h.tagName[1])),4);
  const buttons=headings.map(heading=>{
    const button=document.createElement('button');
    button.type='button';
    button.dataset.noI18n='';
    button.dataset.level=String(Math.min(2, Number(heading.tagName[1])-minLevel));
    button.textContent=button.title=heading.textContent.trim();
    button.onclick=()=>{
      if (layout.clientWidth<800) outline.open=false;
      heading.tabIndex=-1;
      heading.focus({preventScroll:true});
      heading.scrollIntoView({block:'start',inline:'nearest'});
    };
    list.append(button);
    return button;
  });
  outline.append(list);
  layout.prepend(outline);
  let current,queued=false,wide;
  const active=()=>{
    queued=false;
    if (signal.aborted || !outline.open) return;
    const top=scroll.getBoundingClientRect().top+104;
    const last=scroll.scrollHeight>scroll.clientHeight && scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<2;
    const index=last ? headings.length-1 : Math.max(0,headings.findLastIndex(el=>el.getBoundingClientRect().top<=top));
    if (current===buttons[index]) return;
    current?.removeAttribute('aria-current');
    current=buttons[index];
    current.setAttribute('aria-current','location');
    if (wide) {
      const y=current.offsetTop;
      if (y<list.scrollTop || y+current.offsetHeight>list.scrollTop+list.clientHeight) list.scrollTop=y-list.clientHeight/3;
    }
  };
  const queue=()=>{
    if (queued || signal.aborted) return;
    queued=true;
    requestAnimationFrame(active);
  };
  const resize=()=>{
    const next=layout.clientWidth>=800;
    if (wide!==next) outline.open=wide=next;
    queue();
  };
  resize();
  const observer=new ResizeObserver(resize);
  observer.observe(layout);
  signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
  scroll.addEventListener('scroll',queue,{signal,passive:true});
  outline.addEventListener('toggle',queue,{signal});
}
