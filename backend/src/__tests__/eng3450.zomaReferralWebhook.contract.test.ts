/**
 * ENG-3450: duplicate-delivery and upstream-failure contract for zomaReferralWebhook.ts, on an in-memory ledger with injected Stripe
 * reads. No Stripe client is built and nothing is read from DynamoDB.
 *
 * Two things this module does not do, so they are not asserted here: it does not verify Stripe signatures (the Stripe webhook route
 * does, before any handler runs), and it does not answer with an error body. An upstream failure is thrown, so the route answers 5xx and
 * Stripe redelivers; the tests below pin that, and that a redelivery pays or reverses exactly once.
 */
import { createZomaReferralWebhookHandler, trialFeePriceIds } from '../services/zomaReferralWebhook';
import type { AccrualDeps } from '../services/zomaReferralAccrual';
import type { ZomaLedgerEntry } from '../services/zomaReferralLedger';

const ENV = { ...process.env };
let errorSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
let logSpy: jest.SpyInstance;

beforeEach(() => {
  process.env.ZOMA_REFERRAL_ENABLED = 'true';
  delete process.env.ZOMA_REFERRAL_PERCENT;
  delete process.env.ZOMA_REFERRAL_MONTHS;
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  process.env = { ...ENV };
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  logSpy.mockRestore();
});

const PAID = Date.parse('2026-12-10T00:00:00Z') / 1000;
const paidInvoice = {
  id: 'in_1', status: 'paid', currency: 'usd', amount_paid: 5000, total_excluding_tax: 5000, customer: 'cus_1',
  lines: { data: [{ id: 'il_plan', amount: 5000, pricing: { price_details: { price: 'price_plan' } } }] },
  status_transitions: { paid_at: PAID },
  parent: { subscription_details: { metadata: { product: 'zoma_plan', userId: 'u1' } } },
};
const issuedNote = {
  id: 'cn_1', status: 'issued', invoice: 'in_1', total_excluding_tax: 5000, created: PAID + 86400,
  lines: { data: [{ invoice_line_item: 'il_plan', amount: 5000, discount_amount: 0 }] },
};

const stripeError = (statusCode: number, code: string) => Object.assign(new Error(`stripe ${statusCode}`), { statusCode, code });

function harness(over: {
  retrieveInvoice?: jest.Mock;
  listCreditNotes?: jest.Mock;
  listCreditNoteLines?: jest.Mock;
  isZomaPlanObject?: (obj: unknown) => boolean;
  deps?: Partial<AccrualDeps>;
} = {}) {
  const rows: ZomaLedgerEntry[] = [];
  const ledger = {
    append: jest.fn(async (e: ZomaLedgerEntry) => (rows.some((r) => r.entry === e.entry) ? false : (rows.push(e), true))),
    listForReferredUser: jest.fn(async () => rows),
    listAll: jest.fn(async () => rows),
  };
  const deps: AccrualDeps = {
    config: { enabled: true, percentBps: 2000, months: 3 },
    registry: {
      create: jest.fn(),
      revoke: jest.fn(),
      get: jest.fn(async () => ({ code: 'sandra', referrerId: 's', payeeName: 'S', status: 'active' as const, createdAt: '2026-11-01T00:00:00Z', createdBy: 'a' })),
    },
    ledger,
    feePriceIds: ['price_fee'],
    getReferredUser: jest.fn(async () => ({ signupRef: 'sandra', createdAt: '2026-11-20T00:00:00Z' })),
    listPaidInvoices: jest.fn(async () => []),
    now: () => new Date('2026-12-11T00:00:00Z'),
    ...over.deps,
  } as AccrualDeps;
  const retrieveInvoice = over.retrieveInvoice ?? jest.fn(async () => paidInvoice as never);
  const listCreditNotes = over.listCreditNotes ?? jest.fn(async () => [] as never);
  const listCreditNoteLines = over.listCreditNoteLines ?? jest.fn(async () => { throw new Error('no line was missing'); });
  const handler = createZomaReferralWebhookHandler({
    isZomaPlanObject: over.isZomaPlanObject ?? (() => true),
    accrualDeps: () => deps,
    retrieveInvoice,
    listCreditNotes,
    listCreditNoteLines,
  });
  return { rows, ledger, deps, handler, retrieveInvoice, listCreditNotes, listCreditNoteLines, net: () => rows.reduce((sum, r) => sum + r.commissionCents, 0) };
}

