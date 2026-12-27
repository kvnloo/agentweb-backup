/**
 * The merge variables a Lemlist campaign's emails use, read from its steps, and which of them a pushed contact must have a value for.
 *
 * Lemlist renders `{{variable}}` from the lead's fields; one the lead has no value for renders EMPTY, so an email that opens "Hi {{firstName}}," goes out as "Hi ,"
 * (the same blocker Smartlead's push had to close). AgentWeb sends exactly these lead fields (buildLemlistLead): email (the address, which every contact has),
 * firstName, lastName, companyName, jobTitle, phone, linkedinUrl and companyDomain. A contact that lacks a field the sequence uses is left out of the push,
 * with a reason, instead of being emailed a broken message. Pure.
 *
 * A variable with a fallback ({{firstName|there}}, {{ x | default: "y" }}) renders the fallback when the field is empty, and one that appears only inside a
 * block guarded by itself ({{#if firstName}}...{{/if}}, {% if firstName %}...{% endif %}, and the else branch of an unless) is handled by the template:
 * neither can leave a gap, so neither makes a field required or is reported. The variables Lemlist documents as its own (FILLED_BY_LEMLIST) come from
 * the sender, not the contact: nothing to check or to acknowledge. Other names that are not fields AgentWeb sends (a custom variable) cannot be
 * checked: they are reported as warnings, never as a reason to leave a contact out. Variable names are matched exactly; a lead field's name in another
 * case is reported as a probable typo.
 */

export const LEMLIST_LEAD_FIELDS = ["firstName", "lastName", "companyName", "jobTitle", "phone", "linkedinUrl", "companyDomain"] as const;
export type LemlistLeadField = (typeof LEMLIST_LEAD_FIELDS)[number];

export interface SequenceVariables {
  /** Every variable name the steps use, as written, once each. */
  used: string[];
  /** The lead fields a contact must have a value for (used without a fallback), in a fixed order. */
  required: LemlistLeadField[];
  /** Variables that are not a field AgentWeb sends and not a case variant of one, used where they can leave a gap: not checked, warned about. */
  unchecked: string[];
  /** Variables that equal a field AgentWeb sends in another case ({{firstname}}), used where they can leave a gap: Lemlist may render them blank. */
  nearMisses: string[];
}

// {{ ... }} (a variable or a Handlebars block) and {% ... %} (a Liquid block).
const TOKEN = /\{\{([^{}]{1,200})\}\}|\{%-?([^{}%]{1,200}?)-?%\}/g;
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,60}$/;
const PRESENCE_TEST = /^([A-Za-z_][A-Za-z0-9_.-]{0,60})(?:\s*!=\s*(?:blank|empty|nil|null|""|''))?$/;
/**
 * Filled by Lemlist from the sender's own settings, in the exact spelling its help centre documents (2026-12-10): "Set up your email signature"
 * (articles/4452781) and the fixed list of sender variables in "How to use variables to personalize emails" (articles/4518866). Not a lead's field.
 *
 * unsubscribeUrl is Lemlist's own unsubscribe link: with a campaign's "add an unsubscribe link" setting on (2026-12-14, a real campaign), every email step
 * ends with <a href="{{unsubscribeUrl}}">, so reporting it warned of an empty gap on any campaign that has the link.
 */
const FILLED_BY_LEMLIST: ReadonlySet<string> = new Set([
  "signature", "sender.name", "sender.firstName", "sender.lastName", "sender.jobTitle", "sender.customLink", "sender.phone", "sender.mobile", "sender.contactEmail",
  "unsubscribeUrl",
]);
const FIELD_SET: ReadonlySet<string> = new Set(LEMLIST_LEAD_FIELDS);
/** Sent for every contact (they are added by it), so it is never required of one and never unknown. */
const ALWAYS_SENT = "email";
const SENT_BY_LOWER = new Map<string, string>([ALWAYS_SENT, ...LEMLIST_LEAD_FIELDS].map(f => [f.toLowerCase(), f]));

/** The field AgentWeb sends under this name in another case ({{firstname}} -> firstName), or the name itself. */
export const lemlistFieldFor = (name: string): string => SENT_BY_LOWER.get(name.toLowerCase()) ?? name;

export const isLemlistLeadField = (v: unknown): v is LemlistLeadField => typeof v === "string" && FIELD_SET.has(v);

/** The variables that are certainly there when a block condition is true: `x`, `x != blank`, or those joined by "and". Anything else promises nothing. */
function presentWhenTrue(condition: string): string[] {
  const c = condition.trim();
  if (/\bor\b|\|\|/.test(c)) return [];
  return c.split(/\s+and\s+|\s*&&\s*/).flatMap(part => PRESENCE_TEST.exec(part.trim())?.[1] ?? []);
}

