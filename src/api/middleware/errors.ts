import type { ErrorHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { isAppError } from '../../core/errors.ts';

export const errorHandler: ErrorHandler = (err, c) => {
  if (isAppError(err)) {
    return c.json(err.toJSON(), err.status as ContentfulStatusCode);
  }

  if (err instanceof SyntaxError) {
    return c.json(
      {
        error: {
          code: 'invalid_json',
          message: 'The request body is not valid JSON. Check the syntax and try again.',
        },
      },
      400,
    );
  }

  console.error('Unhandled API error:', err);
  return c.json(
    {
      error: {
        code: 'internal_error',
        message: 'Something went wrong on our side. Please try again.',
      },
    },
    500,
  );
};