describe('the switch is exact', () => {
  it.each(['TRUE', 'True', '1', 'yes', ' true', 'true ', ''])('ZOMA_REFERRAL_ENABLED=%p leaves every entry point dark', async (value) => {
    process.env.ZOMA_REFERRAL_ENABLED = value;
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    await h.handler.onCreditNoteVoided({ ...issuedNote, status: 'void' } as never);
    expect(h.rows).toHaveLength(0);
    expect(h.deps.getReferredUser).not.toHaveBeenCalled();
    expect(h.retrieveInvoice).not.toHaveBeenCalled();
    expect(h.listCreditNotes).not.toHaveBeenCalled();
  });

  it.each([
    ['ZOMA_REFERRAL_PERCENT', '15%'],
    ['ZOMA_REFERRAL_PERCENT', '0'],
    ['ZOMA_REFERRAL_MONTHS', '0'],
    ['ZOMA_REFERRAL_MONTHS', '13'],
    ['ZOMA_REFERRAL_MONTHS', 'three'],
  ])('enabled but %s=%p is off, and says so', async (name, value) => {
    process.env[name] = value;
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.rows).toHaveLength(0);
    expect(h.retrieveInvoice).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('referral commissions are OFF'));
  });
});

describe('duplicate deliveries', () => {
  it('invoice.paid delivered three times accrues once', async () => {
    const h = harness();
    for (let i = 0; i < 3; i += 1) await h.handler.onInvoicePaid(paidInvoice as never);
    expect(h.rows).toHaveLength(1);
    expect(h.net()).toBe(1000);
  });

  it('two concurrent invoice.paid deliveries accrue once', async () => {
    const h = harness();
    await Promise.all([h.handler.onInvoicePaid(paidInvoice as never), h.handler.onInvoicePaid(paidInvoice as never)]);
    expect(h.rows).toHaveLength(1);
    expect(h.net()).toBe(1000);
  });

  it('credit_note.created delivered three times reverses once', async () => {
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    for (let i = 0; i < 3; i += 1) await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.rows).toHaveLength(2);
    expect(h.net()).toBe(0);
  });

  it('credit_note.voided delivered three times gives the commission back once', async () => {
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    for (let i = 0; i < 3; i += 1) await h.handler.onCreditNoteVoided({ ...issuedNote, status: 'void' } as never);
    expect(h.rows).toHaveLength(3);
    expect(h.net()).toBe(1000);
  });

  it('a replayed invoice.paid re-applies a credit note already reversed without reversing it again', async () => {
    const h = harness({ listCreditNotes: jest.fn(async () => [issuedNote] as never) });
    await h.handler.onInvoicePaid(paidInvoice as never);
    expect(h.net()).toBe(0);
    await h.handler.onInvoicePaid(paidInvoice as never);
    expect(h.rows).toHaveLength(2);
    expect(h.net()).toBe(0);
  });

  it('a credit note whose invoice is given as an object is handled the same as one given by id', async () => {
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    await h.handler.onCreditNoteCreated({ ...issuedNote, invoice: { id: 'in_1' } } as never);
    expect(h.retrieveInvoice).toHaveBeenCalledWith('in_1');
    expect(h.rows).toHaveLength(2);
    expect(h.net()).toBe(0);
  });
});

