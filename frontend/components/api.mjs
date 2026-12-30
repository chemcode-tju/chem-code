import {t} from "./i18n.mjs";

/** Retain structured validation details, including old-server field errors. */
export class ApiError extends Error {
  constructor(message, data, status) {
    super(message);
    this.name = "ApiError";
    this.data = data;
    this.code = data?.error?.code;
    this.status = status;
  }
}

/** Old requests cannot end a newer login. Writes always keep their own receipt policy. */
export function createApi({version = () => 0, onUnauthorized, fallback, send = globalThis.fetch} = {}) {
  return async function api(path, options = {}) {
    const started = version();
    let response;
    try {
      response = await send(path, {
        ...options, headers:{"Content-Type":"application/json", ...options.headers},
      });
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      throw new ApiError(t("暂时无法连接本地服务，请检查服务是否正在运行。"), null, 0);
    }
    if (response.status === 204) return null;
    const data = await response.json().catch(error => {
      if (error?.name === "AbortError") throw error;
      if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
        throw new ApiError(t("响应不完整，请重试。"), null, 0);
      }
      return null;
    });
    if (response.ok) return data;
    const message = data?.error?.message || data?.result?.message || fallback ||
      (response.status === 422 ? "输入格式有误，请检查后再试。" : "请求未能完成，请稍后重试。");
    const failure = new ApiError(t(message), data, response.status);
    if (response.status === 401 && started === version()) onUnauthorized?.(failure);
    throw failure;
  };
}
