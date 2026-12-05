/** CopyField: read-only value with a copy button and inline success feedback. */
import { useState } from 'react';
import { copyText } from '../lib/clipboard';
import { cx } from '../lib/cx';
import { Button } from './Button';
import { IconCheck, IconCopy } from './Icons';
import { useToast } from '../state/toast';

export interface CopyFieldProps {
  value: string;
  label?: string;
  hint?: string;
  className?: string;
  /** Renders a taller mono block instead of a single-line input. */
  multiline?: boolean;
}

export function CopyField({ value, label, hint, className, multiline = false }: CopyFieldProps) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyText(value);
    if (!ok) {
      toast.error('复制失败，请手动选择文本复制');
      return;
    }
    setCopied(true);
    toast.success('已复制到剪贴板');
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className={cx('copy-field', className)}>
      {label !== undefined ? <span className="copy-field__label">{label}</span> : null}
      <div className="copy-field__row">
        <input
          className={cx('input', 'copy-field__input', multiline && 'copy-field__input--multiline')}
          value={value}
          readOnly
          aria-label={label ?? '可复制内容'}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button variant="secondary" onClick={handleCopy} title="复制">
          {copied ? <IconCheck /> : <IconCopy />}
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
      {hint !== undefined ? <span className="copy-field__hint">{hint}</span> : null}
    </div>
  );
}