describe('upstream failures are thrown so Stripe redelivers, and the redelivery lands once', () => {
  it.each([
    ['429 rate limit', stripeError(429, 'rate_limit')],
    ['500', stripeError(500, 'api_error')],
    ['503', stripeError(503, 'api_connection_error')],
    ['401', stripeError(401, 'api_key_expired')],
    ['400 that is not resource_missing', stripeError(400, 'parameter_invalid')],
  ])('credit_note.created: retrieving the invoice fails with %s', async (_name, error) => {
    const h = harness({ retrieveInvoice: jest.fn(async () => { throw error; }) });
    await expect(h.handler.onCreditNoteCreated(issuedNote as never)).rejects.toBe(error);
    expect(h.ledger.append).not.toHaveBeenCalled();
  });

  it('credit_note.voided: retrieving the invoice fails with a 500', async () => {
    const error = stripeError(500, 'api_error');
    const h = harness({ retrieveInvoice: jest.fn(async () => { throw error; }) });
    await expect(h.handler.onCreditNoteVoided({ ...issuedNote, status: 'void' } as never)).rejects.toBe(error);
    expect(h.ledger.append).not.toHaveBeenCalled();
  });

  it('only resource_missing (the invoice is gone) is swallowed, for created and voided', async () => {
    const h = harness({ retrieveInvoice: jest.fn(async () => { throw stripeError(404, 'resource_missing'); }) });
    await expect(h.handler.onCreditNoteCreated(issuedNote as never)).resolves.toBeUndefined();
    await expect(h.handler.onCreditNoteVoided({ ...issuedNote, status: 'void' } as never)).resolves.toBeUndefined();
    expect(h.ledger.listForReferredUser).not.toHaveBeenCalled();
    expect(h.ledger.append).not.toHaveBeenCalled();
  });

  it('invoice.paid: listing credit notes fails after the accrual; the retry applies the note and does not accrue twice', async () => {
    const error = stripeError(500, 'api_error');
    const listCreditNotes = jest.fn().mockRejectedValueOnce(error).mockResolvedValue([issuedNote]);
    const h = harness({ listCreditNotes });
    await expect(h.handler.onInvoicePaid(paidInvoice as never)).rejects.toBe(error);
    expect(h.net()).toBe(1000);
    await h.handler.onInvoicePaid(paidInvoice as never);
    expect(h.rows).toHaveLength(2);
    expect(h.net()).toBe(0);
  });

  it('invoice.paid: a ledger write that fails is thrown; the retry accrues once', async () => {
    const h = harness();
    h.ledger.append.mockRejectedValueOnce(new Error('dynamo down'));
    await expect(h.handler.onInvoicePaid(paidInvoice as never)).rejects.toThrow('dynamo down');
    expect(h.rows).toHaveLength(0);
    await h.handler.onInvoicePaid(paidInvoice as never);
    expect(h.rows).toHaveLength(1);
    expect(h.net()).toBe(1000);
  });

  it('credit_note.created: a ledger write that fails is thrown; the retry reverses once', async () => {
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    h.ledger.append.mockRejectedValueOnce(new Error('dynamo down'));
    await expect(h.handler.onCreditNoteCreated(issuedNote as never)).rejects.toThrow('dynamo down');
    expect(h.net()).toBe(1000);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.rows).toHaveLength(2);
    expect(h.net()).toBe(0);
  });

  it('invoice.paid: the referral code lookup failing is thrown and nothing is recorded', async () => {
    const h = harness({ deps: { registry: { create: jest.fn(), revoke: jest.fn(), get: jest.fn(async () => { throw new Error('registry down'); }) } } });
    await expect(h.handler.onInvoicePaid(paidInvoice as never)).rejects.toThrow('registry down');
    expect(h.rows).toHaveLength(0);
  });
});

