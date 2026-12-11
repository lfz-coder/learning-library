export async function api<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method, signal, headers: data === undefined ? undefined : {'Content-Type':'application/json'},
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || result === null) {
    throw new Error(result?.error || '本地服务请求失败（' + response.status + '）')
  }
  return result as T
}
