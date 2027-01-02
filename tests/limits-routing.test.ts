import { describe, expect, test } from 'bun:test';
import {
  type CandidateRequest,
  claudeRateLimitSnapshot,
  claudeUsageSnapshot,
  codexLimitSnapshot,
  DEFAULT_STRATEGY,
  fullWindowsResetAt,
  geminiUsageSnapshot,
  limitUtilization,
  mergeLimits,
  type OrderBy,
  probeGeminiLimits,
  probeLimits,
  ROUTING_STRATEGIES,
  type RoutingField,
  type RoutingStrategy,
  rankCandidates,
  rankSubscriptionAccounts,
  repositoryIdentity,
  resolveOrdering,
  type SortDir,
  type SubscriptionCandidate,
} from '../src';

describe('limit snapshots', () => {
  test('Codex read result keeps the main bucket, converts seconds and never reads account identity', () => {
    const s = codexLimitSnapshot(
      {
        accountId: 'PRIVATE-ACCOUNT',
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          planType: 'pro',
          primary: { usedPercent: 81, windowDurationMins: 10080, resetsAt: 1_790_624_333 },
          secondary: null,
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            planType: 'pro',
            primary: { usedPercent: 81, windowDurationMins: 10080, resetsAt: 1_790_624_333 },
          },
          spark: { limitId: 'spark', primary: { usedPercent: 100 } },
        },
      },
      'poll',
      5,
    );
    expect(s).toEqual({
      runtime: 'codex',
      source: 'poll',
      observedAt: 5,
      blocked: false,
      plan: 'pro',
      windows: [
        { id: 'primary', usedPercent: 81, resetsAt: 1_790_624_333_000, windowMinutes: 10080 },
      ],
    });
    expect(JSON.stringify(s)).not.toContain('PRIVATE');
  });

  test('Codex reached type or refused ordinary usage is blocked; a model-specific update is ignored', () => {
    expect(
      codexLimitSnapshot(
        {
          rateLimits: { primary: { usedPercent: 40 }, rateLimitReachedType: 'rate_limit_reached' },
        },
        'stream',
      )?.blocked,
    ).toBe(true);
    expect(
      codexLimitSnapshot(
        { ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 40 } } },
        'poll',
      )?.blocked,
    ).toBe(true);
    expect(
      codexLimitSnapshot(
        { rateLimits: { limitId: 'spark', primary: { usedPercent: 99 } } },
        'stream',
      ),
    ).toBeUndefined();
  });

  test('Claude stream event: fractions become percentages, rejection without overage blocks', () => {
    const allowed = claudeRateLimitSnapshot(
      {
        status: 'allowed',
        resetsAt: 100,
        rateLimitType: 'five_hour',
        overageStatus: 'rejected',
        unifiedWindows: {
          five_hour: { utilization: 0.6, resetsAt: 100 },
          seven_day: { utilization: 0.46, resetsAt: 200 },
        },
      },
      1,
    );
    expect(allowed).toMatchObject({
      runtime: 'claude',
      source: 'stream',
      blocked: false,
      windows: [
        { id: 'five_hour', usedPercent: 60, resetsAt: 100_000 },
        { id: 'seven_day', usedPercent: 46, resetsAt: 200_000 },
      ],
    });
    expect(
      claudeRateLimitSnapshot({
        status: 'rejected',
        rateLimitType: 'seven_day',
        utilization: 1,
        resetsAt: 9,
      }),
    ).toMatchObject({ blocked: true, reachedType: 'seven_day' });
    expect(
      claudeRateLimitSnapshot({
        status: 'rejected',
        rateLimitType: 'seven_day',
        utilization: 1,
        overageStatus: 'allowed',
      })?.blocked,
    ).toBe(false);
  });

  test('Claude get_usage: percentages, ISO resets, model-scoped weeklies and no account fields', () => {
    const s = claudeUsageSnapshot(
      {
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 61, resets_at: '2026-09-24T03:59:59Z' },
          seven_day: { utilization: 46, resets_at: '2026-09-29T22:59:59Z' },
          seven_day_opus: { utilization: 12, resets_at: null },
          seven_day_sonnet: null,
          tangelo: { utilization: 99 },
        },
        email: 'PRIVATE@example.com',
      },
      3,
    );
    expect(s?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ['five_hour', 61],
      ['seven_day', 46],
      ['seven_day_opus', 12],
    ]);
    expect(s?.plan).toBe('max');
    expect(JSON.stringify(s)).not.toContain('PRIVATE');
    expect(claudeUsageSnapshot({ rate_limits_available: false })).toBeUndefined();
  });

  test('merge upserts sparse stream windows, keeps reset times, and a poll replaces', () => {
    const base = claudeUsageSnapshot(
      {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 10, resets_at: '2026-09-24T03:00:00Z' },
          seven_day: { utilization: 20, resets_at: '2026-09-29T03:00:00Z' },
        },
      },
      1,
    )!;
    const merged = mergeLimits(base, {
      runtime: 'claude',
      source: 'stream',
      observedAt: 2,
      windows: [{ id: 'five_hour', usedPercent: 30 }],
    });
    expect(merged.windows.find((w) => w.id === 'five_hour')).toMatchObject({
      usedPercent: 30,
      resetsAt: Date.parse('2026-09-24T03:00:00Z'),
    });
    expect(merged.windows).toHaveLength(2);
    expect(merged.observedAt).toBe(2);
    const blocked = mergeLimits(merged, {
      runtime: 'claude',
      source: 'stream',
      observedAt: 3,
      windows: [],
      blocked: true,
      reachedType: 'five_hour',
    });
    expect(blocked).toMatchObject({ blocked: true, reachedType: 'five_hour' });
    expect(
      mergeLimits(blocked, { runtime: 'claude', source: 'stream', observedAt: 4, windows: [] })
        .blocked,
    ).toBe(true);
    expect(mergeLimits(blocked, { ...base, observedAt: 5 }).blocked).toBeUndefined();
    expect(limitUtilization(merged, 0)).toBe(30);
  });

  test('Gemini agy usage parses piped ISO output, inverts remaining %, dedupes by id, ignores third-party rows', () => {
    const piped = [
      'Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-20T17:24:51Z',
      'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-17T19:07:00Z',
      'Claude and GPT models\tWeekly Limit Remaining\t10%',
      'Claude and GPT models\tFive Hour Limit Remaining\t0%',
    ].join('\n');
    expect(geminiUsageSnapshot(piped, 42)).toEqual({
      runtime: 'gemini',
      source: 'poll',
      observedAt: 42,
      blocked: false,
      windows: [
        {
          id: 'weekly',
          usedPercent: 35,
          resetsAt: Date.parse('2026-12-20T17:24:51Z'),
          windowMinutes: 10_080,
        },
        {
          id: 'five_hour',
          usedPercent: 2,
          resetsAt: Date.parse('2026-12-17T19:07:00Z'),
          windowMinutes: 300,
        },
      ],
    });

    // Fresh/Workspace row without a reset timestamp still keeps windowMinutes and blocks at 0% remaining.
    const noReset = [
      'Gemini Models\tWeekly Limit Remaining\t0%',
      'Gemini Models\tFive Hour Limit Remaining\t75%',
      'Gemini Models\tFive Hour Limit Remaining\t80%',
    ].join('\n');
    expect(geminiUsageSnapshot(noReset, 7)).toEqual({
      runtime: 'gemini',
      source: 'poll',
      observedAt: 7,
      blocked: true,
      windows: [
        { id: 'weekly', usedPercent: 100, windowMinutes: 10_080 },
        { id: 'five_hour', usedPercent: 20, windowMinutes: 300 },
      ],
    });
    expect(
      geminiUsageSnapshot('Claude and GPT models\tWeekly Limit Remaining\t50%'),
    ).toBeUndefined();
  });

  test('probeGeminiLimits reads agy usage via spawn and catches synchronous spawn failures', async () => {
    const mockSpawn = () => {
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'Gemini Models\tFive Hour Limit Remaining\t88%\t2026-12-17T19:07:00Z\n',
            ),
          );
          controller.close();
        },
      });
      return {
        stdin: { write() {}, end() {} },
        stdout,
        stderr: new ReadableStream({
          start(c) {
            c.close();
          },
        }),
        exited: Promise.resolve(0),
        kill() {},
      };
    };
    const snap = await probeGeminiLimits({ spawn: mockSpawn as never });
    expect(snap).toMatchObject({
      runtime: 'gemini',
      source: 'poll',
      blocked: false,
      windows: [{ id: 'five_hour', usedPercent: 12, windowMinutes: 300 }],
    });
    const missing = await probeGeminiLimits({
      spawn: (() => {
        throw new Error('ENOENT');
      }) as never,
    });
    expect(missing).toBeUndefined();
    expect(typeof probeLimits).toBe('function');
  });

  test('probeGeminiLimits strips competing and nested Antigravity harness env vars', async () => {
    const keys = [
      'GEMINI_HOME',
      'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
      'AGY_ACP_FORCE_FILE_STORAGE',
      'ANTIGRAVITY_APP_DATA_DIR',
      'GEMINI_API_KEY',
    ] as const;
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) process.env[k] = `leaked-${k}`;
    let seenEnv: Record<string, string | undefined> = {};
    try {
      const snap = await probeGeminiLimits({
        spawn: ((_argv: string[], opts: { env: Record<string, string | undefined> }) => {
          seenEnv = opts.env;
          return {
            stdin: { write() {}, end() {} },
            stdout: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('Gemini Models\tWeekly Limit Remaining\t95%\n'),
                );
                controller.close();
              },
            }),
            stderr: new ReadableStream({ start: (c) => c.close() }),
            exited: Promise.resolve(0),
            kill() {},
          };
        }) as never,
      });
      expect(snap?.windows[0]).toMatchObject({ id: 'weekly', usedPercent: 5 });
      for (const k of keys) expect(seenEnv[k]).toBeUndefined();
      expect(seenEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1');
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

// Draft tests from foundry-jev-routing a60c664, unchanged in substance.
const request = {
  repository: 'git@github.com:inixiative/kingdom.git',
  runtime: 'codex' as const,
  model: 'worker',
  effort: 'medium',
  now: 1000,
  maximumObservationAgeMs: 500,
};
const routes = [
  {
    repository: 'https://github.com/inixiative/kingdom',
    organizationId: 'org',
    preferredAccountId: 'owner',
  },
];
const account = (id: string, percent: number): SubscriptionCandidate => ({
  id,
  organizationIds: ['org'],
  runtime: 'codex',
  authentication: 'subscription',
  enabled: true,
  models: { worker: ['medium'] },
  activeRuns: 0,
  concurrencyLimit: 1,
  windows: [{ usedPercent: percent, reservedPercent: 0, observedAt: 900, resetsAt: 2000 }],
});
const rank = (accounts: SubscriptionCandidate[]) =>
  rankSubscriptionAccounts(request, routes, accounts).candidates.map((a) => a.accountId);

describe('repository subscription routing (ported draft)', () => {
  test('SSH and HTTPS aliases map identically without giving forks authority', () => {
    expect(repositoryIdentity('ssh://git@github.com/Inixiative/Kingdom.git')).toBe(
      repositoryIdentity(request.repository),
    );
    expect(() =>
      rankSubscriptionAccounts(
        { ...request, repository: 'https://github.com/elsewhere/kingdom' },
        routes,
        [],
      ),
    ).toThrow('ownership');
    expect(() =>
      rankSubscriptionAccounts({ ...request, organizationId: 'other' }, routes, []),
    ).toThrow('conflicts');
    expect(() => rankSubscriptionAccounts(request, [...routes, ...routes], [])).toThrow(
      'ambiguous',
    );
  });
  test('rejects local, credential-bearing and ambiguous paths', () => {
    for (const value of [
      '/tmp/repo',
      'file:///tmp/repo',
      'https://user:secret@github.com/a/b',
      'https://github.com/a/b?key=x',
      'https://github.com/a/%62',
    ])
      expect(() => repositoryIdentity(value)).toThrow();
  });
  test('owner fills a quartile, lower quartiles then take spillover', () => {
    expect(rank([account('owner', 24), account('spare', 0)])).toEqual(['owner', 'spare']);
    for (const boundary of [25, 50, 75])
      expect(rank([account('owner', boundary), account('spare', boundary - 1)])).toEqual([
        'spare',
        'owner',
      ]);
    expect(rank([account('owner', 100), account('spare', 75)])).toEqual(['spare']);
    expect(
      rankSubscriptionAccounts({ ...request, ordering: 'owner-first' }, routes, [
        account('owner', 99),
        account('spare', 0),
      ]).candidates[0]!.accountId,
    ).toBe('owner');
  });
  test('spillover cannot widen organization, runtime, model or authentication grants', () => {
    const wrongOrg = { ...account('foreign', 0), organizationIds: ['other'] };
    expect(
      rank([
        wrongOrg,
        { ...account('paid', 0), authentication: 'api-key' },
        { ...account('other-runtime', 0), runtime: 'claude' },
        { ...account('wrong-model', 0), models: { other: ['medium'] } },
        account('owner', 70),
      ]),
    ).toEqual(['owner']);
  });
  test('unknown, stale, future and reset-crossing observations are excluded', () => {
    for (const patch of [
      { usedPercent: null },
      { usedPercent: NaN },
      { observedAt: 499 },
      { observedAt: 1001 },
      { resetsAt: 1000 },
      { reservedPercent: -1 },
    ]) {
      const a = account('owner', 0);
      a.windows = [{ ...a.windows[0]!, ...patch }];
      expect(rank([a])).toEqual([]);
    }
  });
  test('limiting usage window and retained reservations count; occupied profiles are excluded', () => {
    const a = account('owner', 0);
    a.windows = [
      ...a.windows,
      { usedPercent: 49, reservedPercent: 1, observedAt: 900, resetsAt: 3000 },
    ];
    expect(rank([a, account('spare', 25)])).toEqual(['spare', 'owner']);
    expect(rank([{ ...a, activeRuns: 1 }, account('spare', 25)])).toEqual(['spare']);
    a.windows = [];
    expect(rank([a])).toEqual([]);
  });
});

describe('candidate ranking', () => {
  const base = {
    runtime: 'codex' as const,
    model: 'worker',
    effort: 'medium',
    now: 1000,
    maximumObservationAgeMs: 500,
  };
  test('pinned serves only the preferred instance and requires one', () => {
    expect(
      rankCandidates({ ...base, pinned: true, preferredId: 'owner' }, [
        account('owner', 90),
        account('spare', 0),
      ]).candidates.map((c) => c.accountId),
    ).toEqual(['owner']);
    expect(
      rankCandidates({ ...base, pinned: true, preferredId: 'owner' }, [
        account('owner', 100),
        account('spare', 0),
      ]).candidates,
    ).toEqual([]);
    expect(() => rankCandidates({ ...base, pinned: true }, [])).toThrow('preferred');
  });
  test('every exclusion has a stated reason, and blocked or cooling-down instances are excluded', () => {
    const { excluded, candidates } = rankCandidates(base, [
      { ...account('blocked', 10), blocked: true },
      { ...account('cooling', 10), unavailableUntil: 2000 },
      { ...account('off', 10), enabled: false },
      { ...account('full', 10), activeRuns: 1 },
      {
        ...account('stale', 10),
        windows: [{ usedPercent: 1, reservedPercent: 0, observedAt: 1, resetsAt: 2000 }],
      },
      { ...account('empty', 10), windows: [] },
      account('ok', 10),
    ]);
    expect(candidates.map((c) => c.accountId)).toEqual(['ok']);
    expect(excluded).toEqual({
      blocked: 'blocked',
      cooling: 'unavailable',
      off: 'disabled',
      full: 'occupied',
      stale: 'stale-observation',
      empty: 'no-observation',
    });
  });
  test('ranking is deterministic regardless of input order', () => {
    const accounts = [account('b', 10), account('a', 10), account('c', 60)];
    const first = rankCandidates(base, accounts).candidates.map((c) => c.accountId);
    expect(first).toEqual(['a', 'b', 'c']);
    expect(
      rankCandidates(base, [...accounts].reverse()).candidates.map((c) => c.accountId),
    ).toEqual(first);
  });
});

describe('flexible ordering', () => {
  const base = {
    runtime: 'codex' as const,
    model: 'worker',
    effort: 'medium',
    now: 1000,
    maximumObservationAgeMs: 500,
  };
  const tier = (id: string, priority: number, percent: number): SubscriptionCandidate => ({
    ...account(id, percent),
    priority,
  });
  const order = (request: Partial<CandidateRequest>, accounts: SubscriptionCandidate[]) =>
    rankCandidates({ ...base, ...request }, accounts).candidates.map((c) => c.accountId);

  test('resolved terms are a json-rules OrderBy and every term gains a direction', () => {
    const resolved: OrderBy = resolveOrdering('quartile-balanced');
    expect(resolved).toEqual([
      { field: 'quartile', dir: 'asc' },
      { field: 'preferred', dir: 'desc' },
      { field: 'utilization', dir: 'asc' },
    ]);
    expect(resolveOrdering()).toEqual(resolveOrdering(DEFAULT_STRATEGY));
    expect(resolveOrdering([{ field: 'headroom' }])).toEqual([{ field: 'headroom', dir: 'desc' }]);
    expect(resolveOrdering([{ field: 'priority', dir: 'desc' }])).toEqual([
      { field: 'priority', dir: 'desc' },
    ]);
  });

  test('every preset resolves and is reported back with the ranking', () => {
    for (const name of Object.keys(ROUTING_STRATEGIES) as RoutingStrategy[])
      expect(resolveOrdering(name).length).toBeGreaterThan(0);
    expect(rankCandidates(base, [account('a', 10)]).ordering).toEqual(
      resolveOrdering(DEFAULT_STRATEGY),
    );
  });

  test('priority-balanced: load decides across quartiles, priority decides within one', () => {
    expect(
      order({ ordering: 'priority-balanced' }, [tier('tier1', 0, 60), tier('tier2', 1, 10)]),
    ).toEqual(['tier2', 'tier1']);
    expect(
      order({ ordering: 'priority-balanced' }, [tier('tier1', 0, 20), tier('tier2', 1, 10)]),
    ).toEqual(['tier1', 'tier2']);
  });

  test('priority-strict: the top tier serves until excluded, then spills over', () => {
    expect(
      order({ ordering: 'priority-strict' }, [tier('tier1', 0, 99), tier('tier2', 1, 0)]),
    ).toEqual(['tier1', 'tier2']);
    const { candidates, excluded } = rankCandidates({ ...base, ordering: 'priority-strict' }, [
      tier('tier1', 0, 100),
      tier('tier2', 1, 0),
    ]);
    expect(candidates.map((c) => c.accountId)).toEqual(['tier2']);
    expect(excluded).toEqual({ tier1: 'exhausted' });
  });

  test('absent priority is 0, so prioritized and unprioritized instances order together', () => {
    expect(
      order({ ordering: 'priority-strict' }, [tier('explicit', 1, 0), account('absent', 50)]),
    ).toEqual(['absent', 'explicit']);
    expect(rankCandidates(base, [account('a', 10)]).candidates[0]!.priority).toBe(0);
  });

  test('an explicit term list routes without a named strategy', () => {
    const busy = { ...tier('busy', 0, 10), concurrencyLimit: 4, activeRuns: 3 };
    const free = { ...tier('free', 1, 90), concurrencyLimit: 4, activeRuns: 0 };
    expect(order({ ordering: [{ field: 'headroom' }] }, [busy, free])).toEqual(['free', 'busy']);
    expect(order({ ordering: [{ field: 'utilization' }] }, [busy, free])).toEqual(['busy', 'free']);
    expect(order({ ordering: [{ field: 'utilization', dir: 'desc' }] }, [busy, free])).toEqual([
      'free',
      'busy',
    ]);
    expect(rankCandidates(base, [busy]).candidates[0]!.headroom).toBe(1);
  });

  test('rank-last keeps an unreadable instance eligible but never ahead of a known one', () => {
    const unread = { ...account('unread', 0), windows: [] };
    expect(order({}, [unread, account('known', 90)])).toEqual(['known']);
    const { candidates, excluded } = rankCandidates({ ...base, unknownUtilization: 'rank-last' }, [
      unread,
      account('known', 90),
    ]);
    expect(candidates.map((c) => c.accountId)).toEqual(['known', 'unread']);
    expect(excluded).toEqual({});
    expect(candidates[1]).toMatchObject({ utilizationPercent: null, quartile: null });
    const stale = {
      ...account('stale', 0),
      windows: [{ usedPercent: 1, reservedPercent: 0, observedAt: 1, resetsAt: 2000 }],
    };
    expect(
      rankCandidates({ ...base, unknownUtilization: 'rank-last' }, [stale]).candidates[0],
    ).toMatchObject({ utilizationPercent: null });
    expect(
      rankCandidates(
        {
          ...base,
          unknownUtilization: 'rank-last',
          ordering: [{ field: 'utilization', dir: 'desc' }],
        },
        [unread, account('known', 90)],
      ).candidates.map((c) => c.accountId),
    ).toEqual(['known', 'unread']);
  });

  test('rank-last still excludes blocked, exhausted, occupied and unauthorized instances', () => {
    const { candidates, excluded } = rankCandidates(
      { ...base, organizationId: 'org', unknownUtilization: 'rank-last' },
      [
        { ...account('blocked', 10), blocked: true },
        account('exhausted', 100),
        { ...account('occupied', 10), activeRuns: 1 },
        { ...account('foreign', 10), organizationIds: ['other'] },
        { ...account('unread', 0), windows: [] },
      ],
    );
    expect(candidates.map((c) => c.accountId)).toEqual(['unread']);
    expect(excluded).toEqual({
      blocked: 'blocked',
      exhausted: 'exhausted',
      occupied: 'occupied',
      foreign: 'organization',
    });
  });

  test('pinned is eligibility, not ordering, and composes with any term list', () => {
    const { candidates, excluded } = rankCandidates(
      { ...base, pinned: true, preferredId: 'owner', ordering: 'least-used' },
      [account('owner', 90), account('spare', 0)],
    );
    expect(candidates.map((c) => c.accountId)).toEqual(['owner']);
    expect(excluded).toEqual({ spare: 'not-pinned' });
  });

  test('ordering is validated, and an unusable spec throws rather than silently reordering', () => {
    expect(() => resolveOrdering('nonsense' as RoutingStrategy)).toThrow(
      'Unknown routing strategy',
    );
    expect(() => resolveOrdering([])).toThrow('at least one term');
    expect(() => resolveOrdering([{ field: 'cost' as RoutingField }])).toThrow(
      'Unknown ordering field',
    );
    expect(() => resolveOrdering([{ field: 'priority', dir: 'up' as SortDir }])).toThrow(
      'Unknown sort direction',
    );
    expect(() => rankCandidates({ ...base, ordering: [] }, [])).toThrow('at least one term');
    expect(rankCandidates(base, [{ ...account('bad', 10), priority: NaN }]).excluded).toEqual({
      bad: 'invalid',
    });
  });

  test('every preset ranks deterministically regardless of input order', () => {
    const accounts = [tier('b', 1, 30), tier('a', 1, 30), tier('c', 0, 30), tier('d', 0, 80)];
    for (const name of Object.keys(ROUTING_STRATEGIES) as RoutingStrategy[]) {
      const first = order({ ordering: name }, accounts);
      expect(order({ ordering: name }, [...accounts].reverse())).toEqual(first);
      expect(new Set(first).size).toBe(first.length);
    }
    expect(order({ ordering: 'priority-strict' }, accounts)).toEqual(['c', 'd', 'a', 'b']);
  });
});

describe('billing', () => {
  const base = {
    runtime: 'codex' as const,
    model: 'worker',
    effort: 'medium',
    now: 1000,
    maximumObservationAgeMs: 500,
  };
  const paid = (id: string, percent: number): SubscriptionCandidate => ({
    ...account(id, percent),
    authentication: 'api-key',
  });

  test('subscription only by default: api-key capacity is excluded as billing', () => {
    const { candidates, excluded } = rankCandidates(base, [paid('paid', 0), account('sub', 80)]);
    expect(candidates.map((c) => c.accountId)).toEqual(['sub']);
    expect(excluded).toEqual({ paid: 'billing' });
  });

  test('a caller may widen billing, and widening never implies the other mode', () => {
    expect(
      rankCandidates({ ...base, allowedBilling: ['api-key'] }, [paid('paid', 0), account('sub', 0)])
        .excluded,
    ).toEqual({ sub: 'billing' });
    expect(
      rankCandidates({ ...base, allowedBilling: ['subscription', 'api-key'] }, [
        paid('paid', 10),
        account('sub', 90),
      ]).candidates.map((c) => c.accountId),
    ).toEqual(['paid', 'sub']);
    expect(() =>
      rankCandidates({ ...base, allowedBilling: [] }, [paid('paid', 0), account('sub', 0)]),
    ).toThrow('at least one billing mode');
  });

  test('widening billing does not relax any other gate', () => {
    const { candidates, excluded } = rankCandidates(
      { ...base, organizationId: 'org', allowedBilling: ['api-key'] },
      [
        { ...paid('blocked', 10), blocked: true },
        paid('exhausted', 100),
        { ...paid('occupied', 10), activeRuns: 1 },
        { ...paid('foreign', 10), organizationIds: ['other'] },
        { ...paid('wrong-model', 10), models: { other: ['medium'] } },
        { ...paid('unread', 0), windows: [] },
        paid('ok', 10),
      ],
    );
    expect(candidates.map((c) => c.accountId)).toEqual(['ok']);
    expect(excluded).toEqual({
      blocked: 'blocked',
      exhausted: 'exhausted',
      occupied: 'occupied',
      foreign: 'organization',
      'wrong-model': 'model',
      unread: 'no-observation',
    });
  });

  test('api-key capacity ranks on priority and utilization like any other', () => {
    expect(
      rankCandidates({ ...base, allowedBilling: ['api-key'], ordering: 'priority-strict' }, [
        { ...paid('tier2', 0), priority: 1 },
        { ...paid('tier1', 50), priority: 0 },
      ]).candidates.map((c) => c.accountId),
    ).toEqual(['tier1', 'tier2']);
  });
});

describe('rank-last never admits capacity it cannot prove', () => {
  const base = {
    runtime: 'codex' as const,
    model: 'worker',
    effort: 'medium',
    now: 1000,
    maximumObservationAgeMs: 500,
    unknownUtilization: 'rank-last' as const,
  };
  const windowed = (
    id: string,
    windows: SubscriptionCandidate['windows'],
  ): SubscriptionCandidate => ({ ...account(id, 0), windows });
  const fresh = { reservedPercent: 0, observedAt: 900, resetsAt: 2000 };

  test('a full readable window exhausts the instance even when another is unreadable', () => {
    for (const windows of [
      [
        { usedPercent: 100, ...fresh },
        { usedPercent: 40, reservedPercent: 0, observedAt: 900, resetsAt: 999 },
      ],
      [
        { usedPercent: 40, reservedPercent: 0, observedAt: 900, resetsAt: 999 },
        { usedPercent: 100, ...fresh },
      ],
      [
        { usedPercent: 100, ...fresh },
        { usedPercent: 40, reservedPercent: 0, observedAt: 1, resetsAt: 2000 },
      ],
    ]) {
      const { candidates, excluded } = rankCandidates(base, [windowed('owner', windows)]);
      expect(candidates).toEqual([]);
      expect(excluded).toEqual({ owner: 'exhausted' });
    }
  });

  test('a full readable window is not selected first under owner-first either', () => {
    const { candidates } = rankCandidates(
      { ...base, ordering: 'owner-first', preferredId: 'owner' },
      [
        windowed('owner', [
          { usedPercent: 100, ...fresh },
          { usedPercent: 40, reservedPercent: 0, observedAt: 900, resetsAt: 999 },
        ]),
        account('spare', 5),
      ],
    );
    expect(candidates.map((c) => c.accountId)).toEqual(['spare']);
  });

  test('a structurally impossible reading is invalid under every policy, never unknown', () => {
    for (const patch of [
      { usedPercent: 101 },
      { usedPercent: 1000 },
      { usedPercent: NaN },
      { usedPercent: -1 },
      { usedPercent: null },
      { reservedPercent: -5 },
    ]) {
      const windows = [{ usedPercent: 10, ...fresh, ...patch }];
      expect(rankCandidates(base, [windowed('bad', windows)])).toMatchObject({
        candidates: [],
        excluded: { bad: 'invalid' },
      });
      expect(
        rankCandidates({ ...base, unknownUtilization: 'exclude' }, [windowed('bad', windows)])
          .excluded,
      ).toEqual({ bad: 'invalid' });
    }
  });

  test('an over-quota reading never outranks a known one under owner-first', () => {
    expect(
      rankCandidates({ ...base, ordering: 'owner-first', preferredId: 'over' }, [
        windowed('over', [{ usedPercent: 150, ...fresh }]),
        account('spare', 80),
      ]).candidates.map((c) => c.accountId),
    ).toEqual(['spare']);
  });

  test('only genuinely missing or stale readings become unknown', () => {
    expect(
      rankCandidates(base, [windowed('stale', [{ usedPercent: 40, ...fresh, observedAt: 1 }])])
        .candidates[0],
    ).toMatchObject({ utilizationPercent: null });
    expect(rankCandidates(base, [windowed('none', [])]).candidates[0]).toMatchObject({
      utilizationPercent: null,
    });
    expect(
      rankCandidates(base, [windowed('known', [{ usedPercent: 40, ...fresh }])]).candidates[0],
    ).toMatchObject({ utilizationPercent: 40 });
  });

  test('a strategy name inherited from Object.prototype is a usage error, not a TypeError', () => {
    for (const name of ['constructor', 'hasOwnProperty', 'toString', 'valueOf', '__proto__'])
      expect(() => resolveOrdering(name as RoutingStrategy)).toThrow('Unknown routing strategy');
  });
});

describe('fullWindowsResetAt', () => {
  test('the latest reset among windows at their limit; none when nothing is full', () => {
    expect(
      fullWindowsResetAt([
        { usedPercent: 100, resetsAt: 5 },
        { usedPercent: 100, resetsAt: 9 },
        { usedPercent: 80, resetsAt: 20 },
      ]),
    ).toBe(9);
    expect(
      fullWindowsResetAt([{ usedPercent: 100 }, { usedPercent: 99, resetsAt: 3 }]),
    ).toBeUndefined();
    expect(fullWindowsResetAt([])).toBeUndefined();
    // A full window with no reset: when usage comes back is not knowable from the reading.
    expect(
      fullWindowsResetAt([{ usedPercent: 100, resetsAt: 5 }, { usedPercent: 100 }]),
    ).toBeUndefined();
  });
});
