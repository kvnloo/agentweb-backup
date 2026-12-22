/**
 * ENG-764: the ASG termination guard holds an instance in `Terminating:Wait`
 * until in-flight scheduled runs have drained, then releases it.
 *
 * A false positive here would drain a HEALTHY single-instance production
 * environment, so the negative cases (off-ASG, transient IMDS blips, a single
 * unconfirmed read) matter more than the happy path.
 */

import {
  startAsgTerminationGuard,
  readTargetLifecycleState,
  TERMINATION_LIFECYCLE_HOOK_NAME,
  CONFIRMING_READS_REQUIRED,
  OFF_ASG_READS_REQUIRED,
  SLOW_POLL_EVERY_TICKS,
} from '../services/asgLifecycleGuard';

const STATE_PATH = '/latest/meta-data/autoscaling/target-lifecycle-state';
const TOKEN_PATH = '/latest/api/token';
const INSTANCE_ID_PATH = '/latest/meta-data/instance-id';

type StateReply = { status: number; body: string } | 'throw';

/**
 * Build a fake IMDS. `stateReplies` is consumed one per lifecycle-state read;
 * the last entry repeats once exhausted.
 */
function makeFetch(opts: {
  token?: string | null;
  stateReplies: StateReply[];
  instanceId?: string;
}) {
  const stateReplies = [...opts.stateReplies];
  const fetchImpl = jest.fn(async (url: string) => {
    const path = String(url).replace('http://169.254.169.254', '');

    if (path === TOKEN_PATH) {
      if (opts.token === null) return { ok: false, status: 500, text: async () => '' } as any;
      return { ok: true, status: 200, text: async () => opts.token ?? 'tok-1' } as any;
    }
    if (path === STATE_PATH) {
      const reply = stateReplies.length > 1 ? stateReplies.shift()! : stateReplies[0];
      if (reply === 'throw') throw new Error('IMDS blip');
      return { ok: reply.status === 200, status: reply.status, text: async () => reply.body } as any;
    }
    if (path === INSTANCE_ID_PATH) {
      return { ok: true, status: 200, text: async () => opts.instanceId ?? 'i-abc' } as any;
    }
    throw new Error(`unexpected IMDS path ${path}`);
  });
  return fetchImpl as unknown as typeof fetch;
}

/** Replaces setInterval so the test drives ticks by hand. */
function makeClock() {
  let tick: (() => Promise<void>) | null = null;
  let cleared = false;
  const setIntervalImpl = ((fn: any) => {
    tick = fn;
    return { unref: jest.fn() } as any;
  }) as unknown as typeof setInterval;
  const clearIntervalImpl = (() => {
    cleared = true;
  }) as unknown as typeof clearInterval;
  return {
    setIntervalImpl,
    clearIntervalImpl,
    isCleared: () => cleared,
    async advance(times = 1) {
      for (let i = 0; i < times; i++) {
        if (!tick) throw new Error('guard never registered an interval');
        await tick();
      }
    },
  };
}

const silentLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

beforeEach(() => jest.clearAllMocks());

describe('readTargetLifecycleState', () => {
  it('reports unavailable when the instance is not in an ASG (IMDS 404)', async () => {
    const fetchImpl = makeFetch({ stateReplies: [{ status: 404, body: 'Not Found' }] });

    await expect(readTargetLifecycleState(fetchImpl)).resolves.toEqual({
      state: null,
      unavailable: true,
    });
  });

  it('reports unavailable when IMDS will not issue a token', async () => {
    const fetchImpl = makeFetch({ token: null, stateReplies: [{ status: 200, body: 'InService' }] });

    await expect(readTargetLifecycleState(fetchImpl)).resolves.toEqual({
      state: null,
      unavailable: true,
    });
  });

  it('does NOT report unavailable for a transient read error', async () => {
    const fetchImpl = makeFetch({ stateReplies: ['throw'] });

    // unavailable=false keeps the guard alive to retry on the next tick.
    await expect(readTargetLifecycleState(fetchImpl)).resolves.toEqual({
      state: null,
      unavailable: false,
    });
  });

  it('returns the trimmed state for an ASG instance', async () => {
    const fetchImpl = makeFetch({ stateReplies: [{ status: 200, body: 'InService\n' }] });

    await expect(readTargetLifecycleState(fetchImpl)).resolves.toEqual({
      state: 'InService',
      unavailable: false,
    });
  });
});

