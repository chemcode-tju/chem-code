export const effortLabel = value => ({'':'默认', none:'无', minimal:'极低', low:'低', medium:'中', high:'高', xhigh:'极高', extra:'极高', max:'最高', ultra:'Ultra', enabled:'思考', disabled:'关闭思考'}[value] || value);
export const permissionLabel = value => ({user:'请求批准', auto_review:'帮我批准', full:'完全访问权限'}[value] || value);

// Menus attached to a popup are mounted beside it in the top layer. They
// must share light-dismiss behavior with their parent while they are open.
const panelOwners = new WeakMap();

function belongsTo(menu, target) {
  for (let node = target; node; node = panelOwners.get(node) || node.parentElement) {
    if (node === menu) return true;
  }
  return false;
}

/** Only an open panel subscribes to document events or follows its trigger. */
export function createAnchoredPanel(defaultAnchor, menu, align = 'end', onClose = null, onResize = null) {
  let anchor = defaultAnchor, lifetime = null;
  const bounds = new ResizeObserver(place);
  menu.hidden = true;
  if (menu.showPopover) menu.setAttribute('popover', 'manual');
  // A menu inside a modal must stay below the dialog in the DOM. Moving it
  // to body would make every action inert, even when shown in the top layer.
  if (!menu.closest("dialog")) document.body.append(menu);

  function place() {
    if (!lifetime) return;
    const rect = anchor.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop || 0, left = viewport?.offsetLeft || 0;
    const bottom = top + (viewport?.height || innerHeight);
    const right = left + (viewport?.width || innerWidth);
    if (!anchor.isConnected || !anchor.getClientRects().length ||
        rect.bottom < top || rect.top > bottom || rect.left > right || rect.right < left) return close();
    const above = rect.top - top - 16, below = bottom - rect.bottom - 16;
    menu.style.maxHeight = `${Math.max(44, Math.min(420, Math.max(above, below)))}px`;
    const width = menu.offsetWidth, height = menu.offsetHeight;
    const start = align === 'start' ? rect.left : rect.right - width;
    const up = above >= height || above > below;
    menu.style.left = `${Math.max(left + 8, Math.min(start, right - width - 8))}px`;
    menu.style.top = `${Math.max(top + 8, up ? rect.top - height - 8 : rect.bottom + 8)}px`;
  }

  function close(focus = false) {
    if (!lifetime) return;
    const previous = anchor;
    lifetime.abort();
    panelOwners.delete(menu);
    lifetime = null;
    bounds.disconnect();
    anchor = defaultAnchor;
    if (menu.hidePopover && menu.matches(':popover-open')) menu.hidePopover();
    menu.hidden = true;
    previous.setAttribute('aria-expanded', 'false');
    onClose?.();
    if (focus && previous.isConnected) previous.focus({preventScroll:true});
  }

  function outside(event) {
    if (!anchor.contains(event.target) && !belongsTo(menu, event.target)) close();
  }

  function anotherMenu(event) {
    if (event.detail !== anchor && !belongsTo(menu, event.detail)) close();
  }

  function open(trigger = defaultAnchor) {
    if (lifetime && trigger === anchor) return place();
    close();
    anchor = trigger;
    document.dispatchEvent(new CustomEvent('chem:menu-open', {detail:anchor}));
    panelOwners.set(menu, anchor);
    lifetime = new AbortController();
    const {signal} = lifetime;
    menu.hidden = false;
    if (menu.showPopover) menu.showPopover();
    anchor.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, {signal});
    document.addEventListener('focusin', outside, {signal});
    document.addEventListener('chem:menu-open', anotherMenu, {signal});
    if (onResize) window.addEventListener('resize', onResize, {signal});
    window.addEventListener('resize', place, {signal});
    window.addEventListener('scroll', place, {capture:true, passive:true, signal});
    window.visualViewport?.addEventListener('resize', place, {signal});
    window.visualViewport?.addEventListener('scroll', place, {signal});
    bounds.observe(anchor);
    bounds.observe(menu);
    place();
  }

  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
      event.preventDefault();
      close(true);
    }
  });
  return {open, close, reposition:place, get visible() { return Boolean(lifetime); }};
}

