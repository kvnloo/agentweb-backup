/**
 * Meta Insights request/response shaping (ENG-630).
 *
 * Two pure helpers, no I/O and no clock, so both are exhaustively unit-testable
 * without touching Meta — which matters because OPS-79 means our own connection
 * cannot currently make a live Insights call at all.
 *
 * 1. `normalizeMetaInsightsFiltering` — the Graph API requires `filtering` to be
 *    a LIST of filter objects. The model that calls `call_meta_ads_insights_api`
 *    routinely emits it as a bare object or as pre-serialized JSON text instead,
 *    which produced two different production failures:
 *      - a JSON string has a truthy `.length`, so it went to Meta as a string and
 *        came back `(#100) param filtering must be an array`;
 *      - a bare object has NO `.length`, so the old `filtering?.length &&` guard
 *        dropped the key silently and Meta returned whole-account rows that read
 *        to the model as campaign-scoped. A wrong answer is worse than an error.
 *    Anything we cannot faithfully convert throws rather than being dropped.
 *
 * 2. `describeMetaGraphApiError` — an axios rejection stringifies to
 *    "Request failed with status code 400", which tells the model nothing it can
 *    act on. Meta's real explanation lives in `response.data.error`. We surface
 *    it, minus the credential material Meta echoes back.
 */
import { META_READ_REFUSAL } from './metaReadErrorClass';

/** Filter operators the Graph API accepts on an insights query. */
const ALLOWED_FILTER_OPERATORS = [
  'EQUAL',
  'NOT_EQUAL',
  'GREATER_THAN',
  'GREATER_THAN_OR_EQUAL',
  'LESS_THAN',
  'LESS_THAN_OR_EQUAL',
  'IN',
  'NOT_IN',
  'CONTAIN',
  'NOT_CONTAIN',
  'STARTS_WITH',
  'ANY',
  'ALL',
  'NONE',
] as const;

/** Operators whose `value` Meta requires to be a list. */
const LIST_VALUED_OPERATORS = new Set(['IN', 'NOT_IN', 'ANY', 'ALL', 'NONE']);

export interface MetaInsightsFilter {
  field: string;
  operator: string;
  value: unknown;
}

/**
 * Raised when a caller-supplied `filtering` argument cannot be turned into a
 * shape Meta accepts. Distinct class so the caller can tell "your filter is
 * wrong" apart from "Meta rejected the call".
 */
export class MetaInsightsFilteringError extends Error {
  /** ENG-3693: the reason in Zoma's failed-call row; never in the answer. */
  readonly [META_READ_REFUSAL] = { errorClass: 'invalid_args' };

  constructor(message: string) {
    super(message);
    this.name = 'MetaInsightsFilteringError';
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Name the shape we actually got, so the error tells the caller what to change. */
const describeValueShape = (v: unknown): string => {
  if (Array.isArray(v)) return 'an array';
  if (v === null) return 'null';
  const shape = typeof v;
  return /^[aeiou]/.test(shape) ? `an ${shape}` : `a ${shape}`;
};

/**
 * A Meta filter `value` is a scalar — or, under a list operator, a list of them.
 * Anything else (an object, a nested array, a function) is forwarded verbatim
 * into the request body, where it either serializes to something the caller
 * never asked for or fails the async report job minutes later with an opaque
 * upstream parameter error. Reject it here for the same reason the whole module
 * exists: a filter we cannot honour must throw, never travel (ENG-630).
 *
 * Non-finite numbers are rejected on the same grounds — `NaN` and `Infinity`
 * have no JSON representation and serialize to `null`, which silently filters on
 * a different value than the one requested.
 */
function assertScalarFilterValue(value: unknown, at: string, position: string): void {
  if (typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return;
    throw new MetaInsightsFilteringError(
      `${at} has a non-finite number (${String(value)}) ${position}. ` +
        'Supply a finite number, string, or boolean.'
    );
  }
  throw new MetaInsightsFilteringError(
    `${at} has ${describeValueShape(value)} ${position}. ` +
      'Filter values must be a string, number, or boolean.'
  );
}

/**
 * Coerce whatever the caller supplied into the array of filter objects the Meta
 * Insights API expects.
 *
 * Returns `undefined` when there is genuinely nothing to filter on, so the
 * caller can omit the parameter entirely rather than sending an empty list.
 *
 * @throws {MetaInsightsFilteringError} when the input names a filter we cannot
 *   honour. Never returns `undefined` for a filter the caller meant to apply —
 *   silently widening the query is the failure mode this exists to prevent.
 */
export function normalizeMetaInsightsFiltering(
  raw: unknown
): MetaInsightsFilter[] | undefined {
  if (raw === undefined || raw === null) return undefined;

  let candidate: unknown = raw;

  // The model sometimes hands us the JSON text instead of the value.
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed) return undefined;

    try {
      candidate = JSON.parse(trimmed);
    } catch {
      throw new MetaInsightsFilteringError(
        'The `filtering` argument was a string that could not be parsed as JSON. ' +
          'Pass an array of {field, operator, value} objects.'
      );
    }
  }

  if (isPlainObject(candidate)) candidate = [candidate];

  if (!Array.isArray(candidate)) {
    throw new MetaInsightsFilteringError(
      'The `filtering` argument must be an array of {field, operator, value} objects ' +
        `(received ${typeof candidate}).`
    );
  }

