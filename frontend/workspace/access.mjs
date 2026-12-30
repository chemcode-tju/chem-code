import {t} from "../components/i18n.mjs";

const $ = id => document.getElementById(id);

/** An unreachable local worker must never look like a request for credentials. */
export function createWorkspaceAccess({api, state, start, clear, sync}) {
  const screen = $("login-screen"), form = $("login-form"), retry = $("access-retry");
  const password = $("login-password"), error = $("login-error");
  let checking = false;

  function show({signIn = false, message = "", title = "无法连接工作空间"} = {}) {
    state.accessPending = true;
    form.hidden = !signIn;
    retry.hidden = signIn;
    $("login-title").textContent = t(signIn ? "登录工作空间" : title);
    error.textContent = t(message);
    error.hidden = !message;
    password.value = "";
    screen.hidden = false;
    document.body.classList.remove("auth-checking");
    sync();
    if (signIn) $("login-username").focus();
    else if (!checking) retry.focus();
  }

  function expired() {
    const signIn = state.auth.enabled;
    clear();
    show({signIn, message:signIn ? "登录已过期，请重新登录。" : ""});
  }

  async function open() {
    screen.hidden = true;
    state.accessPending = false;
    try {
      await start();
    } catch {
      show({title:"无法打开工作空间"});
    }
  }

  async function connect() {
    if (checking) return;
    checking = true;
    retry.disabled = true;
    retry.setAttribute("aria-busy", "true");
    try {
      // Start only after the selected backend explicitly describes its access mode.
      const status = await api("/auth/status", {signal:AbortSignal.timeout?.(10000)});
      if (typeof status?.enabled !== "boolean" || (status.enabled && status.user && !status.user.id)) {
        return show();
      }
      state.auth = status;
      if (status.enabled && !status.user) show({signIn:true});
      else await open();
    } catch {
      show();
    } finally {
      checking = false;
      retry.disabled = false;
      retry.removeAttribute("aria-busy");
      if (!screen.hidden && !retry.hidden) retry.focus();
    }
  }

  retry.addEventListener("click", connect);
  window.addEventListener("online", () => {
    if (!screen.hidden && !retry.hidden) void connect();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const submit = $("login-submit");
    if (submit.disabled || form.hidden || screen.hidden || !state.auth.enabled) return;
    submit.disabled = true;
    error.hidden = true;
    try {
      const result = await api("/auth/login", {method:"POST", body:JSON.stringify({
        username:$("login-username").value, password:password.value,
      })});
      if (!result?.user?.id) throw new Error(t("响应不完整，请重试。"));
      state.auth = {enabled:true, user:result.user};
      password.value = "";
      await open();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  return {connect, expired};
}
