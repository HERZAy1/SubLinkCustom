/**
 * FilePicker: drop zone + hidden `<input type="file">` for picking a local config file.
 *
 * Controlled and server-render safe (nothing touches `window`/`document` during render):
 * the dialog owns the picked `File` — this component only reports it and renders the
 * file name / size the parent sends back.
 *
 * The input stays in the tab order (only visually clipped), so keyboard users reach it
 * with Tab and open the native picker with Enter/Space; `.dropzone:focus-within` draws
 * the focus ring around the whole zone.
 */
import { useRef, useState } from 'react';
import type { ChangeEvent, DragEvent, ReactNode } from 'react';
import { cx } from '../lib/cx';
import { formatBytes } from '../lib/format';
import { MAX_UPLOAD_BYTES, UPLOAD_ACCEPT } from '../lib/upload';
import { IconClose, IconUpload } from './Icons';
import { Field } from './Input';

export interface FilePickerProps {
  label?: string;
  accept?: string;
  /** Name of the picked file; absent = nothing picked yet. */
  fileName?: string;
  fileSize?: number;
  hint?: ReactNode;
  error?: string;
  /** The parent is reading the file: the zone shows 读取中… and ignores clicks. */
  busy?: boolean;
  disabled?: boolean;
  /** `undefined` means "移除" — the parent clears the file (and usually the content). */
  onPick: (file: File | undefined) => void;
}

export function FilePicker({
  label = '配置文件',
  accept = UPLOAD_ACCEPT,
  fileName,
  fileSize,
  hint,
  error,
  busy = false,
  disabled = false,
  onPick,
}: FilePickerProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const locked = disabled || busy;
  const picked = fileName !== undefined;

  // Clearing `input.value` right after the pick keeps 「选同一个文件两次」 working: the
  // change event only fires when the native value actually changes.
  const pick = (file: File | undefined) => {
    if (inputRef.current) inputRef.current.value = '';
    onPick(file);
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    pick(event.target.files?.[0]);
  };

  const openPicker = () => {
    if (!locked) inputRef.current?.click();
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (locked) return;
    // Preventing the default is what makes the element a valid drop target.
    event.preventDefault();
    setDragging(true);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (locked) return;
    pick(event.dataTransfer?.files?.[0]);
  };

  return (
    <Field label={label} hint={hint} error={error}>
      <div
        className={cx(
          'dropzone',
          dragging && 'dropzone--active',
          picked && 'dropzone--picked',
          locked && 'dropzone--disabled',
          error !== undefined && 'dropzone--invalid',
        )}
        onClick={openPicker}
        onDragOver={handleDragOver}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <input
          ref={inputRef}
          className="dropzone__input"
          type="file"
          accept={accept}
          disabled={locked}
          onChange={handleChange}
          aria-label={label}
        />
        <span className="dropzone__icon" aria-hidden="true">
          <IconUpload size={18} />
        </span>
        <div className="dropzone__body">
          <span className="dropzone__title">
            {busy ? '读取中…' : picked ? '已选择文件' : '点击选择文件，或把文件拖到这里'}
          </span>
          {picked ? (
            <span className="dropzone__meta">
              {fileName}
              {fileSize !== undefined ? ` · ${formatBytes(fileSize)}` : ''}
            </span>
          ) : (
            <span className="dropzone__meta">
              {`支持 ${accept} · 最大 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB · 只在本机读取`}
            </span>
          )}
        </div>
        {picked && !busy ? (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={locked}
            onClick={(event) => {
              // The zone itself opens the picker; 移除 must not do both.
              event.stopPropagation();
              pick(undefined);
            }}
          >
            <IconClose size={13} />
            移除
          </button>
        ) : null}
      </div>
    </Field>
  );
}
