/**
 * `lib/upload`: the local-file helpers behind 「上传文件」/「更新订阅」. Pure functions, so
 * they run in the node test env with the global `File` (Node 20+ ships one).
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_UPLOAD_BYTES,
  UPLOAD_ACCEPT,
  applyPickedFile,
  labelFromFileName,
  readUploadText,
  uploadRejectReason,
} from '../../src/web/lib/upload';

function makeFile(content: string | string[], name = 'airport-2024.yaml'): File {
  return new File(Array.isArray(content) ? content : [content], name);
}

describe('uploadRejectReason', () => {
  it('accepts a normal config file', () => {
    expect(uploadRejectReason({ name: 'a.yaml', size: 1024 })).toBeUndefined();
    expect(uploadRejectReason({ name: 'a.yaml', size: MAX_UPLOAD_BYTES })).toBeUndefined();
  });

  it('rejects an empty file', () => {
    const reason = uploadRejectReason({ name: 'empty.yaml', size: 0 });
    expect(reason).toBe('文件是空的，请选择包含节点配置的文件');
  });

  it('rejects a file above the limit and names the limit', () => {
    const reason = uploadRejectReason({ name: 'huge.yaml', size: MAX_UPLOAD_BYTES + 1 });
    expect(reason).toContain('超过 2 MB');
  });

  it('advertises the extensions the picker accepts', () => {
    expect(UPLOAD_ACCEPT.split(',')).toContain('.yaml');
    expect(UPLOAD_ACCEPT.split(',')).toContain('.yml');
    expect(UPLOAD_ACCEPT.split(',')).toContain('.txt');
  });
});

describe('readUploadText', () => {
  it('reads the file as UTF-8 text', async () => {
    await expect(readUploadText(makeFile('proxies: []\n'))).resolves.toBe('proxies: []\n');
  });

  it('drops a leading UTF-8 BOM so the first YAML key stays intact', async () => {
    await expect(readUploadText(makeFile('\uFEFFproxies: []\n'))).resolves.toBe('proxies: []\n');
  });

  it('keeps a BOM that is not at the start', async () => {
    await expect(readUploadText(makeFile('a\n\uFEFFb'))).resolves.toBe('a\n\uFEFFb');
  });
});

describe('labelFromFileName', () => {
  it('strips the extension and keeps the base name', () => {
    expect(labelFromFileName('airport-2024.yaml')).toBe('airport-2024');
    expect(labelFromFileName('my.airport.v2.yml')).toBe('my.airport.v2');
    expect(labelFromFileName('nodes.txt')).toBe('nodes');
  });

  it('drops the directory part a browser may include', () => {
    expect(labelFromFileName('C:\\Users\\demo\\airport.yaml')).toBe('airport');
    expect(labelFromFileName('/tmp/airport.yaml')).toBe('airport');
  });

  it('trims, caps at 40 characters and returns an empty string when nothing is left', () => {
    expect(labelFromFileName('  spaced.yaml  ')).toBe('spaced');
    expect(labelFromFileName(`${'x'.repeat(60)}.yaml`)).toHaveLength(40);
    expect(labelFromFileName('.yaml')).toBe('');
    expect(labelFromFileName('   ')).toBe('');
  });
});

describe('applyPickedFile', () => {
  it('fills the label from the file name when the draft has none', async () => {
    const result = await applyPickedFile(makeFile('proxies: []\n'), { label: '' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.patch.label).toBe('airport-2024');
    expect(result.patch.fileName).toBe('airport-2024.yaml');
    expect(result.patch.content).toBe('proxies: []\n');
    expect(result.patch.fileSize).toBeGreaterThan(0);
  });

  it('keeps a label the user already typed', async () => {
    const result = await applyPickedFile(makeFile('proxies: []\n'), { label: '我的机场' });
    expect(result.ok && result.patch.label).toBe('我的机场');
  });

  it('falls back to the file name when the draft label is only whitespace', async () => {
    const result = await applyPickedFile(makeFile('proxies: []\n'), { label: '   ' });
    expect(result.ok && result.patch.label).toBe('airport-2024');
  });

  it('reports an oversize file instead of reading it', async () => {
    const big = makeFile(['x'.repeat(MAX_UPLOAD_BYTES + 1)], 'huge.yaml');
    const result = await applyPickedFile(big, { label: 'x' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('超过 2 MB');
  });

  it('reports an empty (or whitespace-only) file', async () => {
    const empty = await applyPickedFile(makeFile('', 'empty.yaml'), { label: '' });
    expect(empty.ok).toBe(false);

    const blank = await applyPickedFile(makeFile('  \n\t\n'), { label: '' });
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.error).toContain('文件是空的');
  });
});
