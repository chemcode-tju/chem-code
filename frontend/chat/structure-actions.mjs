import {t} from "../components/i18n.mjs";
import {icon} from "../components/icons.mjs";
import {contextFiles} from "../workspace/files/files.mjs";
import {getFileBlob, inlineStructureName, isStructureName} from "../viewers/structure-links.mjs";

function structureAction() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "icon-button inline-structure";
  button.title = t("查看结构");
  button.setAttribute("aria-label", button.title);
  button.innerHTML = icon("structures");
  return button;
}

/** Only local attachment and job endpoints are eligible for a viewer action. */
export function linkStructures(root, state, viewer) {
  for (const code of root.querySelectorAll(".markdown pre > code, .user-bubble > span[data-no-i18n]")) {
    const name = inlineStructureName(code.textContent, code.className);
    if (!name) continue;
    const button = structureAction();
    button.onclick = () => viewer.open(name, () => new Blob([code.textContent], {type:"text/plain"}));
    (code.tagName === "CODE" ? code.parentElement : code).after(button);
  }
  let fileNames;
  for (const link of root.querySelectorAll(".markdown a[href]")) {
    if (!URL.canParse(link.href)) continue;
    const url = new URL(link.href);
    if (url.origin !== location.origin || !state.sessionId) continue;
    const name = link.textContent.trim(), path = url.pathname;
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    const parts = path.split("/");
    const sessionPath = "/api/automation/chat/"+state.sessionId;
    const isFile = parts.length === 4 && path.startsWith("/api/files/") && uuid.test(parts[3]);
    const isArtifact = parts.length === 8 && path.startsWith(sessionPath+"/files/structure/") && uuid.test(parts[7]);
    const isOutput = parts.length === 8 && path.startsWith(sessionPath+"/jobs/") && uuid.test(parts[6]) && parts[7] === "structure.extxyz";
    if (!isArtifact && !isOutput && !isFile) continue;
    if (isFile && !isStructureName(name)) {
      fileNames ??= new Map(state.turns.flatMap(turn => turn.files || contextFiles(turn.context))
        .map(file => [file.id, file.name]));
    }
    const filename = isStructureName(name) ? name : fileNames?.get(parts[3]);
    if (!(isFile && isStructureName(filename)) && !isArtifact && !isOutput) continue;
    const button = structureAction();
    button.onclick = () => viewer.open(isFile ? filename : "structure.extxyz", options => getFileBlob(path, options));
    link.after(button);
  }
}
