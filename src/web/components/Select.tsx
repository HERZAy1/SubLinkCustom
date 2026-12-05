/** Select: native select with label / hint / error wiring and a themed chevron. */
import { useId } from 'react';
import type { SelectHTMLAttributes } from 'react';
import { cx } from '../lib/cx';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'children' | 'className'> {
  label?: string;
  hint?: string;
  error?: string;
  options: readonly SelectOption[];
  containerClassName?: string;
  className?: string;
}

export function Select({
  label,
  hint,
  error,
  options,
  containerClassName,
  className,
  id,
  required,
  ...rest
}: SelectProps) {
  const autoId = useId();
  const selectId = id ?? autoId;
  return (
    <div className={cx('field', containerClassName)}>
      {label !== undefined ? (
        <label className="field__label" htmlFor={selectId}>
          {label}
          {required ? <span className="field__required" aria-hidden="true"> *</span> : null}
        </label>
      ) : null}
      <div className="select-wrap">
        <select
          {...rest}
          id={selectId}
          required={required}
          className={cx('select', error && 'input--invalid', className)}
          aria-invalid={error ? true : undefined}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      {error ? (
        <span className="field__error" role="alert">
          {error}
        </span>
      ) : hint !== undefined ? (
        <span className="field__hint">{hint}</span>
      ) : null}
    </div>
  );
}
