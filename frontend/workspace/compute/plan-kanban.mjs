import {escapeHtml as esc} from '../../components/core.mjs';
import {taskLabel} from './plan-layout.mjs';
import {taskAgentBar} from './task-agent-control.mjs';

const columns = [
  ['todo','待执行','clock'], ['active','进行中','play'], ['attention','需处理','alert'], ['done','已完成','check'],
  ['ended','已停止','stop'], ['other','其他状态','info'],
];

// Group research-step runtime, never the outcome of an old child execution.
export function kanbanState(state) {
  if (['draft','pending','idle'].includes(state)) return 'todo';
  if (['running','active','preparing','submitted','queued','stopping'].includes(state)) return 'active';
  if (['failed','blocked','paused','unconverged','needs_review'].includes(state)) return 'attention';
  if (['completed','done'].includes(state)) return 'done';
  if (['cancelled','stopped','killed'].includes(state)) return 'ended';
  return 'other';
}

export function planKanban(nodes, attribute) {
  return `<div class="plan-kanban" role="region" aria-label="方案看板" tabindex="0" hidden>${columns.map(([key,label,icon])=>{
    const members=nodes.filter(node=>kanbanState(node.boardState ?? node.state)===key);
    return `<section class="kanban-column" data-column="${key}" aria-label="${label}" ${!members.length && ['ended','other'].includes(key)?'hidden':''}>
      <h3><svg aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-${icon}"/></svg>${label}<span data-column-count>${members.length}</span></h3>
      <ul>${members.map(node=>{
        const title=taskLabel(node), group=node.groupPath?.join(' / ');
        return `<li data-board-node="${esc(node.id)}" ${node.agentSelection?'class="task-agent-card"':''}><button type="button" class="kanban-card" ${attribute}="${esc(node.id)}" title="${esc([title,group,node.status].filter(Boolean).join(' · '))}">
          <strong data-no-i18n>${esc(title)}</strong>${group?`<span class="kanban-group" data-no-i18n>${esc(group)}</span>`:''}
          <span class="kanban-status"><span>${esc(node.status)}</span><svg aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-chevron"/></svg></span></button>${taskAgentBar(node)}</li>`;
      }).join('')}</ul></section>`;
  }).join('')}</div>`;
}
