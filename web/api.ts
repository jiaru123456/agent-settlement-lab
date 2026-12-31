/** Browser only sees a session token. Gateway and model credentials stay on the server. */
export async function request<T>(path: string, payload?: object): Promise<T> {
  const token = sessionStorage.getItem("rl_token");
  const hasBody = payload !== undefined;
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = "Bearer " + token;
  if (hasBody) headers["Content-Type"] = "application/json";
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(path, {
      method: hasBody ? "POST" : "GET",
      body: hasBody ? JSON.stringify(payload) : undefined,
      headers,
      cache: "no-store",
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) {
      if (
        response.status === 401 &&
        path !== "/api/login" &&
        token &&
        token === sessionStorage.getItem("rl_token")
      )
        window.dispatchEvent(new Event("rl:expired"));
      const data = await response.json().catch(() => null);
      throw new Error(
        typeof data?.detail === "string"
          ? data.detail
          : "请求失败，状态码 " + response.status,
      );
    }
    if (path === "/api/template" || path === "/api/topup")
      return (await response.text()) as T;
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error("响应超时，请刷新批次确认结果");
    if (error instanceof TypeError)
      throw new Error("无法连接本地服务，请检查服务是否运行");
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}
