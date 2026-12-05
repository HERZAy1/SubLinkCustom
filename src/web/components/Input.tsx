/** Input / TextArea / Field: labelled text controls with hint + error wiring. */
import { useId } from 'react';
import type { InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react';
import { cx } from '../lib/cx';

export interface FieldProps {
  label?: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string;
  required?: boolean;
  className?: string;
  children: ReactNode;
}

export function Field({ label, htmlFor, hint, error, required, className, children }: FieldProps) {
  return (
    <div className={cx('field', className)}>
      {label !== undefined ? (
        <label className="field__label" htmlFor={htmlFor}>
          {label}
          {required ? <span className="field__required" aria-hidden="true"> *</span> : null}
        </label>
      ) : null}
      {children}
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

interface FieldMeta {
  label?: string;
  hint?: string;
  error?: string;
  containerClassName?: string;
}

export interface InputProps extends FieldMeta, Omit<InputHTMLAttributes<HTMLInputElement>, 'className'> {
  className?: string;
}

export function Input({
  label,
  hint,
  error,
  containerClassName,
  className,
  id,
  required,
  ...rest
}: InputProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  return (
    <Field
      label={label}
      htmlFor={inputId}
      hint={hint}
      error={error}
      required={required}
      className={containerClassName}
    >
      <input
        {...rest}
        id={inputId}
        required={required}
        className={cx('input', error && 'input--invalid', className)}
        aria-invalid={error ? true : undefined}
      />
    </Field>
  );
}

export interface TextAreaProps extends FieldMeta, Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className'> {
  className?: string;
}

export function TextArea({
  label,
  hint,
  error,
  containerClassName,
  className,
  id,
  required,
  ...rest
}: TextAreaProps) {
  const autoId = useId();
  const areaId = id ?? autoId;
  return (
    <Field
      label={label}
      htmlFor={areaId}
      hint={hint}
      error={error}
      required={required}
      className={containerClassName}
    >
      <textarea
        {...rest}
        id={areaId}
        required={required}
        className={cx('textarea', error && 'input--invalid', className)}
        aria-invalid={error ? true : undefined}
      />
    </Field>
  );
}
