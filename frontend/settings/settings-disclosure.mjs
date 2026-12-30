/** One accessible disclosure for installed agents and knowledge packages.
 * Service names and descriptions are data, even if they match a UI label. */
export function settingsDisclosure(title, description, {backend, status} = {}) {
  const card = document.createElement("details");
  card.className = "agent-row";
  card.innerHTML = `<summary>
    <span class="agent-identity" data-no-i18n><strong></strong><span class="agent-model"></span></span>
    <svg class="icon disclosure" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-chevron"/></svg>
  </summary><div class="agent-fields"></div>`;
  const summary = card.querySelector("summary");
  const heading = summary.querySelector("strong");
  const detail = summary.querySelector(".agent-model");
  heading.textContent = heading.title = title;
  detail.textContent = detail.title = description;
  if (backend) {
    summary.insertAdjacentHTML("afterbegin", backend === "antigravity"
      ? '<img src="/assets/design/antigravity.svg" class="agent-logo" alt="">'
      : '<svg class="icon agent-logo" aria-hidden="true"><use href="/assets/design/ui-icons.svg#i-gpt"/></svg>');
  }
  if (status) {
    const state = document.createElement("span");
    state.className = "plugin-state";
    state.textContent = status;
    summary.lastElementChild.before(state);
  }
  return {card,body:card.querySelector(".agent-fields")};
}
