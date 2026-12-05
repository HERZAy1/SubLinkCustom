/**
 * Meta Rule Set (`.mrs`) writer for domain lists.
 *
 * mihomo reads a `behavior: domain` rule-provider in three formats: `yaml`, `text`
 * and `mrs`. The binary one is roughly a third of the normalized YAML for the big
 * lists (`loyalsoldier/reject`: 5.5 MB → 2.0 MB) and the client loads it straight
 * into a succinct trie instead of parsing YAML, which matters on phones.
 *
 * The container is a faithful port of mihomo:
 *
 *   rules/provider/mrs_converter.go   zstd stream + magic/behavior/count/extra header
 *   rules/provider/mrs_reader.go      the same header on the way in
 *   component/trie/domain_set.go      LOUDS succinct trie builder (buildDomainSet)
 *   component/trie/domain_set_bin.go  version/leaves/labelBitmap/labels layout
 *
 * Nothing here is lossy: every accepted pattern ends up in the trie exactly like the
 * `mihomo convert-ruleset domain yaml in.yaml out.mrs` conversion does it. The
 * decoder on the client side is what defines the format, so the port is verified
 * byte-for-byte against conversions produced by the real binary (see
 * `test/server/mrs.test.ts` and `tmp-ads`-style spot checks during development).
 */
import { zstdCompressSync } from 'node:zlib';

/** `MRS` + version 1, as written by mihomo (`MrsMagicBytes`). */
export const MRS_MAGIC = Uint8Array.from([0x4d, 0x52, 0x53, 0x01]);

/** mihomo `RuleBehavior` byte for `domain`. */
const BEHAVIOR_DOMAIN = 0;

/** Domain-set binary layout version (`component/trie/domain_set_bin.go`). */
const DOMAIN_SET_VERSION = 1;

/**
 * Normalized domain payloads at least this big also get an `.mrs` snapshot. Below the
 * threshold YAML stays the better trade-off (readable, a few hundred KB at most).
 */
export const MRS_COMPACT_MIN_BYTES = 256 * 1024;

export interface DomainMrs {
  /** The `.mrs` file content. */
  body: Uint8Array;
  /** Number of patterns that mihomo would count as inserted rules. */
  count: number;
}

/**
 * `true` when the running Node can produce the zstd container. Node 22.15+/23+ ship
 * `zlib.zstdCompressSync`; older releases (the package still allows >=20) simply keep
 * serving the YAML payload, so the feature degrades instead of failing the sync.
 */
export function mrsSupported(): boolean {
  return typeof zstdCompressSync === 'function';
}

/**
 * Split a Clash domain pattern into labels, mirroring `trie.ValidAndSplitDomain`:
 * lower-cased, no trailing dot, no empty inner label, `+` only as the first label of
 * a multi-label pattern, `*` only as a whole label. Returns `undefined` for anything
 * mihomo would reject (or skip from a domain rule-provider).
 */
export function splitDomainPattern(domain: string): string[] | undefined {
  if (domain === '') return undefined;
  if (domain.includes('/')) return undefined; // mihomo's domain strategy skips these
  if (domain.endsWith('.')) return undefined;
  if (/^\s|\s$/.test(domain)) return undefined;

  const parts = domain.toLowerCase().split('.');
  if (parts.length === 1) {
    if (parts[0] === '') return undefined;
  } else {
    for (const part of parts.slice(1)) {
      if (part === '') return undefined;
    }
  }
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] as string;
    if (part.includes('+')) {
      if (part !== '+') return undefined;
      if (i !== 0) return undefined;
      if (parts.length === 1) return undefined;
    }
    if (part.includes('*') && part !== '*') return undefined;
  }
  return parts;
}

/**
 * Internal trie keys for one pattern, following `DomainSetBuilder.Insert`:
 * `+.example.com` becomes two keys (`example.com`, `+.example.com`), a leading-dot
 * `.example.com` becomes the `+.` form, everything else is a single key. Keys are
 * stored reversed because the trie is walked from the TLD backwards.
 */
function trieKeysFor(parts: readonly string[]): string[] {
  if (parts[0] === '+') {
    const labels = parts.slice(1).join('.');
    return [reverse(labels), reverse(`+${'.'}${labels}`)];
  }
  const labels = parts[0] === '' ? `+.${parts.slice(1).join('.')}` : parts.join('.');
  return [reverse(labels)];
}

