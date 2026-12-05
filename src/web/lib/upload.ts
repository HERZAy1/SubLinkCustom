/**
 * Local-file helpers for the subscription dialogs (「上传文件」/「更新订阅」).
 *
 * Kept as pure functions with no window/document access so the node test env can drive
 * them directly: the dialogs own the form state, this module owns the limits, the text
 * decoding and the label fallback.
 */

/** 2 MB: a few thousand nodes fit comfortably; anything bigger is not a subscription. */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** `.json` / `.conf` are accepted too: some panels hand out those extensions for the same YAML. */
export const UPLOAD_ACCEPT = '.yaml,.yml,.txt,.json,.conf';

/** The two fields a `<input type="file">` is judged on — a `File` satisfies this. */
export interface UploadFileInfo {
  name: string;
  size: number;
}

/** Rejection reason (Chinese, shown in the drop zone) or `undefined` when the file is fine. */
export function uploadRejectReason(file: UploadFileInfo): string | undefined {
  if (file.size <= 0) return '文件是空的，请选择包含节点配置的文件';
  if (file.size > MAX_UPLOAD_BYTES) {
    return `文件超过 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB，请改用订阅链接或粘贴内容`;
  }
  return undefined;
}

/** Read a picked file as text, dropping the UTF-8 BOM (it would corrupt the first YAML key). */
export async function readUploadText(file: File): Promise<string> {
  const text = await file.text();
  return text.replace(/^\uFEFF/, '');
}

/** Default label from a file name: `airport-2024.yaml` → `airport-2024`, capped at 40 chars. */
export function labelFromFileName(name: string): string {
  const base = name
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '')
    .trim();
  return base.slice(0, 40);
}

export interface PickedFilePatch {
  content: string;
  fileName: string;
  fileSize: number;
  label: string;
}

export type PickedFileResult =
  | { ok: true; patch: PickedFilePatch }
  | { ok: false; error: string };

/**
 * Validate + read one picked file and build the draft patch for it.
 * An empty draft label falls back to the file name; a user-typed label always wins.
 */
export async function applyPickedFile(
  file: File,
  draft: { label: string },
): Promise<PickedFileResult> {
  const reason = uploadRejectReason(file);
  if (reason !== undefined) return { ok: false, error: reason };

  let content: string;
  try {
    content = await readUploadText(file);
  } catch {
    return { ok: false, error: '读取文件失败，请重试或改用「粘贴内容」' };
  }
  if (!content.trim()) return { ok: false, error: '文件是空的，请选择包含节点配置的文件' };

  const label = draft.label.trim() ? draft.label : labelFromFileName(file.name);
  return {
    ok: true,
    patch: { content, fileName: file.name, fileSize: file.size, label },
  };
}
