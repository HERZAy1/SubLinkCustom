/**
 * Format detection for subscription bodies: Clash YAML first, then base64-encoded
 * share links, then plain URI lists.
 */
import { parse as parseYaml } from 'yaml';
import type { ParseInput, ParseResult } from '../contracts';
import { decodeLooseBase64 } from '../util/base64';
import { isPlainObject } from './util';

export interface Detection {
  format: ParseResult['format'];
  /** Parsed YAML document when `format === 'clash'`. */
  doc?: Record<string, unknown>;
  /** Decoded text when `format === 'base64'`. */
  decoded?: string;
}

const CLASH_MARKER = /(^|\n)\s*["']?(proxies|proxy-providers)["']?\s*:/;

function tryParseYamlObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = parseYaml(text, { maxAliasCount: 100 });
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function hasClashShape(doc: Record<string, unknown>): boolean {
  return Array.isArray(doc.proxies) || isPlainObject(doc['proxy-providers']) || Array.isArray(doc.proxy);
}

function looksLikeSingBox(doc: Record<string, unknown>): boolean {
  return Array.isArray(doc.outbounds) && typeof doc.log === 'object' && !Array.isArray(doc.proxies);
}

/** Detect the subscription format and pre-parse the document when useful. */
export function detectFormat(input: ParseInput): Detection {
  const text = input.content.trim();
  if (text === '') return { format: 'unknown' };

  if (text.startsWith('{') && /"outbounds"/.test(text)) {
    const doc = tryParseYamlObject(text);
    if (doc && looksLikeSingBox(doc)) return { format: 'singbox', doc };
  }

  if (CLASH_MARKER.test(text) || /yaml|yml/i.test(input.contentType ?? '')) {
    const doc = tryParseYamlObject(text);
    if (doc && hasClashShape(doc)) return { format: 'clash', doc };
  }

  const decoded = decodeLooseBase64(text);
  if (decoded) {
    const decodedText = decoded.trim();
    if (CLASH_MARKER.test(decodedText)) {
      const doc = tryParseYamlObject(decodedText);
      if (doc && hasClashShape(doc)) return { format: 'clash', doc };
    }
    if (decodedText.includes('://')) return { format: 'base64', decoded: decodedText };
  }

  if (text.includes('://')) return { format: 'uri-list' };
  return { format: 'unknown' };
}
