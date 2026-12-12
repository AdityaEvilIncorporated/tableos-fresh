export interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
    fields?: Record<string, string>;
  };
}

export class AppError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly fields?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    fields?: Record<string, string>,
  ) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    if (fields && Object.keys(fields).length > 0) {
      this.fields = fields;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }

  toJSON(): ErrorResponseBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.fields ? { fields: this.fields } : {}),
      },
    };
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export function badRequest(message: string, code = 'bad_request'): AppError {
  return new AppError(400, code, message);
}

export function unauthorized(message: string, code = 'unauthorized'): AppError {
  return new AppError(401, code, message);
}

export function forbidden(message: string, code = 'forbidden'): AppError {
  return new AppError(403, code, message);
}

export function notFound(
  message = 'The requested resource was not found.',
  code = 'not_found',
): AppError {
  return new AppError(404, code, message);
}

export function conflict(message: string, code = 'conflict'): AppError {
  return new AppError(409, code, message);
}

export function validationError(
  message: string,
  fields?: Record<string, string>,
  code = 'validation_error',
): AppError {
  return new AppError(422, code, message, fields);
}

export function tooManyRequests(message: string, code = 'too_many_requests'): AppError {
  return new AppError(429, code, message);
}
