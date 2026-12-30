import type { Context, MiddlewareHandler } from 'hono';
import { AppEnvironment } from '../types/env';

export const DB_UNAVAILABLE_BODY = {
  error: 'Database (D1) is not configured for this deployment',
  code: 'DB_UNAVAILABLE',
  retryable: false,
} as const;

export const d1UnavailableResponse = (c: Context<AppEnvironment>) => {
  return c.json(DB_UNAVAILABLE_BODY, 503);
};

export const requireD1: MiddlewareHandler<AppEnvironment> = async (c, next) => {
  if (!c.env.DB) {
    return d1UnavailableResponse(c);
  }
  await next();
};
