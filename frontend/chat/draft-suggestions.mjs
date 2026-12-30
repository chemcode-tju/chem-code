import {createAnchoredPanel} from "../components/agent-menu.mjs";
import {fileIcon} from "../workspace/files/file-actions.mjs";
import {t} from "../components/i18n.mjs";

const $ = id => document.getElementById(id);
const lower = value => value.toLocaleLowerCase();

/** Complete a token at its end. Leave paths, // templates and mail addresses alone. */
export function draftToken(text, start, end = start) {
  if (end !== start || (text[end] && !/\s/u.test(text[end]))) return null;
  const before = text.slice(0, start);
  const command = before.match(/(?:^|\n)\/([\p{L}\d_-]{0,48})$/u);
  if (command) return {kind:"command", query:command[1], start:start-command[1].length-1, end};
  const reference = before.match(/(?:^|\s)@([^@\s`]{0,180})$/u);
  if (reference) {
    const offset = start - reference[1].length - 1;
    return {kind:"reference", query:reference[1], start:offset, end, leading:!text.slice(0,offset).trim()};
  }
  return null;
}

function filterCommands(items, query) {
  const term = lower(query);
  const matches = items.filter(item =>
    lower([item.id,item.name,t(item.name),item.keywords].join(" ")).includes(term));
  function rank(item) {
    return item.id === term ? 0 : item.id.startsWith(term) ? 1 : 2;
  }
  return matches.sort((a,b) => rank(a)-rank(b));
}

export function createDraftSuggestions({field,state,commands,members,files,toast,closeMenu}) {
  const menu = document.createElement("div");
  menu.id = "draft-suggestions";
  menu.className = "agent-menu";
  menu.setAttribute("role","listbox");
  field.setAttribute("aria-autocomplete","list");
  field.setAttribute("aria-controls",menu.id);
  let current = null, options = [], selected = -1;
  const popup = createAnchoredPanel(field, menu, "start", () => {
    field.removeAttribute("aria-activedescendant");
    current = null;
    options = [];
    menu.replaceChildren();
  });

  function highlight(index) {
    if (!options.length) return;
    menu.children[selected]?.setAttribute("aria-selected","false");
    selected = (index + options.length) % options.length;
    const row = menu.children[selected];
    row.setAttribute("aria-selected","true");
    field.setAttribute("aria-activedescendant",row.id);
    row.scrollIntoView({block:"nearest"});
  }

  function references(token) {
    const term = lower(token.query);
    const people = token.leading ? members().filter(item => lower(item.name).includes(term)) : [];
    const items = people.map(({name,id}) => ({
      id:"person:" + id, name, detail:t("点名"), icon:"chat", insert:"@" + name + " ",
    }));
    for (const file of files(term)) items.push({...file, id:"file:" + file.key, icon:"document"});
    const browse = commands().find(item => item.id === "files");
    if (browse && (!term || items.length)) items.push({...browse,name:t(browse.name)});
    return items;
  }

  function show(token, manual = false) {
    if (!token || field.disabled || document.activeElement !== field) return popup.close();
    const isCommand = token.kind === "command";
    options = isCommand ? filterCommands(commands(),token.query) : references(token);
    if (!options.length) return popup.close();
    current = {token, text:field.value, navigation:state.navigation, manual};
    menu.setAttribute("aria-label",t(isCommand ? "对话命令" : "引用文件或成员"));
    menu.replaceChildren(...options.map((item,index) => {
      const row = document.createElement("div");
      row.id = "draft-option-" + index;
      row.dataset.index = String(index);
      row.setAttribute("role","option");
      row.setAttribute("aria-selected","false");
      row.innerHTML = fileIcon(item.icon);
      const title = document.createElement("span");
      title.dataset.noI18n = "";
      title.textContent = isCommand ? t(item.name) : item.name;
      row.append(title);
      const detail = document.createElement("small");
      detail.dataset.noI18n = "";
      detail.textContent = isCommand ? "/" + item.id : item.detail || "";
      row.title = [title.textContent,detail.textContent].filter(Boolean).join(" · ");
      row.append(detail);
      return row;
    }));
    selected = -1;
    popup.open();
    highlight(0);
  }

  function update() {
    show(draftToken(field.value,field.selectionStart,field.selectionEnd));
  }

  function pick(index) {
    const item = options[index];
    const selection = current;
    popup.close();
    if (!item || !selection || selection.text !== field.value || selection.navigation !== state.navigation || field.disabled) return;
    const {token, manual} = selection;
    const available = token.kind === "command" ? commands() : references(token);
    const latest = available.find(value => value.id === item.id);
    if (!latest || latest.insert !== item.insert) return toast(t("选择已变化，请重新选择。"));
    if (!manual) {
      const value = latest.insert || "";
      if (field.value.length - (token.end-token.start) + value.length > field.maxLength) {
        toast(t("草稿过长，请缩短选区。"));
        return;
      }
      field.setRangeText(value,token.start,token.end,"end");
      field.dispatchEvent(new Event("input", {bubbles:true}));
    }
    if (latest.run) latest.run();
    else field.focus({preventScroll:true});
  }

  menu.addEventListener("pointerdown", event => {if (event.pointerType === "mouse") event.preventDefault();});
  menu.addEventListener("click", event => {
    const row = event.target.closest("[data-index]");
    if (row) pick(Number(row.dataset.index));
  });
  field.addEventListener("compositionstart", () => popup.close());
  field.addEventListener("compositionend", update);
  field.addEventListener("input", event => {
    if (event.isTrusted && !event.isComposing && !event.inputType?.includes("Paste")) update();
    else popup.close();
  });
  field.addEventListener("click", () => popup.close());
  field.addEventListener("keydown", event => {
    if (!popup.visible || event.defaultPrevented || event.keyCode === 229 || event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      popup.close();
    } else if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) popup.close();
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      highlight(selected + (event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      if (!event.repeat) pick(selected);
    } else if (["ArrowLeft","ArrowRight","Home","End","PageUp","PageDown"].includes(event.key)) popup.close();
  });
  $("draft-command").addEventListener("click", () => {
    closeMenu();
    field.focus({preventScroll:true});
    show({kind:"command", query:""}, true);
  });
  return {close:() => popup.close()};
}
