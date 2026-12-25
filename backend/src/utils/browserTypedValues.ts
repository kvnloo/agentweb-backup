/**
 * Masks what the agent typed or chose in a web page before a browser tool call reaches telemetry (ENG-3533).
 *
 * Form fields arrive as `{ name, ref, value }`, so a password sits under a key that does not look
 * secret. Models also invent argument names, so this keeps the keys that describe a field and masks
 * every other value, instead of listing the keys that may hold typed text.
 */

const TYPING_TOOL = /(?:^|_)browser_(?:fill_form|type|press_key|select_option|handle_dialog)$/;

/** Keys that do not produce text. Anything else sent as `key` is a typed character, or text sent to the wrong tool. */
const NAMED_KEY =
  /^(?:(?:Control|ControlOrMeta|Alt|Meta|Shift)\+)*(?:Enter|Tab|Escape|Backspace|Delete|Insert|Space|Home|End|Page(?:Up|Down)|Arrow(?:Up|Down|Left|Right)|F\d{1,2})$|^(?:Control|ControlOrMeta|Meta)\+[a-z]$/i;

/** Keys that say which field was meant. `element`, `label`, `description` and `field` are names models use for `name`. */
const DESCRIPTIVE_KEYS = new Set(['name', 'ref', 'selector', 'element', 'label', 'description', 'field']);
/** `type` is kept only when it is a kind of control: a model can also put the typed text there. */
const CONTROL_TYPES = new Set([
  'textbox', 'checkbox', 'radio', 'combobox', 'slider',
  'text', 'textarea', 'input', 'select', 'password', 'email', 'number', 'tel', 'url', 'search',
]);

/** Arguments that hold the list of fields. Only here, and at the top level, do the keys above describe a field. */
const FIELD_LISTS = new Set(['fields', 'elements']);