  // Index against the caller's original array so error messages point at the
  // entry they actually wrote.
  const normalized: MetaInsightsFilter[] = [];
  candidate.forEach((entry, index) => {
    if (entry === null || entry === undefined) return;
    normalized.push(normalizeFilterEntry(entry, index));
  });

  return normalized.length ? normalized : undefined;
}

function normalizeFilterEntry(entry: unknown, index: number): MetaInsightsFilter {
  const at = `filtering[index ${index}]`;

  if (!isPlainObject(entry)) {
    throw new MetaInsightsFilteringError(
      `${at} must be an object with field, operator and value.`
    );
  }

  const { field, operator, value } = entry as Record<string, unknown>;

  if (typeof field !== 'string' || !field.trim()) {
    throw new MetaInsightsFilteringError(`${at} is missing a non-empty \`field\`.`);
  }
  if (typeof operator !== 'string' || !operator.trim()) {
    throw new MetaInsightsFilteringError(`${at} is missing a non-empty \`operator\`.`);
  }
  if (value === undefined || value === null) {
    throw new MetaInsightsFilteringError(`${at} is missing a \`value\`.`);
  }

  const upperOperator = operator.trim().toUpperCase();
  if (!(ALLOWED_FILTER_OPERATORS as readonly string[]).includes(upperOperator)) {
    throw new MetaInsightsFilteringError(
      `${at} uses unsupported operator "${operator}". Allowed: ${ALLOWED_FILTER_OPERATORS.join(', ')}.`
    );
  }

  let normalizedValue: unknown = value;
  if (LIST_VALUED_OPERATORS.has(upperOperator)) {
    // A scalar under IN/NOT_IN is the same shape defect one level down.
    const values = Array.isArray(value) ? [...value] : [value];
    if (values.length === 0) {
      // An empty list matches nothing, so Meta would return a clean, empty
      // report for a question the user really did ask.
      throw new MetaInsightsFilteringError(
        `${at} uses ${upperOperator} with an empty list, which can never match. ` +
          'Supply at least one value or drop the filter.'
      );
    }
    values.forEach((element, elementIndex) =>
      assertScalarFilterValue(element, at, `at value[${elementIndex}]`)
    );
    normalizedValue = values;
  } else {
    assertScalarFilterValue(value, at, `for operator ${upperOperator}`);
  }

  return { field: field.trim(), operator: upperOperator, value: normalizedValue };
}

/**
 * ENG-3698: a list of names as the caller meant it. AI clients also send "age,gender" or '["age"]'. Anything else that isn't
 * a list becomes one unknown name, so the caller's own check refuses it instead of dropping it.
 */
export function namesFromArg(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  // ENG-3705: some clients put the whole text in a list, ["age,gender"] or ['["age"]'].
  // No name Meta takes here has a comma or a [ in it.
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => (typeof item === 'string' && /^\s*\[|,/.test(item) ? namesFromArg(item)! : [item]));
  }
  if (typeof raw !== 'string') return [JSON.stringify(raw)];
  const text = raw.trim();
  if (text.startsWith('[')) {
    try {
      return namesFromArg(JSON.parse(text));
    } catch {
      return [text];
    }
  }
  const names = text.split(',').map((name) => name.trim()).filter(Boolean);
  return names.length || !text ? names : [text];
}

/**
 * ENG-3707: a period as the caller meant it. AI clients also send it as JSON text. Other text stays as it is, so the
 * caller's own date check refuses it instead of reporting on another period.
 */
export function periodFromArg(raw: any): { since: string; until: string } | undefined {
  if (typeof raw !== 'string') return raw;
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch { /* not JSON: refused by the date check */ }
  return (isPlainObject(parsed) ? parsed : raw) as any;
}

/** Meta echoes credentials into error text; never pass one through verbatim. */
function redactSecrets(text: string): string {
  return text
    .replace(/access_token=[^&\s"']+/gi, 'access_token=[redacted]')
    .replace(/\bEAA[A-Za-z0-9_-]{6,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract an actionable, sanitized description of a Meta Graph API failure.
 *
 * Returns `undefined` when the rejection carries no Graph error envelope (a
 * socket hang-up, a bug in our own code), so the caller keeps its own message
 * rather than reporting a misleading Meta explanation.
 */
export function describeMetaGraphApiError(error: unknown): string | undefined {
  const graphError = (error as any)?.response?.data?.error;
  if (!isPlainObject(graphError)) return undefined;

  const { message, error_user_title, error_user_msg, code, error_subcode, type } =
    graphError as Record<string, unknown>;

  const parts: string[] = [];

  const codeBits: string[] = [];
  if (code !== undefined && code !== null) codeBits.push(`code ${code}`);
  if (error_subcode !== undefined && error_subcode !== null) {
    codeBits.push(`subcode ${error_subcode}`);
  }
  if (typeof type === 'string' && type.trim()) codeBits.push(type.trim());

  if (typeof message === 'string' && message.trim()) parts.push(message.trim());
  if (typeof error_user_title === 'string' && error_user_title.trim()) {
    parts.push(error_user_title.trim());
  }
  if (typeof error_user_msg === 'string' && error_user_msg.trim()) {
    parts.push(error_user_msg.trim());
  }

  // No usable text means nothing actionable to add over the caller's message.
  if (!parts.length) return undefined;

  const suffix = codeBits.length ? ` (${codeBits.join(', ')})` : '';
  return redactSecrets(`Meta API error${suffix}: ${parts.join(' — ')}`);
}
