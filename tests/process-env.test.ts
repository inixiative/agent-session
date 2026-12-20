import { describe, expect, test } from 'bun:test';
import { buildStrippedEnv, inheritedProcessEnv } from '../src/process-env';

describe('process-env helpers', () => {
  test('inheritedProcessEnv coerces non-string values and drops undefined and null', () => {
    const snapshot = inheritedProcessEnv({
      STR: 'hello',
      NUM: 42,
      BOOL: true,
      NIL: null,
      UNDEF: undefined,
    });
    expect(snapshot).toEqual({
      STR: 'hello',
      NUM: '42',
      BOOL: 'true',
    });
  });

  test('buildStrippedEnv merges overrides and forced entries, strips exact and regex keys, and omits undefined', () => {
    const env = process.env as Record<string, unknown>;
    try {
      env.__AS_STRIP_KEEP__ = '7';
      env.__AS_STRIP_PASS__ = 'inherited';
      env.__AS_STRIP_EXACT__ = 'secret';
      env.__AS_STRIP_PREFIX_KEY__ = 'secret2';

      const result = buildStrippedEnv(
        {
          __AS_STRIP_KEEP__: undefined,
          __AS_STRIP_OVERRIDE__: 'ok',
          __AS_STRIP_EXACT__: 'still-stripped',
          DISABLE_AUTOUPDATER: '0',
        },
        ['__AS_STRIP_EXACT__', /^__AS_STRIP_PREFIX_/],
        { DISABLE_AUTOUPDATER: '1' },
      );

      expect('__AS_STRIP_KEEP__' in result).toBe(false);
      expect('__AS_STRIP_EXACT__' in result).toBe(false);
      expect('__AS_STRIP_PREFIX_KEY__' in result).toBe(false);
      expect(result.__AS_STRIP_PASS__).toBe('inherited');
      expect(result.__AS_STRIP_OVERRIDE__).toBe('ok');
      expect(result.DISABLE_AUTOUPDATER).toBe('1');

      const isolated = buildStrippedEnv(
        { HOME: '/tmp/isolated', __AS_STRIP_EXACT__: 'still-stripped' },
        ['__AS_STRIP_EXACT__'],
        { DISABLE_AUTOUPDATER: '1' },
        false,
      );
      expect(isolated).toEqual({ HOME: '/tmp/isolated', DISABLE_AUTOUPDATER: '1' });
    } finally {
      delete env.__AS_STRIP_KEEP__;
      delete env.__AS_STRIP_PASS__;
      delete env.__AS_STRIP_EXACT__;
      delete env.__AS_STRIP_PREFIX_KEY__;
    }
  });
});
