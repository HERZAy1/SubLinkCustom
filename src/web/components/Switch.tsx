/** Switch: accessible on/off row (`role="switch"`, whole row is the hit area). */
import type { ReactNode } from 'react';

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  hint?: ReactNode;
  /** 原生 title：只留给标签被截断时补全文案，不用来解释选项的影响。 */
  title?: string;
  disabled?: boolean;
  ariaLabel?: string;
}

export function Switch({ checked, onChange, label, hint, title, disabled = false, ariaLabel }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      className="switch"
      title={title}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switch__text">
        <span className="switch__label">{label}</span>
        {hint !== undefined ? <span className="switch__hint">{hint}</span> : null}
      </span>
      <span className="switch__track" aria-hidden="true" />
    </button>
  );
}
