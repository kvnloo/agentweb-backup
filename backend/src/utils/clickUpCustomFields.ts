/**
 * Custom field values of a ClickUp task, as text a model can read (ENG-3229).
 *
 * ClickUp documents how to WRITE each field type but not what a task read returns, so every
 * branch tolerates the other plausible shape (a drop-down value as option id or as the
 * option's order index) and falls back to the raw value rather than dropping it. A field the
 * task has no value for is shown as "(not set)": leaving it out reads as "no such field".
 * Fields ClickUp calculates can come back without a value although the app shows one, so
 * those say so instead of "(not set)".
 */

import { cutWithoutSplittingPair } from './surrogateSafeCut';

export interface ClickUpFieldOption {
  id?: string;
  name?: string;
  label?: string;
  orderindex?: number | string;
}

export interface RawClickUpCustomField {
  id?: string;
  name?: string;
  type?: string;
  value?: unknown;
  type_config?: { options?: ClickUpFieldOption[]; currency_type?: string };
}

const NOT_SET = '(not set)';
const NOT_RETURNED = '(calculated by ClickUp; value not returned)';
const CALCULATED_TYPES = new Set(['formula', 'rollup', 'automatic_progress']);
const MAX_VALUE_CHARS = 2000;

// Split and rejoin, not /\s*[\r\n]+\s*/: that pattern takes seconds on a long run of spaces,
// and a field value is whatever someone typed into the workspace.
const oneLine = (text: string): string => text.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).join(' ');

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);

const asText = (value: unknown): string =>
  value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value);

/** A user, linked task or attached file: its readable name, plus the link when it has one. */
function describeItem(item: unknown): string {
  if (item === null || typeof item !== 'object') return String(item);
  const entry = item as Record<string, unknown>;
  const label = entry.name || entry.title || entry.username || entry.email || entry.id;
  if (!label) return JSON.stringify(item);
  return entry.url ? `${label} (${entry.url})` : String(label);
}

function optionName(options: ClickUpFieldOption[], value: unknown): string {
  const raw = asText(value);
  let match = options.find((option) => option.id === raw);
  if (!match && /^\d+$/.test(raw)) {
    const index = Number(raw);
    match = options.some((option) => option.orderindex !== undefined)
      ? options.find((option) => option.orderindex !== undefined && Number(option.orderindex) === index)
      : options[index];
  }
  return match?.name || match?.label || `unrecognised option ${raw}`;
}

function describeValue(field: RawClickUpCustomField): string {
  const { value } = field;
  if (isEmpty(value)) return CALCULATED_TYPES.has(field.type ?? '') ? NOT_RETURNED : NOT_SET;
  const options = field.type_config?.options ?? [];

  switch (field.type) {
    case 'drop_down':
      return optionName(options, value);
    case 'labels':
      return (Array.isArray(value) ? value : [value]).map((entry) => optionName(options, entry)).join(', ');
    case 'date': {
      const date = new Date(Number(value));
      return Number.isNaN(date.getTime()) ? asText(value) : date.toISOString();
    }
    case 'currency': {
      const code = field.type_config?.currency_type;
      return code ? `${asText(value)} ${code}` : asText(value);
    }
    case 'location': {
      const address = (value as Record<string, unknown>).formatted_address;
      return address ? String(address) : asText(value);
    }
    case 'manual_progress':
    case 'automatic_progress': {
      const progress = value as Record<string, unknown>;
      const percent = progress.percent_complete ?? progress.percent_completed;
      return percent !== undefined ? `${percent}%` : asText(value);
    }
    default:
      return Array.isArray(value) ? value.map(describeItem).join(', ') : asText(value);
  }
}

/** One markdown list line per custom field; empty when the task has none. */
export function formatClickUpCustomFields(fields: RawClickUpCustomField[] | undefined): string[] {
  return (fields ?? []).map((field) => {
    const text = oneLine(describeValue(field));
    const clipped = text.length > MAX_VALUE_CHARS ? `${cutWithoutSplittingPair(text, MAX_VALUE_CHARS)}… [truncated]` : text;
    return `- ${oneLine(field.name || field.id || 'Unnamed field')}: ${clipped}`;
  });
}
