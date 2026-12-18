/**
 * ENG-3261: an in-memory stand-in for the DocumentClient calls dripSequenceDb makes on the enrollments table (`get`, `update`), keeping DynamoDB's promises
 * for the expressions those writes use, so a test runs the real ConditionExpression and UpdateExpression instead of a copy of their logic:
 * - a condition that does not hold changes nothing and fails with ConditionalCheckFailedException;
 * - a name or value the expressions use and the request does not give, or one the request gives and the expressions do not use, is a ValidationException
 *   (as DynamoDB rejects "unused" ExpressionAttributeNames / ExpressionAttributeValues), and so is any expression form this fake does not know;
 * - a comparison with a missing attribute is false; `attribute_not_exists`, `attribute_exists`, `size`, AND / OR / NOT (in any case) and parentheses as DynamoDB
 *   reads them;
 * - SET with `:v`, `if_not_exists(a, :v)` and `list_append(x, y)`; REMOVE; an update of a key with no item creates it.
 * Top-level attributes only (the enrollments table needs no more).
 */

export class FakeTableError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type Names = Record<string, string>;
type Values = Record<string, unknown>;

interface Ctx { names: Names; values: Values; usedNames: Set<string>; usedValues: Set<string> }

const validation = (message: string) => new FakeTableError('ValidationException', message);