type BlockTag =
  | { tag: "open"; kind: "if" | "unless"; condition: string }
  | { tag: "elseif"; condition: string }
  | { tag: "else" }
  | { tag: "close"; kind: "if" | "unless" };

/** An if / unless / else tag, in Handlebars ({{#if x}}) or Liquid ({% if x %}) form; null for anything else. */
function blockTag(inner: string, liquid: boolean): BlockTag | null {
  const open = (liquid ? /^(if|unless)\s+(.*)$/s : /^#\s*(if|unless)\s+(.*)$/s).exec(inner);
  if (open) return { tag: "open", kind: open[1] as "if" | "unless", condition: open[2] };
  const close = (liquid ? /^end(if|unless)$/ : /^\/\s*(if|unless)$/).exec(inner);
  if (close) return { tag: "close", kind: close[1] as "if" | "unless" };
  const elseIf = (liquid ? /^elsif\s+(.*)$/s : /^else\s+if\s+(.*)$/s).exec(inner);
  if (elseIf) return { tag: "elseif", condition: elseIf[1] };
  return inner === "else" ? { tag: "else" } : null;
}

/** True when every if / unless of a text is closed, in order. A text with a stray or missing tag is read as if it had no blocks at all. */
function blocksBalance(text: string): boolean {
  const open: string[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const tag = blockTag((m[1] ?? m[2]).trim(), m[1] === undefined);
    if (tag?.tag === "open") open.push(tag.kind);
    else if (tag?.tag === "close" && open.pop() !== tag.kind) return false;
    else if ((tag?.tag === "else" || tag?.tag === "elseif") && open.length === 0) return false;
  }
  return open.length === 0;
}

/** Every variable a text outputs, with whether it can leave a gap: no fallback, and not inside a block that is guarded by it. */
function outputsOf(text: string): Array<{ name: string; bare: boolean }> {
  const guarded = new Map<string, number>();
  const count = (names: string[], by: number) => names.forEach(n => guarded.set(n, (guarded.get(n) ?? 0) + by));
  // For each open block: what the branch being read guarantees, and what its else branch would.
  const frames: Array<{ here: string[]; otherwise: string[] }> = [];
  const useBlocks = blocksBalance(text);
  const out: Array<{ name: string; bare: boolean }> = [];
  for (const m of text.matchAll(TOKEN)) {
    const liquid = m[1] === undefined;
    const inner = (m[1] ?? m[2]).trim();
    const tag = blockTag(inner, liquid);
    if (tag) {
      if (!useBlocks) continue;
      if (tag.tag === "open") {
        const present = presentWhenTrue(tag.condition);
        const frame = tag.kind === "if" ? { here: present, otherwise: [] } : { here: [], otherwise: present };
        frames.push(frame);
        count(frame.here, 1);
        continue;
      }
      const frame = frames[frames.length - 1];
      count(frame.here, -1);
      if (tag.tag === "close") frames.pop();
      else {
        frame.here = tag.tag === "else" ? frame.otherwise : presentWhenTrue(tag.condition);
        count(frame.here, 1);
      }
      continue;
    }
    if (liquid) continue; // an assign, a loop, a comment: it outputs no variable
    if (/^[#/!^>@]/.test(inner) || /^else\b/i.test(inner)) continue; // another block helper, a comment, a partial: not a variable
    const [rawName, ...fallback] = inner.split("|");
    const name = rawName.trim();
    if (NAME.test(name)) out.push({ name, bare: fallback.length === 0 && !guarded.get(name) });
  }
  return out;
}

export function readSequenceVariables(steps: ReadonlyArray<{ subject?: string; message?: string }>): SequenceVariables {
  const used = new Set<string>();
  const required = new Set<LemlistLeadField>();
  const unchecked = new Set<string>();
  const nearMisses = new Set<string>();
  for (const step of steps) {
    for (const text of [step.subject, step.message]) {
      if (typeof text !== "string") continue;
      for (const { name, bare } of outputsOf(text)) {
        used.add(name);
        if (!bare || name === ALWAYS_SENT || FILLED_BY_LEMLIST.has(name)) continue;
        if (FIELD_SET.has(name)) required.add(name as LemlistLeadField);
        else if (SENT_BY_LOWER.has(name.toLowerCase())) nearMisses.add(name);
        else unchecked.add(name);
      }
    }
  }
  return {
    used: [...used],
    required: LEMLIST_LEAD_FIELDS.filter(f => required.has(f)),
    unchecked: [...unchecked],
    nearMisses: [...nearMisses],
  };
}
