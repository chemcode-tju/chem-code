/** Decorative sprite only. The button or link supplies its localized accessible name. */
export function icon(name) {
  if (!/^[a-z0-9-]+$/.test(name)) return "";
  return `<svg class="icon" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-${name}"/></svg>`;
}
