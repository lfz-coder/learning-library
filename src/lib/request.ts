import { backendApi } from './backend'

export async function api<T>(path: string, method = 'GET', data?: unknown, signal?: AbortSignal): Promise<T> {
  return backendApi<T>(path, method, data, signal)
}
