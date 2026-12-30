import {escapeHtml as esc} from "../../components/core.mjs";
import {fileIcon} from "./file-actions.mjs";
import {t} from "../../components/i18n.mjs";

/** Keep extensions readable when names in a list or message run out of space. */
export function entryLabel(name, folder = false) {
  name = String(name ?? "");
  const parts = folder ? null : name.match(/^(.+?)(\.[a-z0-9]{1,10}(?:\.(?:gz|bz2|xz|zst))?)$/i);
  if (!parts) return `<span>${esc(name)}</span>`;
  return `<span class="file-stem"><span>${esc(parts[1])}</span><span>${esc(parts[2])}</span></span>`;
}

/** Plain clicks open a preview. Keep a real URL for the system link menu. */
export function fileLink(file, hint = file.name) {
  const id = esc(file.id), name = esc(file.name);
  const url = `/api/files/${encodeURIComponent(file.id)}`;
  return `<a class="file-open" href="${url}" download="${name}" data-preview-attachment="${id}"
    data-preview-name="${name}" title="${esc(hint)}" data-no-i18n>${entryLabel(file.name)}</a>`;
}

export function downloadAction(file) {
  const label = esc(t("下载")), name = esc(file.name);
  const url = `/api/files/${encodeURIComponent(file.id)}`;
  return `<a class="file-action" href="${url}" download="${name}" title="${label}"
    aria-label="${label} · ${name}">${fileIcon("download")}</a>`;
}