function tokenize(expression: string): string[] {
  const tokens = expression.match(/<>|<=|>=|[()=<>,]|[#:]?[A-Za-z_][A-Za-z0-9_]*|\S/g) ?? [];
  for (const t of tokens) if (!/^(<>|<=|>=|[()=<>,]|[#:]?[A-Za-z_][A-Za-z0-9_]*)$/.test(t)) throw validation(`fake table: unsupported token "${t}" in "${expression}"`);
  return tokens;
}

function attrName(token: string, ctx: Ctx): string {
  if (token.startsWith('#')) {
    if (!(token in ctx.names)) throw validation(`An expression attribute name used in the document path is not defined; attribute name: ${token}`);
    ctx.usedNames.add(token);
    return ctx.names[token];
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) throw validation(`fake table: "${token}" is not an attribute path`);
  if (/^(status|size|name|data|count|key|value)$/i.test(token)) throw validation(`Attribute name is a reserved keyword; reserved keyword: ${token}`);
  return token;
}

function attrValue(token: string, ctx: Ctx): unknown {
  if (!(token in ctx.values)) throw validation(`An expression attribute value used in expression is not defined; attribute value: ${token}`);
  ctx.usedValues.add(token);
  return ctx.values[token];
}

const MISSING = Symbol('missing');

function compare(a: unknown, op: string, b: unknown): boolean {
  if (a === MISSING || b === MISSING || a === undefined || b === undefined) return false;
  if (op === '=') return JSON.stringify(a) === JSON.stringify(b);
  if (op === '<>') return JSON.stringify(a) !== JSON.stringify(b);
  if (typeof a !== typeof b || (typeof a !== 'string' && typeof a !== 'number')) return false;
  const x = a as string | number; const y = b as string | number;
  return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
}

/** Recursive descent: or := and (OR and)*; and := not (AND not)*; not := NOT not | primary; primary := ( or ) | function | operand op operand. */
function evaluate(expression: string, row: Record<string, unknown> | undefined, ctx: Ctx): boolean {
  const tokens = tokenize(expression);
  let i = 0;
  const peek = () => tokens[i];
  // AND, OR and NOT are keywords in any case, as DynamoDB reads them (`a = :x or b = :y` is an OR, not a parse error).
  const keyword = (word: 'AND' | 'OR' | 'NOT') => peek()?.toUpperCase() === word;
  const take = (want?: string) => {
    const t = tokens[i++];
    if (t === undefined || (want !== undefined && t !== want)) throw validation(`fake table: expected "${want ?? 'a token'}" in "${expression}"`);
    return t;
  };
  const get = (name: string) => (row && name in row ? row[name] : MISSING);
  const operand = (): unknown => {
    const t = take();
    if (t.startsWith(':')) return attrValue(t, ctx);
    if (t === 'size') {
      take('('); const v = get(attrName(take(), ctx)); take(')');
      if (v === MISSING) return MISSING;
      if (Array.isArray(v) || typeof v === 'string') return v.length;
      if (v && typeof v === 'object') return Object.keys(v).length;
      return MISSING;
    }
    return get(attrName(t, ctx));
  };
  const primary = (): boolean => {
    const t = peek();
    if (t === '(') { take('('); const v = or(); take(')'); return v; }
    if (t === 'attribute_not_exists' || t === 'attribute_exists') {
      take(); take('('); const present = get(attrName(take(), ctx)) !== MISSING; take(')');
      return t === 'attribute_exists' ? present : !present;
    }
    const left = operand();
    const op = take();
    if (!['=', '<>', '<', '<=', '>', '>='].includes(op)) throw validation(`fake table: unsupported operator "${op}" in "${expression}"`);
    return compare(left, op, operand());
  };
  const not = (): boolean => (keyword('NOT') ? (take(), !not()) : primary());
  const and = (): boolean => { let v = not(); while (keyword('AND')) { take(); const r = not(); v = v && r; } return v; };
  function or(): boolean { let v = and(); while (keyword('OR')) { take(); const r = and(); v = v || r; } return v; }
  const result = or();
  if (i !== tokens.length) throw validation(`fake table: unexpected "${tokens[i]}" in "${expression}"`);
  return result;
}

/** `SET a = :v, b = if_not_exists(b, :w), c = list_append(if_not_exists(c, :none), :x) REMOVE d, e`. */
function apply(expression: string, row: Record<string, unknown>, ctx: Ctx): void {
  const m = expression.trim().match(/^(?:SET\s+(.*?))?\s*(?:REMOVE\s+(.*))?$/s);
  if (!m || (!m[1] && !m[2])) throw validation(`fake table: unsupported update "${expression}"`);
  const before = { ...row };
  const value = (src: string): unknown => {
    const s = src.trim();
    let f = s.match(/^if_not_exists\(\s*(#?\w+)\s*,\s*(:\w+)\s*\)$/);
    if (f) { const name = attrName(f[1], ctx); const fallback = attrValue(f[2], ctx); return name in before ? before[name] : fallback; }
    f = s.match(/^list_append\((.*)\)$/);
    if (f) {
      const parts = f[1].split(/,(?![^(]*\))/);
      if (parts.length !== 2) throw validation(`fake table: list_append needs two lists in "${s}"`);
      const [a, b] = parts.map(value);
      if (!Array.isArray(a) || !Array.isArray(b)) throw validation('An operand in the update expression has an incorrect data type');
      return [...a, ...b];
    }
    if (/^:\w+$/.test(s)) return attrValue(s, ctx);
    if (/^#?\w+$/.test(s)) { const name = attrName(s, ctx); if (!(name in before)) throw validation(`The provided expression refers to an attribute that does not exist in the item: ${s}`); return before[name]; }
    throw validation(`fake table: unsupported SET value "${s}"`);
  };
  const updates: Array<[string, unknown]> = [];
  for (const part of m[1] ? m[1].split(/,(?![^(]*\))/) : []) {
    const a = part.match(/^\s*(#?\w+)\s*=\s*(.+?)\s*$/s);
    if (!a) throw validation(`fake table: unsupported SET "${part}"`);
    updates.push([attrName(a[1], ctx), value(a[2])]);
  }
  const removes = m[2] ? m[2].split(',').map((k) => attrName(k.trim(), ctx)) : [];
  for (const [k, v] of updates) row[k] = v;
  for (const k of removes) delete row[k];
}

function checkAllUsed(ctx: Ctx): void {
  const unusedNames = Object.keys(ctx.names).filter((n) => !ctx.usedNames.has(n));
  if (unusedNames.length) throw validation(`Value provided in ExpressionAttributeNames unused in expressions: keys: {${unusedNames.join(', ')}}`);
  const unusedValues = Object.keys(ctx.values).filter((v) => !ctx.usedValues.has(v));
  if (unusedValues.length) throw validation(`Value provided in ExpressionAttributeValues unused in expressions: keys: {${unusedValues.join(', ')}}`);
}

const copy = <T>(x: T): T => (x === undefined ? x : JSON.parse(JSON.stringify(x)));

/** The table, by `enrollmentId`. `update` and `get` answer like the DocumentClient (`.promise()`). */
export class FakeEnrollmentTable {
  rows: Record<string, any> = {};
  /** Every update request as it was made, in order (for assertions on the request itself). */
  updates: any[] = [];

  update = (params: any) => ({ promise: async () => this.doUpdate(params) });
  get = (params: any) => ({ promise: async () => ({ Item: copy(this.rows[this.key(params)]) }) });

  private key(params: any): string {
    const id = params?.Key?.enrollmentId;
    if (typeof id !== 'string') throw validation('fake table: only the enrollments table (Key.enrollmentId) is kept');
    return id;
  }

  private doUpdate(params: any): Record<string, never> {
    this.updates.push(copy(params));
    const id = this.key(params);
    const ctx: Ctx = { names: params.ExpressionAttributeNames ?? {}, values: params.ExpressionAttributeValues ?? {}, usedNames: new Set(), usedValues: new Set() };
    if (params.ExpressionAttributeNames && Object.keys(params.ExpressionAttributeNames).length === 0) throw validation('ExpressionAttributeNames must not be empty');
    if (params.ExpressionAttributeValues && Object.keys(params.ExpressionAttributeValues).length === 0) throw validation('ExpressionAttributeValues must not be empty');
    const row = this.rows[id];
    // Both expressions are checked whole before anything is written (a request with an unused key fails also when its condition does not hold).
    const holds = params.ConditionExpression ? evaluate(params.ConditionExpression, row, ctx) : true;
    const next = { ...(row ?? { enrollmentId: id }) };
    apply(params.UpdateExpression, next, ctx);
    checkAllUsed(ctx);
    if (!holds) throw new FakeTableError('ConditionalCheckFailedException', 'The conditional request failed');
    this.rows[id] = next;
    return {};
  }
}