describe('ENG-3827: credit_note.created is repeated after the note was voided', () => {
  const voidNote = { ...issuedNote, status: 'void' };

  it('takes no commission back when the void came before the first successful delivery', async () => {
    const listCreditNotes = jest.fn(async () => [] as never);
    const h = harness({ listCreditNotes });
    await h.handler.onInvoicePaid(paidInvoice as never);
    h.ledger.append.mockRejectedValueOnce(new Error('dynamo down'));
    await expect(h.handler.onCreditNoteCreated(issuedNote as never)).rejects.toThrow('dynamo down');
    listCreditNotes.mockResolvedValue([voidNote] as never);
    await h.handler.onCreditNoteVoided(voidNote as never);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.listCreditNotes).toHaveBeenLastCalledWith('in_1');
    expect(h.rows).toHaveLength(1);
    expect(h.net()).toBe(1000);
  });

  it('reverses a note that is still issued once, also next to another voided note', async () => {
    const h = harness({ listCreditNotes: jest.fn().mockResolvedValueOnce([]).mockResolvedValue([{ ...voidNote, id: 'cn_0' }, issuedNote]) });
    await h.handler.onInvoicePaid(paidInvoice as never);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.rows).toHaveLength(2);
    expect(h.net()).toBe(0);
  });

  it('throws and writes nothing when the state cannot be read, so that Stripe sends the event again', async () => {
    const error = stripeError(500, 'api_error');
    const h = harness({ listCreditNotes: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(error).mockResolvedValue([issuedNote]) });
    await h.handler.onInvoicePaid(paidInvoice as never);
    await expect(h.handler.onCreditNoteCreated(issuedNote as never)).rejects.toBe(error);
    expect(h.net()).toBe(1000);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.net()).toBe(0);
  });

  it("reads nothing extra for an invoice that isn't Zoma's", async () => {
    const h = harness({ isZomaPlanObject: () => false });
    await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.listCreditNotes).not.toHaveBeenCalled();
  });
});

describe('ENG-3828: a credit note that came with only its first lines', () => {
  /** Refunds 1000 of the plan's 3000 and the whole fee, which never earns. The fee's line is the one that is missing. */
  const allLines = [
    { invoice_line_item: 'il_plan', amount: 1000, discount_amount: 0 },
    { invoice_line_item: 'il_fee', amount: 2000, discount_amount: 0 },
  ];
  const withFee = { ...paidInvoice, lines: { data: [
    { id: 'il_plan', amount: 3000, pricing: { price_details: { price: 'price_plan' } } },
    { id: 'il_fee', amount: 2000, pricing: { price_details: { price: 'price_fee' } } },
  ] } };
  const longNote = { ...issuedNote, total_excluding_tax: 3000, lines: { data: allLines.slice(0, 1), has_more: true } };
  const setup = (listCreditNoteLines: jest.Mock, notes: unknown[] = []) =>
    harness({ retrieveInvoice: jest.fn(async () => withFee as never), listCreditNotes: jest.fn(async () => notes as never), listCreditNoteLines });

  it('reads the other lines and takes the right commission back, once', async () => {
    const h = setup(jest.fn(async () => allLines));
    await h.handler.onInvoicePaid(withFee as never);
    expect(h.net()).toBe(600); // 20% of 3000
    for (let i = 0; i < 2; i += 1) await h.handler.onCreditNoteCreated(longNote as never);
    expect(h.listCreditNoteLines).toHaveBeenCalledWith('cn_1');
    expect(h.rows[1]).toMatchObject({ kind: 'reversal', baseCents: -1000, commissionCents: -200 }); // the fee isn't counted as plan money
    expect(h.rows).toHaveLength(2);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does the same for a note that is applied when the invoice is paid', async () => {
    const h = setup(jest.fn(async () => allLines), [longNote]);
    await h.handler.onInvoicePaid(withFee as never);
    expect(h.rows).toHaveLength(2);
    expect(h.net()).toBe(400);
  });

  it('throws and writes nothing when the other lines cannot be read; the retry lands once', async () => {
    const error = stripeError(500, 'api_error');
    const h = setup(jest.fn().mockRejectedValueOnce(error).mockResolvedValue(allLines));
    await h.handler.onInvoicePaid(withFee as never);
    await expect(h.handler.onCreditNoteCreated(longNote as never)).rejects.toBe(error);
    expect(h.rows).toHaveLength(1);
    await h.handler.onCreditNoteCreated(longNote as never);
    expect(h.net()).toBe(400);
  });

  it('reads nothing extra for a note that has all its lines', async () => {
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.listCreditNoteLines).not.toHaveBeenCalled();
    expect(h.net()).toBe(0);
  });
});

