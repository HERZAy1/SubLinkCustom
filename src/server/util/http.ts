/**
 * HTTP helpers shared by every route: JSON body/query validation with zod and a
 * single error shape (`{error, detail}`) for the UI.
 */
import type { Context } from 'hono';
import { z } from 'zod';

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 500,
    readonly code: string,
    readonly detail?: string,
  ) {
    super(code);
    this.name = 'HttpError';
  }
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : 'body';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

/** Parse + validate a JSON request body. Throws `HttpError(400)` on failure. */
export async function parseJsonBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
): Promise<z.infer<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, 'invalid_json', '请求体必须是 JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'invalid_body', formatZodError(parsed.error));
  return parsed.data;
}

/** Like `parseJsonBody`, but an empty body yields `undefined` (optional payloads). */
export async function parseOptionalJsonBody<S extends z.ZodTypeAny>(
  c: Context,
  schema: S,
): Promise<z.infer<S> | undefined> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    throw new HttpError(400, 'invalid_body', '无法读取请求体');
  }
  if (text.trim() === '') return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', '请求体必须是 JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'invalid_body', formatZodError(parsed.error));
  return parsed.data;
}

/** Validate query parameters against a zod schema. */
export function parseQuery<S extends z.ZodTypeAny>(c: Context, schema: S): z.infer<S> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw new HttpError(400, 'invalid_query', formatZodError(parsed.error));
  return parsed.data;
}

/** Normalize any thrown value into an `HttpError`. */
export function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new HttpError(500, 'internal_error', message);
}