describe('startAsgTerminationGuard', () => {
  function lifecycleActionNotReady(): Error & { code: string } {
    return Object.assign(
      new Error('No active Lifecycle Action found with instance ID i-dead'),
      { code: 'ValidationError' }
    );
  }

  /** Number of lifecycle-state reads the guard has made so far. */
  function stateReads(fetchImpl: typeof fetch): number {
    return (fetchImpl as unknown as jest.Mock).mock.calls.filter(([url]) => String(url).endsWith(STATE_PATH)).length;
  }

  // ENG-3228: off-ASG used to stop on the first 404. It now slows to one read a minute after
  // OFF_ASG_READS_REQUIRED reads, so a restart during a transient 404 window still recovers.
  // The invariant that matters is unchanged: off-ASG it never drains.
  it('slows to one read a minute off-ASG and never drains', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});
    const completeAction = jest.fn(async () => {});
    const fetchImpl = makeFetch({ stateReplies: [{ status: 404, body: '' }] });

    startAsgTerminationGuard(onTerminating, { fetchImpl, completeAction, logger: silentLogger, ...clock });

    // Hardcoded 2 ticks, not the constant: two 404s must not be read as "off-ASG".
    await clock.advance(2);
    expect(stateReads(fetchImpl)).toBe(2);
    expect(silentLogger.log).not.toHaveBeenCalled();
    expect(OFF_ASG_READS_REQUIRED).toBeGreaterThanOrEqual(3);

    await clock.advance(OFF_ASG_READS_REQUIRED - 2);
    expect(stateReads(fetchImpl)).toBe(OFF_ASG_READS_REQUIRED);
    expect(silentLogger.log).toHaveBeenCalledTimes(1);
    expect(silentLogger.log).toHaveBeenCalledWith(expect.stringContaining('unavailable since boot'));

    await clock.advance(SLOW_POLL_EVERY_TICKS * 3);
    expect(stateReads(fetchImpl)).toBe(OFF_ASG_READS_REQUIRED + 3);
    expect(silentLogger.log).toHaveBeenCalledTimes(1); // no log per slow read
    expect(onTerminating).not.toHaveBeenCalled();
    expect(completeAction).not.toHaveBeenCalled();
  });

  it('recovers from slow polling when a process started during a 404 window sees its state', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});
    const completeAction = jest.fn(async () => {});
    const notFound = { status: 404, body: '' };
    const fetchImpl = makeFetch({
      stateReplies: [
        ...Array.from({ length: OFF_ASG_READS_REQUIRED }, () => notFound),
        { status: 200, body: 'InService' },
        { status: 200, body: 'Terminated' },
        { status: 200, body: 'Terminated' },
      ],
    });

    startAsgTerminationGuard(onTerminating, { fetchImpl, completeAction, logger: silentLogger, ...clock });
    await clock.advance(OFF_ASG_READS_REQUIRED + SLOW_POLL_EVERY_TICKS); // one slow read: InService
    expect(stateReads(fetchImpl)).toBe(OFF_ASG_READS_REQUIRED + 1);
    expect(silentLogger.log).toHaveBeenLastCalledWith(expect.stringContaining('watching every 5s'));

    await clock.advance(2); // back to every tick: Terminated, Terminated
    expect(onTerminating).toHaveBeenCalledTimes(1);
    expect(completeAction).toHaveBeenCalledWith('i-abc');
  });

  it('does not treat an empty 200 body as proof the instance is in an ASG', async () => {
    const clock = makeClock();
    const fetchImpl = makeFetch({ stateReplies: [{ status: 200, body: '' }, { status: 404, body: '' }] });

    startAsgTerminationGuard(jest.fn(async () => {}), {
      fetchImpl,
      completeAction: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(1 + OFF_ASG_READS_REQUIRED);

    expect(silentLogger.warn).not.toHaveBeenCalled();
    expect(silentLogger.log).toHaveBeenCalledWith(expect.stringContaining('unavailable since boot'));
  });

  it('warns once per 404 episode on an ASG instance and logs the recovery', async () => {
    const clock = makeClock();
    const notFound = { status: 404, body: '' };

    startAsgTerminationGuard(jest.fn(async () => {}), {
      fetchImpl: makeFetch({
        stateReplies: [
          { status: 200, body: 'InService' },
          notFound, notFound, notFound,
          { status: 200, body: 'InService' },
          notFound,
          { status: 200, body: 'InService' },
        ],
      }),
      completeAction: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(7);

    expect(silentLogger.warn).toHaveBeenCalledTimes(2);
    expect(silentLogger.warn).toHaveBeenCalledWith(expect.stringContaining('temporarily unavailable'));
    expect(silentLogger.log).toHaveBeenCalledTimes(2);
    expect(silentLogger.log).toHaveBeenCalledWith(expect.stringContaining('available again'));
  });

  // ENG-3228, prod-verified 2026-12-01: i-0ee492fd3ec111c40 read its state for hours, hit a
  // 404 ~2 min after EB began tearing down the immutable temporary ASG, and disabled itself.
  // Its later termination then waited out the full 900s hook with no drain.
  it('keeps watching through 404s once it has seen the instance in an ASG, then still drains', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});
    const completeAction = jest.fn(async () => {});
    const notFound = { status: 404, body: '' };

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({
        stateReplies: [
          { status: 200, body: 'InService' },
          ...Array.from({ length: OFF_ASG_READS_REQUIRED * 3 }, () => notFound),
          { status: 200, body: 'Terminated' },
          { status: 200, body: 'Terminated' },
        ],
      }),
      completeAction,
      logger: silentLogger,
      ...clock,
    });

    await clock.advance(1 + OFF_ASG_READS_REQUIRED * 3);
    expect(clock.isCleared()).toBe(false);
    expect(onTerminating).not.toHaveBeenCalled();

    await clock.advance(2);
    expect(onTerminating).toHaveBeenCalledTimes(1);
    expect(completeAction).toHaveBeenCalledWith('i-abc');
  });

  it('does not count Terminated reads separated by a 404 as a confirmation', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({
        stateReplies: [
          { status: 200, body: 'Terminated' },
          { status: 404, body: '' },
          { status: 200, body: 'Terminated' },
          { status: 200, body: 'InService' },
        ],
      }),
      completeAction: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(4);

    expect(onTerminating).not.toHaveBeenCalled();
    expect(clock.isCleared()).toBe(false);
  });

  it('does not drain a healthy in-service instance', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({ stateReplies: [{ status: 200, body: 'InService' }] }),
      completeAction: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(5);

    expect(onTerminating).not.toHaveBeenCalled();
    expect(clock.isCleared()).toBe(false);
  });

  it('does not drain on a SINGLE unconfirmed Terminated read', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({ stateReplies: [{ status: 200, body: 'Terminated' }] }),
      completeAction: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    });

    // Hardcoded 1 tick, NOT derived from the constant — otherwise lowering
    // CONFIRMING_READS_REQUIRED to 1 would silently keep this test green.
    await clock.advance(1);
    expect(onTerminating).not.toHaveBeenCalled();
    expect(CONFIRMING_READS_REQUIRED).toBeGreaterThanOrEqual(2);

    await clock.advance(1);
    expect(onTerminating).toHaveBeenCalledTimes(1);
  });

  it('resets the confirmation streak when the state flaps back to InService', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({
        stateReplies: [
          { status: 200, body: 'Terminated' },
          { status: 200, body: 'InService' },
          { status: 200, body: 'Terminated' },
          { status: 200, body: 'InService' },
        ],
      }),
      completeAction: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(4);

    // Never two Terminated in a row → never drained.
    expect(onTerminating).not.toHaveBeenCalled();
  });

  it('drains then releases the instance with the pinned hook name', async () => {
    const clock = makeClock();
    const order: string[] = [];
    const onTerminating = jest.fn(async () => {
      order.push('drain');
    });
    const completeAction = jest.fn(async () => {
      order.push('complete');
    });

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({ stateReplies: [{ status: 200, body: 'Terminated' }], instanceId: 'i-dead' }),
      completeAction,
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(CONFIRMING_READS_REQUIRED);

    // Drain must complete BEFORE the instance is released.
    expect(order).toEqual(['drain', 'complete']);
    expect(completeAction).toHaveBeenCalledWith('i-dead');
    expect(clock.isCleared()).toBe(true);
    expect(TERMINATION_LIFECYCLE_HOOK_NAME).toBe('agentweb-drain-before-terminate');
  });

  it('fires only once even if further ticks land', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({ stateReplies: [{ status: 200, body: 'Terminated' }] }),
      completeAction: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(CONFIRMING_READS_REQUIRED + 3);

    expect(onTerminating).toHaveBeenCalledTimes(1);
  });

  it('still releases the instance when the drain itself throws', async () => {
    const clock = makeClock();
    const completeAction = jest.fn(async () => {});

    startAsgTerminationGuard(
      jest.fn(async () => {
        throw new Error('drain exploded');
      }),
      {
        fetchImpl: makeFetch({ stateReplies: [{ status: 200, body: 'Terminated' }] }),
        completeAction,
        logger: silentLogger,
        ...clock,
      }
    );
    await clock.advance(CONFIRMING_READS_REQUIRED);

    // A broken drain must not strand the instance in Terminating:Wait.
    expect(completeAction).toHaveBeenCalledTimes(1);
  });

  it('swallows a CompleteLifecycleAction failure (the hook times out to CONTINUE)', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({ stateReplies: [{ status: 200, body: 'Terminated' }] }),
      completeAction: jest.fn(async () => {
        throw new Error('AccessDenied: autoscaling:CompleteLifecycleAction');
      }),
      logger: silentLogger,
      ...clock,
    });

    // Must not reject — an unhandled rejection here would crash the dying instance
    // before its drain could be reported.
    await expect(clock.advance(CONFIRMING_READS_REQUIRED)).resolves.toBeUndefined();
    expect(onTerminating).toHaveBeenCalledTimes(1);
  });

  it('retries the exact AWS lifecycle-action propagation race until completion succeeds', async () => {
    const clock = makeClock();
    const sleepImpl = jest.fn(async () => {});
    const completeAction = jest
      .fn<Promise<void>, [string]>()
      .mockRejectedValueOnce(lifecycleActionNotReady())
      .mockRejectedValueOnce(lifecycleActionNotReady())
      .mockResolvedValue(undefined);
    const deps = {
      fetchImpl: makeFetch({
        stateReplies: [{ status: 200, body: 'Terminated' }],
        instanceId: 'i-dead',
      }),
      completeAction,
      sleepImpl,
      logger: silentLogger,
      ...clock,
    };

    startAsgTerminationGuard(jest.fn(async () => {}), deps);
    await clock.advance(CONFIRMING_READS_REQUIRED);

    expect(completeAction).toHaveBeenCalledTimes(3);
    expect(sleepImpl).toHaveBeenCalledTimes(2);
  });

  it('ENG-3093: completes on the first attempt after the hook opens ten minutes in, and only after the drain returned', async () => {
    const clock = makeClock();
    const HOOK_OPENS_AT_MS = 10 * 60 * 1000;
    let nowMs = 0;
    let drainReturned = false;
    const attemptTimes: number[] = [];
    const sleepImpl = jest.fn(async (delayMs: number) => {
      nowMs += delayMs;
    });
    const completeAction = jest.fn(async () => {
      expect(drainReturned).toBe(true);
      attemptTimes.push(nowMs);
      if (nowMs < HOOK_OPENS_AT_MS) throw lifecycleActionNotReady();
    });
    const onTerminating = jest.fn(async () => {
      drainReturned = true;
    });

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({
        stateReplies: [{ status: 200, body: 'Terminated' }],
        instanceId: 'i-dead',
      }),
      completeAction,
      sleepImpl,
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(CONFIRMING_READS_REQUIRED);

    // Every attempt before the hook opened failed; the first one at or after it succeeded.
    const last = attemptTimes[attemptTimes.length - 1];
    expect(last).toBeGreaterThanOrEqual(HOOK_OPENS_AT_MS);
    expect(last - HOOK_OPENS_AT_MS).toBeLessThan(15000);
    expect(attemptTimes.filter((t) => t >= HOOK_OPENS_AT_MS)).toHaveLength(1);
    expect(silentLogger.log).toHaveBeenCalledWith(
      expect.stringContaining('lifecycle action completed')
    );
    expect(silentLogger.error).not.toHaveBeenCalled();
  });

  it('bounds lifecycle-action retries to twelve minutes, then logs the hook-timeout line', async () => {
    const clock = makeClock();
    const sleepImpl = jest.fn(async () => {});
    const completeAction = jest.fn(async () => {
      throw lifecycleActionNotReady();
    });
    const deps = {
      fetchImpl: makeFetch({
        stateReplies: [{ status: 200, body: 'Terminated' }],
        instanceId: 'i-dead',
      }),
      completeAction,
      sleepImpl,
      logger: silentLogger,
      ...clock,
    };

    startAsgTerminationGuard(jest.fn(async () => {}), deps);
    await expect(clock.advance(CONFIRMING_READS_REQUIRED)).resolves.toBeUndefined();

    // This is a behavioral ceiling, intentionally not derived from production constants.
    expect(completeAction).toHaveBeenCalledTimes(49);
    expect(sleepImpl).toHaveBeenCalledTimes(48);
    const waitedMs = (sleepImpl.mock.calls as unknown as number[][]).reduce((sum, [ms]) => sum + ms, 0);
    expect(waitedMs).toBe(12 * 60 * 1000);
    expect(silentLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('the hook will time out'),
      expect.objectContaining({ code: 'ValidationError' })
    );
  });

  it('records lifecycle propagation retries before the eventual successful release', async () => {
    const clock = makeClock();
    const completeAction = jest
      .fn<Promise<void>, [string]>()
      .mockRejectedValueOnce(lifecycleActionNotReady())
      .mockResolvedValue(undefined);
    const deps = {
      fetchImpl: makeFetch({
        stateReplies: [{ status: 200, body: 'Terminated' }],
        instanceId: 'i-dead',
      }),
      completeAction,
      sleepImpl: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    };

    startAsgTerminationGuard(jest.fn(async () => {}), deps);
    await clock.advance(CONFIRMING_READS_REQUIRED);

    expect(silentLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('lifecycle action is not active yet')
    );
    expect(silentLogger.log).toHaveBeenCalledWith(
      expect.stringContaining('lifecycle action completed')
    );
  });

  it('does not retry a non-propagation completion error', async () => {
    const clock = makeClock();
    const sleepImpl = jest.fn(async () => {});
    const completeAction = jest.fn(async () => {
      throw Object.assign(new Error('not authorized'), { code: 'AccessDenied' });
    });
    const deps = {
      fetchImpl: makeFetch({
        stateReplies: [{ status: 200, body: 'Terminated' }],
        instanceId: 'i-dead',
      }),
      completeAction,
      sleepImpl,
      logger: silentLogger,
      ...clock,
    };

    startAsgTerminationGuard(jest.fn(async () => {}), deps);
    await expect(clock.advance(CONFIRMING_READS_REQUIRED)).resolves.toBeUndefined();

    expect(completeAction).toHaveBeenCalledTimes(1);
    expect(sleepImpl).not.toHaveBeenCalled();
    expect(silentLogger.error).toHaveBeenCalledTimes(1);
  });

  it('survives a transient IMDS error without disabling or draining', async () => {
    const clock = makeClock();
    const onTerminating = jest.fn(async () => {});

    startAsgTerminationGuard(onTerminating, {
      fetchImpl: makeFetch({ stateReplies: ['throw', { status: 200, body: 'InService' }] }),
      completeAction: jest.fn(async () => {}),
      logger: silentLogger,
      ...clock,
    });
    await clock.advance(3);

    expect(onTerminating).not.toHaveBeenCalled();
    expect(clock.isCleared()).toBe(false);
  });
});