export function createCascadeMenu(anchor, className = '', align = 'end') {
  const menu = document.createElement('div');
  menu.className = ['agent-menu', className].filter(Boolean).join(' ');
  let columns = [], compact = false;
  const popup = createAnchoredPanel(anchor, menu, align, () => {
    columns = [];
    menu.replaceChildren();
  }, () => {
    if (compact !== compactLayout()) draw(menu.contains(document.activeElement));
  });
  const compactLayout = () => innerWidth <= 640 || innerWidth < columns.length * 210 + 24;
  function draw(focus = false, restoreRow = null) {
    compact = compactLayout();
    menu.dataset.compact = String(compact);
    menu.replaceChildren();
    columns.forEach((column, depth) => {
      const pane = document.createElement('div'); pane.className = 'agent-menu-column'; pane.tabIndex = -1; pane.setAttribute('role', 'menu'); pane.setAttribute('aria-label', column.title);
      if (depth && compact) {
        const back = document.createElement('button'); back.type = 'button'; back.innerHTML = '<svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-chevron-left"/></svg><span>返回</span>';
        back.setAttribute('role', 'menuitem');
        back.onclick = () => goBack(); pane.append(back);
      }
      const title = document.createElement('div'); title.className = 'agent-menu-title'; title.textContent = column.title; pane.append(title);
      let search;
      if (column.search) {
        search = document.createElement('input'); search.type = 'search'; search.className = 'menu-model-search';
        search.placeholder = column.search; search.setAttribute('aria-label', column.search);
        search.value = column.query || '';
        search.oninput = () => {
          column.query = search.value;
          for (const item of pane.querySelectorAll('[data-search]')) item.hidden = !item.dataset.search.includes(search.value.trim().toLocaleLowerCase());
        };
        search.onkeydown = event => {
          if (event.key === 'ArrowDown') {event.preventDefault();pane.querySelector('button[data-row]:not([hidden]):not(:disabled)')?.focus();}
          if (event.key === 'ArrowLeft' && !search.value) {event.preventDefault();goBack();}
        };
        pane.append(search);
      }
      column.rows.forEach((row, index) => {
        if (row.message) { const note = document.createElement('div'); note.className = 'menu-message'; note.textContent = row.message; pane.append(note); return; }
        const button = document.createElement('button'); button.type = 'button'; button.setAttribute('role', row.branch || row.command ? 'menuitem' : 'menuitemradio');
        button.dataset.row = String(index);
        if (row.branch) {
          button.setAttribute('aria-haspopup', 'menu');
          button.setAttribute('aria-expanded', String(Boolean(columns[depth + 1] && column.activeRow === index)));
          if (row.selected) button.setAttribute('aria-current', 'true');
        }
        else if (!row.command) button.setAttribute('aria-checked', String(Boolean(row.selected)));
        button.disabled = Boolean(row.disabled); button.title = row.title || '';
        // Selection is a check mark; only the currently open branch gets a fill.
        button.dataset.active = String(Boolean(columns[depth + 1] && column.activeRow === index));
        const label = document.createElement('span'); label.textContent = row.label;
        label.className = 'menu-label';
        if (row.noTranslate) label.dataset.noI18n = '';
        const trailing = document.createElement('span'); trailing.className = 'menu-trailing'; trailing.innerHTML = (row.selected ? '<svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-check"/></svg>' : '') + (row.branch ? '<svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-chevron"/></svg>' : '');
        if (row.icon) button.insertAdjacentHTML('beforeend', `<svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-${row.icon}"/></svg>`);
        if (row.warning) button.classList.add('menu-option-warning');
        button.append(label);
        if (row.value !== undefined) {
          button.classList.add('menu-setting-row');
          const value = document.createElement('span'); value.className = 'menu-current-value'; value.textContent = row.value;
          value.title = row.value;if(row.valueNoTranslate) value.dataset.noI18n = '';
          button.append(value);
        }
        button.append(trailing);
        if (row.searchText !== undefined) {
          button.dataset.search = row.searchText.toLocaleLowerCase();
          button.hidden = Boolean(column.query && !button.dataset.search.includes(column.query.trim().toLocaleLowerCase()));
        }
        button.onclick = () => { column.activeRow = index; row.action?.(); }; pane.append(button);
      });
      if (column.extra) pane.append(column.extra());
      menu.append(pane);
    });
    popup.reposition();
    if (focus) {
      const pane = menu.lastElementChild;
      const preferred = restoreRow !== null ? pane?.querySelector(`[data-row="${restoreRow}"]:not(:disabled)`) :
        pane?.querySelector('[aria-checked=true]:not(:disabled)') || pane?.querySelector('[aria-current=true]:not(:disabled)') || pane?.querySelector('[data-active=true]:not(:disabled)');
      (preferred || pane?.querySelector('button[data-row]:not(:disabled)') || pane?.querySelector('button:not(:disabled)') || pane)?.focus();
    }
  }
  function goBack() {
    if (columns.length < 2) return;
    columns.pop(); draw(true, columns.at(-1).activeRow ?? null);
  }
  function column(depth, title, rows, extra, search) {
    if (!popup.visible) return;
    columns.splice(depth, columns.length, {title, rows, extra, search});
    draw(true);
  }
  function open(title, rows, trigger = anchor) {
    popup.open(trigger);
    if (!popup.visible) return;
    columns = [{title, rows}];
    draw(true);
  }
  menu.addEventListener('keydown', event => {
    const pane = event.target.closest('.agent-menu-column'); if (!pane || event.target.matches('input')) return;
    const buttons = [...pane.querySelectorAll('button:not(:disabled):not([hidden])')], index = buttons.indexOf(document.activeElement);
    if (['ArrowDown','ArrowUp','Home','End'].includes(event.key)) {
      event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length-1 : (index + (event.key==='ArrowDown'?1:-1) + buttons.length) % buttons.length; buttons[next]?.focus();
    } else if (event.key === 'ArrowRight') { event.preventDefault(); if (event.target.hasAttribute('aria-haspopup')) event.target.click(); }
    else if (event.key === 'ArrowLeft' && columns.length > 1) { event.preventDefault(); goBack(); }
    else if (event.key === 'Tab') popup.close(true);
  });
  return {open, close:popup.close, column, reposition:popup.reposition,
    isColumnOpen:(depth, title) => popup.visible && columns[depth]?.title === title,
    get visible() { return popup.visible; }};
}
