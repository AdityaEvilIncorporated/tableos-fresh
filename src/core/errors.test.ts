import { describe, expect, it } from 'vitest';
import { AppError, isAppError, notFound, validationError } from './errors.ts';

describe('AppError', () => {
  it('serializes to standard JSON error shape', () => {
    const err = new AppError(409, 'duplicate_code', 'Outlet code DEMO is already in use.');
    expect(isAppError(err)).toBe(true);
    expect(err.status).toBe(409);
    expect(err.toJSON()).toEqual({
      error: {
        code: 'duplicate_code',
        message: 'Outlet code DEMO is already in use.',
      },
    });
  });

  it('includes fields on 422 validation errors', () => {
    const err = validationError('FSSAI number must be 14 digits.', {
      fssai: 'FSSAI number must be 14 digits.',
    });
    expect(err.status).toBe(422);
    expect(err.toJSON()).toEqual({
      error: {
        code: 'validation_error',
        message: 'FSSAI number must be 14 digits.',
        fields: { fssai: 'FSSAI number must be 14 digits.' },
      },
    });
  });

  it('creates notFound errors with 404 status', () => {
    const err = notFound();
    expect(err.status).toBe(404);
    expect(err.code).toBe('not_found');
  });
});
