import { describe, expect, it } from 'vitest';
import { connectionBudget, poolSizes } from './pg.ts';

describe('connection pools', () => {
  it('defaults fit a 50-connection Cloud SQL instance at 4 instances with 10 spare', () => {
    const b = connectionBudget(50, {});
    expect(poolSizes({})).toEqual({ app: 6, owner: 3 });
    expect(b).toMatchObject({ instances: 4, perInstance: 9, worstCase: 36, ok: true });
  });
  it('warns when pools could exceed max_connections', () => {
    const b = connectionBudget(50, { DB_POOL_APP: '10', DB_POOL_OWNER: '5', MAX_INSTANCES: '4' });
    expect(b.ok).toBe(false);
    expect(b.message).toContain('4 instances × 15 = 60');
  });
  it('ignores bad values', () => {
    expect(poolSizes({ DB_POOL_APP: 'x', DB_POOL_OWNER: '-1' })).toEqual({ app: 6, owner: 3 });
  });
});
