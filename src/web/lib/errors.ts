/** Error primitives shared by the API client and every page (never show raw objects). */

/** ApiError: every failed API call surfaces as this typed error instead of a raw Response. */
export class ApiError extends Error {
  readonly status: number;
  readonly detail: string | undefined;

  constructor(message: string, status = 0, detail?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

/** toErrorMessage: safe, human-readable text for anything thrown or rejected. */
export function toErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return error.detail ? `${error.message} · ${error.detail}` : error.message;
  }
  if (error instanceof Error) {
    return error.message || '发生未知错误';
  }
  if (typeof error === 'string' && error.trim()) return error;
  return '发生未知错误';
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}