describe('credit notes that are not ours, or cannot be computed', () => {
  it('a voided credit note on a non-Zoma invoice does not touch the ledger', async () => {
    const h = harness({ isZomaPlanObject: () => false });
    await h.handler.onCreditNoteVoided({ ...issuedNote, status: 'void' } as never);
    expect(h.ledger.listForReferredUser).not.toHaveBeenCalled();
    expect(h.ledger.append).not.toHaveBeenCalled();
  });

  it('a credit note with no accrual yet records nothing and warns', async () => {
    const h = harness();
    await h.handler.onCreditNoteCreated(issuedNote as never);
    expect(h.rows).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('cn_1 has no accrual yet'));
  });

  it('a credit note without totals is logged as unsafe for an operator and records nothing', async () => {
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    const { total_excluding_tax: _dropped, ...noTotals } = issuedNote;
    await h.handler.onCreditNoteCreated(noTotals as never);
    expect(h.rows).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('unsafe credit note cn_1: missing_totals; reversal NOT recorded'));
  });

  it('a credit note line that maps to no invoice line is unsafe, not guessed', async () => {
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    await h.handler.onCreditNoteCreated({ ...issuedNote, lines: { data: [{ invoice_line_item: 'il_other', amount: 5000, discount_amount: 0 }] } } as never);
    expect(h.rows).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('unmapped_line'));
  });

  it('a voided note whose invoice carries no user is logged as unsafe and records nothing', async () => {
    const noUser = { ...paidInvoice, parent: { subscription_details: { metadata: { product: 'zoma_plan' } } } };
    const h = harness({ retrieveInvoice: jest.fn(async () => noUser as never) });
    await h.handler.onCreditNoteVoided({ ...issuedNote, status: 'void' } as never);
    expect(h.rows).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('unsafe voided credit note cn_1: no_user'));
  });

  it('a draft (not issued) credit note is ignored without a log line', async () => {
    const h = harness();
    await h.handler.onInvoicePaid(paidInvoice as never);
    logSpy.mockClear();
    await h.handler.onCreditNoteCreated({ ...issuedNote, status: 'void' } as never);
    expect(h.rows).toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe('trialFeePriceIds', () => {
  it.each([
    ['nothing set', {}, []],
    ['blank values', { ZOMA_STRIPE_TRIAL_FEE_PRICE_ID: '  ', ZOMA_STRIPE_TRIAL_FEE_PRICE_IDS_HISTORICAL: ' , ,' }, []],
    ['historical only', { ZOMA_STRIPE_TRIAL_FEE_PRICE_IDS_HISTORICAL: 'price_old1,price_old2' }, ['price_old1', 'price_old2']],
    ['current only', { ZOMA_STRIPE_TRIAL_FEE_PRICE_ID: ' price_now ' }, ['price_now']],
    ['repeats', { ZOMA_STRIPE_TRIAL_FEE_PRICE_ID: 'price_a', ZOMA_STRIPE_TRIAL_FEE_PRICE_IDS_HISTORICAL: 'price_a,price_a, price_b' }, ['price_a', 'price_b']],
  ])('%s', (_name, env, expected) => {
    expect(trialFeePriceIds(env as NodeJS.ProcessEnv)).toEqual(expected);
  });
});
