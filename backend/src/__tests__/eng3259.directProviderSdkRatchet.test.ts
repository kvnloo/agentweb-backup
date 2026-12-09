/**
 * ENG-3259: ratchet guard for direct LLM provider SDK imports (ENG-1452 AC1/AC5).
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  DIRECT_PROVIDER_SDK_EXCEPTIONS,
  DIRECT_PROVIDER_SDK_MODULES,
} from '../config/directProviderSdkInventory';

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
const SRC_ROOT = path.join(BACKEND_ROOT, 'src');

function isTestPath(rel: string): boolean {
  return /(^|\/)__tests__\//.test(rel) || /(^|\/)__mocks__\//.test(rel) || /\.(test|spec)\.tsx?$/.test(rel);
}

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

export function findProviderImports(source: string): string[] {
  const found = new Set<string>();
  for (const mod of DIRECT_PROVIDER_SDK_MODULES) {
    const m = escape(mod);
    const re = new RegExp(
      `(?:from\\s+|require\\(\\s*|import\\(\\s*|import\\s+)['"]${m}(?:/[^'"]*)?['"]`,
    );
    if (re.test(source)) found.add(mod);
  }
  return [...found];
}

function scan(): Map<string, string[]> {
  const files: string[] = [];
  walk(SRC_ROOT, files);
  const hits = new Map<string, string[]>();
  for (const full of files) {
    const rel = path.relative(BACKEND_ROOT, full).split(path.sep).join('/');
    if (isTestPath(rel)) continue;
    const mods = findProviderImports(fs.readFileSync(full, 'utf8'));
    if (mods.length) hits.set(rel, mods);
  }
  return hits;
}

describe('ENG-3259 direct provider SDK ratchet', () => {
  const hits = scan();
  const allowed = new Set(DIRECT_PROVIDER_SDK_EXCEPTIONS.map((e) => `${e.file}::${e.sdk}`));

  it('detects the import shapes it guards', () => {
    expect(findProviderImports("import OpenAI from 'openai';")).toEqual(['openai']);
    expect(findProviderImports("import type OpenAI from 'openai';")).toEqual(['openai']);
    expect(findProviderImports("const A = require('@anthropic-ai/sdk');")).toEqual(['@anthropic-ai/sdk']);
    expect(findProviderImports("} from '@google/genai';")).toEqual(['@google/genai']);
    // ENG-3269: legacy Gemini SDK must not hide from the ratchet.
    expect(findProviderImports("import { GoogleGenerativeAI } from '@google/generative-ai';")).toEqual([
      '@google/generative-ai',
    ]);
    expect(findProviderImports("await import('@aws-sdk/client-bedrock-runtime')")).toEqual([
      '@aws-sdk/client-bedrock-runtime',
    ]);
    expect(findProviderImports("import x from 'openai-compat-helper';")).toEqual([]);
  });

  it('no new file imports a direct provider SDK outside the inventory', () => {
    const unexpected: string[] = [];
    for (const [file, mods] of hits) {
      for (const mod of mods) if (!allowed.has(`${file}::${mod}`)) unexpected.push(`${file} -> ${mod}`);
    }
    expect(unexpected).toEqual([]);
  });

  it('every inventory entry is still live (list only shrinks)', () => {
    const stale = DIRECT_PROVIDER_SDK_EXCEPTIONS.filter((e) => !(hits.get(e.file) ?? []).includes(e.sdk)).map(
      (e) => `${e.file} -> ${e.sdk}`,
    );
    expect(stale).toEqual([]);
  });

  it('every exception carries owner, review date, and removal condition', () => {
    for (const e of DIRECT_PROVIDER_SDK_EXCEPTIONS) {
      expect(e.owner.trim()).not.toBe('');
      expect(e.removalCondition.trim()).not.toBe('');
      expect(Number.isNaN(Date.parse(e.reviewBy))).toBe(false);
    }
  });
});