/** Text meant as JSON, as opposed to a sentence that starts with a bracket: `[Draft] Hello`. */
const LOOKS_LIKE_JSON = /^\s*(?:[[{]\s*[[{"']|\{\s*[\w$-]+\s*:)/;

const MASK = '[redacted]';

export interface MaskedBrowserArgs {
  args: unknown;
  /** Removes the same typed text from the call's error message. `isCut`: the text was cut, so it can end in the start of a typed value. */
  maskText: (text: string, isCut?: boolean) => string;
}

/** True for the browser tools whose arguments can hold text the agent typed. */
export function isBrowserTypingTool(toolName: string): boolean {
  return TYPING_TOOL.test(toolName);
}

export function maskBrowserTypedValues(toolName: string, args: unknown): MaskedBrowserArgs {
  if (!isBrowserTypingTool(toolName)) return { args, maskText: (text) => text };
  if (args === null || args === undefined) return { args, maskText: maskParserQuote };
  const typed = new Set<string>();
  let hasBrokenJson = false;
  const seen = new WeakSet<object>();
  const descriptions: Array<{ holder: Record<string, unknown>; key: string; text: string }> = [];

  // `describesField` is false inside a typed value: `{"name":"hunter2"}` can itself be the typed text.
  const mask = (value: unknown, describesField: boolean, key?: string, isChoice = false): unknown => {
    if (value === null || value === undefined || typeof value === 'boolean') return value;
    if (typeof value === 'object') {
      if (seen.has(value)) return MASK;
      seen.add(value);
      if (Array.isArray(value)) return value.map((item) => mask(item, describesField));
      const entries = Object.entries(value);
      const choice = describesField && entries.some(([k, v]) => k === 'type' && /^(?:checkbox|radio)$/i.test(String(v)));
      const holder: Record<string, unknown> = Object.fromEntries(
        entries.map(([k, v]) => {
          const isLabel = DESCRIPTIVE_KEYS.has(k) || k === 'type' || k === 'key';
          const inFieldList = describesField && (FIELD_LISTS.has(k) || (isLabel && typeof v !== 'object'));
          return [k, mask(v, inFieldList, k, choice)];
        }),
      );
      for (const [k, v] of entries) {
        if (describesField && DESCRIPTIVE_KEYS.has(k) && typeof v === 'string') descriptions.push({ holder, key: k, text: v });
      }
      if (describesField) return holder;
      // The keys of a typed object are typed text too.
      for (const [k] of entries) if (k.trim() && !DESCRIPTIVE_KEYS.has(k)) typed.add(k);
      return MASK;
    }
    const text = String(value);
    if (describesField) {
      if (key && DESCRIPTIVE_KEYS.has(key)) return value;
      if (key === 'type' && CONTROL_TYPES.has(text.toLowerCase())) return value;
      if (key === 'key' && NAMED_KEY.test(text)) return value;
    }
    const parsed = parseContainer(text);
    // Models sometimes send the whole field list as a JSON string.
    if (parsed && describesField && (!key || FIELD_LISTS.has(key))) return mask(parsed, true);
    // Typed text that is JSON: an error message may quote only a part of it.
    if (parsed) mask(parsed, false);
    else if (LOOKS_LIKE_JSON.test(text)) {
      hasBrokenJson = true;
      for (const word of jsonWords(text)) typed.add(word);
    }
    // A checkbox state is not typed text, and "true" would be masked all over an error message.
    if (text.trim() && !(isChoice && /^(?:true|false)$/i.test(text.trim()))) typed.add(text);
    return MASK;
  };

  const masked = mask(args, true);
  const maskTyped = typedValuesMasker(typed);
  // The parser can cut its quote in the middle of a word, so that quote goes first and whole.
  const maskText = hasBrokenJson ? (text: string, isCut?: boolean) => maskTyped(maskParserQuote(text), isCut) : maskTyped;
  // Models also repeat the typed text in the description: "Password field, type hunter2".
  for (const { holder, key, text } of descriptions) holder[key] = maskText(text);
  return { args: masked, maskText };
}

/** The words of JSON that does not parse, without the keys that describe a field. */
function jsonWords(text: string): string[] {
  return text.split(/[\s"'`{}[\],:\\]+/).filter((word) => word && !DESCRIPTIVE_KEYS.has(word) && !/^(?:true|false|null)$/.test(word));
}

/** Arguments that are not valid JSON never become an object, but the parser's message quotes a part of them. */
function maskParserQuote(text: string): string {
  return text.replace(/^(Failed to parse arguments: )?[\s\S]*(?= is not valid JSON)/, `$1${MASK}`);
}

/** Finds typed values in a text, also where they are quoted as JSON or as a Playwright locator call. */
function typedValuesMasker(typedValues: Iterable<string>): (text: string, isCut?: boolean) => string {
  const forms = new Set<string>();
  for (const value of typedValues) {
    for (const form of [value, value.trim()]) {
      const json = JSON.stringify(form).slice(1, -1);
      forms.add(form);
      forms.add(json);
      forms.add(json.replace(/\\"/g, '"').replace(/'/g, "\\'"));
    }
  }
  forms.delete('');
  if (forms.size === 0) return (text) => text;
  // Looked up by their first characters, not joined into one RegExp: that throws from about 30 KB of typed text.
  const byStart = new Map<string, string[]>();
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    const start = form.slice(0, SHORT_FORM + 1);
    const sameStart = byStart.get(start);
    if (sameStart) sameStart.push(form);
    else byStart.set(start, [form]);
  }
  // One pass, longest first: a value that contains another is masked whole, and masks are not masked again.
  return (text, isCut = false) => {
    const cutStart = isCut ? startOfCutValue(text, forms) : text.length;
    let out = '';
    let copied = 0;
    for (let at = 0; at < text.length; ) {
      let length = typedLengthAt(text, at, byStart);
      // Also when a whole value runs into the cut one: the rest of the text is typed.
      if (at + (length || 1) > cutStart) length = text.length - at;
      if (length > 0) {
        out += text.slice(copied, at) + MASK;
        copied = at + length;
      }
      at += length || 1;
    }
    return out + text.slice(copied);
  };
}

/** Where the longest ending of the text that is the start of a typed value begins, or the text's length. */
function startOfCutValue(text: string, forms: Set<string>): number {
  // A cut through a surrogate pair leaves half of it, which is stored as U+FFFD.
  const whole = text.replace(/[\uD800-\uDBFF\uFFFD]$/, '');
  for (let at = 0; at < whole.length; at++) {
    const ending = whole.slice(at);
    for (const form of forms) if (form.startsWith(ending)) return at;
  }
  return text.length;
}

/** Values up to this long are masked only on their own, so typing "a" does not blank every "a" in the message. */
const SHORT_FORM = 3;

/** Length of the longest typed value that starts at this position, or 0. */
function typedLengthAt(text: string, at: number, byStart: Map<string, string[]>): number {
  const long = byStart.get(text.slice(at, at + SHORT_FORM + 1))?.find((form) => text.startsWith(form, at));
  if (long && long.length > SHORT_FORM) return long.length;
  for (let length = SHORT_FORM; length > 0; length--) {
    const end = at + length;
    if (end <= text.length && byStart.has(text.slice(at, end)) && standsAlone(text, at, end)) return length;
  }
  return 0;
}

function standsAlone(text: string, start: number, end: number): boolean {
  // Two units on each side, because a letter can be a surrogate pair.
  return !/[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, start - 2), start)) && !/^[\p{L}\p{N}]/u.test(text.slice(end, end + 2));
}

function parseContainer(text: string): object | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}
