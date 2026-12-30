import {createAnchoredPanel} from "../components/agent-menu.mjs";
import {t} from "../components/i18n.mjs";

const $ = id => document.getElementById(id);

/** All attachment paths use the same transfer, bound to the visible draft. */
export function bindAttachmentInput({upload, toast, available}) {
  const picker = $("file-picker");
  const menu = $("composer-upload-menu");
  const trigger = $("composer-add");
  const field = $("message-input");
  const workspace = $("chat-form").closest(".chat-workspace");
  const drop = $("attachment-drop");
  const panel = createAnchoredPanel(trigger, menu, "start");
  const eligible = () => !trigger.disabled && !workspace.closest("[hidden],[inert]") && available();
  const buttons = () => [...menu.querySelectorAll("button:enabled")].filter(button => button.getClientRects().length);

  function openMenu() {
    if (!eligible()) return;
    panel.open();
    buttons()[0]?.focus({preventScroll:true});
  }

  function choose() {
    panel.close(true);
    if (eligible()) picker.click();
  }

  trigger.addEventListener("click", () => panel.visible ? panel.close() : openMenu());
  trigger.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" || event.isComposing) return;
    event.preventDefault();
    openMenu();
  });
  menu.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.isComposing) return;
    const items = buttons();
    const i = items.indexOf(document.activeElement);
    const keys = {ArrowUp:i - 1, ArrowDown:i + 1, Home:0, End:items.length - 1};
    if (!Object.hasOwn(keys, event.key) || !items.length) return;
    event.preventDefault();
    items[(keys[event.key] + items.length) % items.length].focus();
  });
  menu.querySelector("[data-upload]").addEventListener("click", choose);
  menu.querySelector("[data-open-inspector]").addEventListener("click", () => panel.close());
  picker.addEventListener("change", () => {
    const files = [...picker.files];
    picker.value = "";
    if (files.length && eligible()) void upload(files);
  });

  // Preserve normal paste from formatted documents. No clipboard reads in the background.
  field.addEventListener("paste", event => {
    const data = event.clipboardData;
    if (event.defaultPrevented || !data?.files.length || data.getData("text/plain")) return;
    event.preventDefault();
    if (!eligible()) return toast(t("当前不能添加附件，请稍后重试。"));
    void upload([...data.files]);
  });
  const filesDragged = event => Array.from(event.dataTransfer?.types || []).includes("Files");
  const clearDrop = () => { drop.hidden = true; };
  workspace.addEventListener("dragover", event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    drop.hidden = !eligible();
    event.dataTransfer.dropEffect = drop.hidden ? "none" : "copy";
  });
  workspace.addEventListener("dragleave", event => {
    if (!workspace.contains(event.relatedTarget)) clearDrop();
  });
  workspace.addEventListener("drop", event => {
    clearDrop();
    if (!filesDragged(event)) return;
    event.preventDefault();
    if (!eligible()) return toast(t("当前不能添加附件，请稍后重试。"));
    const directories = [...(event.dataTransfer.items || [])].some(item => item.webkitGetAsEntry?.()?.isDirectory);
    if (directories) return toast(t("请拖入文件，文件夹可在工作目录中打开。"));
    const files = [...event.dataTransfer.files];
    if (!files.length) return;
    panel.close();
    field.focus({preventScroll:true});
    void upload(files);
  });
  window.addEventListener("blur", clearDrop);
  window.addEventListener("dragend", clearDrop);
  return {
    choose,
    closeMenu(focus = false) {
      clearDrop();
      panel.close(focus);
    },
  };
}
