import { describe, expect, it } from 'vitest';
import { AppError, invalid, notFound } from './errors.ts';

describe('errors', () => {
  it('serialises to the API error shape', () => {
    expect(notFound('Table not found. Check the code.').toJSON()).toEqual({ error: { code: 'not_found', message: 'Table not found. Check the code.' } });
    const e = invalid({ gstin: 'Enter a 15-character GSTIN.' });
    expect(e.status).toBe(422);
    expect(e.toJSON().error.fields).toEqual({ gstin: 'Enter a 15-character GSTIN.' });
    expect(e).toBeInstanceOf(AppError);
  });
});