function reverse(value: string): string {
  return value.split('').reverse().join('');
}

/** Growable bitmap storing bits in mihomo's order (`i&63` of a `uint64` word). */
class BitWriter {
  private words: number[] = [];

  set(index: number): void {
    const word = index >>> 5;
    while (this.words.length <= word) this.words.push(0);
    this.words[word] = ((this.words[word] ?? 0) | (1 << (index & 31))) >>> 0;
  }

  /** Little-endian halves inside each big-endian `uint64` word. */
  toBuffer(): Buffer {
    const halves = this.words.length + (this.words.length % 2);
    const out = Buffer.alloc((halves / 2) * 8);
    for (let half = 0; half < halves; half += 2) {
      const offset = (half / 2) * 8;
      out.writeUInt32BE(this.words[half + 1] ?? 0, offset);
      out.writeUInt32BE(this.words[half] ?? 0, offset + 4);
    }
    return out;
  }
}

function int64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigInt64BE(BigInt(value), 0);
  return out;
}

/**
 * Build the LOUDS domain set (`component/trie/domain_set_bin.go`).
 *
 * The construction is a level-order walk over the sorted key set: each node appends
 * the labels of its children to `labels` (a `0` bit in `labelBitmap` each) and then a
 * closing `1` bit; terminal nodes get a bit in `leaves`.
 */
export function encodeDomainSet(keys: readonly Buffer[]): { bin: Buffer; count: number } | undefined {
  if (keys.length === 0) return undefined;

  const leaves = new BitWriter();
  const labelBitmap = new BitWriter();
  const labels: number[] = [];
  let labelIndex = 0;
  let nodeId = 0;

  let queue: Array<[number, number]> = [[0, keys.length]];
  let next: Array<[number, number]> = [];

  for (let column = 0; queue.length > 0; column += 1) {
    for (const range of queue) {
      let start = range[0];
      const end = range[1];
      if (start < end && column === (keys[start] as Buffer).length) {
        leaves.set(nodeId);
        start += 1;
      }
      for (let j = start; j < end; ) {
        const first = j;
        const label = (keys[first] as Buffer)[column] as number;
        while (j < end && (keys[j] as Buffer)[column] === label) j += 1;
        next.push([first, j]);
        labels.push(label);
        labelIndex += 1; // a `0` bit is already there
      }
      labelBitmap.set(labelIndex);
      labelIndex += 1;
      nodeId += 1;
    }
    queue = next;
    next = [];
  }

  const leavesBin = leaves.toBuffer();
  const bitmapBin = labelBitmap.toBuffer();
  const labelsBin = Buffer.from(labels);

  const bin = Buffer.concat([
    Buffer.from([DOMAIN_SET_VERSION]),
    int64(leavesBin.length / 8),
    leavesBin,
    int64(bitmapBin.length / 8),
    bitmapBin,
    int64(labelsBin.length),
    labelsBin,
  ]);
  return { bin, count: 0 };
}

/**
 * Convert domain patterns (the exact strings a `behavior: domain` payload carries)
 * into a `.mrs` file. Returns `undefined` when nothing was usable, so callers can
 * keep the YAML payload instead of writing an empty rule-provider.
 */
export function buildDomainMrs(patterns: readonly string[]): DomainMrs | undefined {
  if (!mrsSupported()) return undefined;

  const keys: Buffer[] = [];
  let count = 0;
  for (const pattern of patterns) {
    const parts = splitDomainPattern(pattern.trim());
    if (!parts) continue;
    count += 1;
    for (const key of trieKeysFor(parts)) keys.push(Buffer.from(key, 'utf8'));
  }
  if (count === 0 || keys.length === 0) return undefined;

  keys.sort(Buffer.compare);
  const unique: Buffer[] = [];
  for (const key of keys) {
    const last = unique[unique.length - 1];
    if (last === undefined || Buffer.compare(last, key) !== 0) unique.push(key);
  }

  const encoded = encodeDomainSet(unique);
  if (!encoded) return undefined;

  const header = Buffer.concat([
    Buffer.from(MRS_MAGIC),
    Buffer.from([BEHAVIOR_DOMAIN]),
    int64(count),
    int64(0), // extra, reserved by mihomo
    encoded.bin,
  ]);
  return { body: zstdCompressSync(header), count };
}
