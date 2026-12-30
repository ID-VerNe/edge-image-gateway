import { escapeHtml } from '../../utils/escape';

export interface TextFieldOptions {
  id: string;
  label: string;
  type?: 'text' | 'number' | 'password' | 'url';
  placeholder?: string;
  value?: string;
  hint?: string;
  hintId?: string;
  step?: string;
  min?: string;
  readonly?: boolean;
  required?: boolean;
  oninput?: string;
  labelClass?: string;
}

export interface SelectOption {
  value: string;
  label: string;
  selected?: boolean;
}

export interface SelectFieldOptions {
  id: string;
  label: string;
  options: SelectOption[];
  onchange?: string;
  hint?: string;
  hintId?: string;
  labelClass?: string;
}

export interface TextareaFieldOptions {
  id: string;
  label: string;
  placeholder?: string;
  hint?: string;
  hintId?: string;
  rows?: number;
  readonly?: boolean;
  monospace?: boolean;
  labelClass?: string;
}

export interface FieldsetGroupOptions {
  id?: string;
  legend: string;
  content: string;
  className?: string;
}

export interface CopyFieldOptions {
  id: string;
  label: string;
  buttonLabel?: string;
  buttonAriaLabel?: string;
  buttonId?: string;
  placeholder?: string;
  onclick?: string;
  disabled?: boolean;
}

export interface CapacityFieldOptions {
  valueId: string;
  unitId: string;
  label: string;
  hint?: string;
  hintId?: string;
  required?: boolean;
}

function renderRequiredIndicator(required?: boolean): string {
  if (!required) return '';
  return ' <span class="required-marker" aria-hidden="true">*</span><span class="sr-only"> (required)</span>';
}

export function renderTextField(opts: TextFieldOptions): string {
  const type = opts.type || 'text';
  const hintId = opts.hint ? opts.hintId || `${opts.id}-hint` : '';
  const describedBy = hintId ? ` aria-describedby="${escapeHtml(hintId)}"` : '';
  const placeholderAttr = opts.placeholder ? ` placeholder="${escapeHtml(opts.placeholder)}"` : '';
  const valueAttr = opts.value !== undefined ? ` value="${escapeHtml(opts.value)}"` : '';
  const stepAttr = opts.step ? ` step="${escapeHtml(opts.step)}"` : '';
  const minAttr = opts.min ? ` min="${escapeHtml(opts.min)}"` : '';
  const readonlyAttr = opts.readonly ? ' readonly' : '';
  const requiredAttr = opts.required ? ' required aria-required="true"' : '';
  const oninputAttr = opts.oninput ? ` oninput="${escapeHtml(opts.oninput)}"` : '';
  const labelClass = opts.labelClass ? ` ${escapeHtml(opts.labelClass)}` : '';

  return `
    <div class="form-field">
      <label class="form-label${labelClass}" for="${escapeHtml(opts.id)}">${escapeHtml(opts.label)}${renderRequiredIndicator(opts.required)}</label>
      <input type="${escapeHtml(type)}" id="${escapeHtml(opts.id)}" class="form-control"${placeholderAttr}${valueAttr}${stepAttr}${minAttr}${readonlyAttr}${requiredAttr}${oninputAttr}${describedBy}>
      ${opts.hint ? `<div class="form-hint" id="${escapeHtml(hintId)}">${escapeHtml(opts.hint)}</div>` : ''}
      <p id="${escapeHtml(opts.id)}-error" class="field-error" hidden></p>
    </div>
  `;
}

export function renderSelectField(opts: SelectFieldOptions): string {
  const hintId = opts.hint ? opts.hintId || `${opts.id}-hint` : '';
  const describedBy = hintId ? ` aria-describedby="${escapeHtml(hintId)}"` : '';
  const onchangeAttr = opts.onchange ? ` onchange="${escapeHtml(opts.onchange)}"` : '';
  const labelClass = opts.labelClass ? ` ${escapeHtml(opts.labelClass)}` : '';
  const optionsHtml = opts.options
    .map(
      (o) =>
        `<option value="${escapeHtml(o.value)}"${o.selected ? ' selected' : ''}>${escapeHtml(o.label)}</option>`,
    )
    .join('');

  return `
    <div class="form-field">
      <label class="form-label${labelClass}" for="${escapeHtml(opts.id)}">${escapeHtml(opts.label)}</label>
      <select id="${escapeHtml(opts.id)}" class="form-control"${onchangeAttr}${describedBy}>${optionsHtml}</select>
      ${opts.hint ? `<div class="form-hint" id="${escapeHtml(hintId)}">${escapeHtml(opts.hint)}</div>` : ''}
    </div>
  `;
}

export function renderTextareaField(opts: TextareaFieldOptions): string {
  const hintId = opts.hint ? opts.hintId || `${opts.id}-hint` : '';
  const describedBy = hintId ? ` aria-describedby="${escapeHtml(hintId)}"` : '';
  const placeholderAttr = opts.placeholder ? ` placeholder="${escapeHtml(opts.placeholder)}"` : '';
  const readonlyAttr = opts.readonly ? ' readonly' : '';
  const monoClass = opts.monospace ? ' form-control-mono' : '';
  const rowsAttr = opts.rows ? ` rows="${opts.rows}"` : '';
  const labelClass = opts.labelClass ? ` ${escapeHtml(opts.labelClass)}` : '';

  return `
    <div class="form-field">
      <label class="form-label${labelClass}" for="${escapeHtml(opts.id)}">${escapeHtml(opts.label)}</label>
      <textarea id="${escapeHtml(opts.id)}" class="form-control${monoClass}"${rowsAttr}${placeholderAttr}${readonlyAttr}${describedBy}></textarea>
      ${opts.hint ? `<div class="form-hint" id="${escapeHtml(hintId)}">${escapeHtml(opts.hint)}</div>` : ''}
    </div>
  `;
}

export function renderFieldsetGroup(opts: FieldsetGroupOptions): string {
  const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
  const extraClass = opts.className ? ` ${escapeHtml(opts.className)}` : '';
  return `
    <fieldset${idAttr} class="form-fieldset${extraClass}">
      <legend class="form-legend">${escapeHtml(opts.legend)}</legend>
      ${opts.content}
    </fieldset>
  `;
}

export function renderCopyField(opts: CopyFieldOptions): string {
  const btnLabel = opts.buttonLabel || 'Copy';
  const btnAriaLabel = opts.buttonAriaLabel || `${btnLabel} ${opts.label}`;
  const btnIdAttr = opts.buttonId ? ` id="${escapeHtml(opts.buttonId)}"` : '';
  const placeholderAttr = opts.placeholder ? ` placeholder="${escapeHtml(opts.placeholder)}"` : '';
  const disabledAttr = opts.disabled ? ' disabled' : '';
  const onclickAttr = opts.onclick
    ? ` onclick="${escapeHtml(opts.onclick)}"`
    : ` onclick="copyWithFeedback(document.getElementById('${escapeHtml(opts.id)}').value, this)"`;

  return `
    <div class="copy-group">
      <label for="${escapeHtml(opts.id)}">${escapeHtml(opts.label)}</label>
      <div class="copy-row">
        <input type="text" id="${escapeHtml(opts.id)}" readonly${placeholderAttr} onclick="this.select()">
        <button type="button" class="btn btn-mini"${btnIdAttr} aria-label="${escapeHtml(btnAriaLabel)}"${disabledAttr}${onclickAttr}>${escapeHtml(btnLabel)}</button>
      </div>
    </div>
  `;
}

export function renderCapacityField(opts: CapacityFieldOptions): string {
  const hintId = opts.hint ? opts.hintId || `${opts.valueId}-hint` : '';
  const describedBy = hintId ? ` aria-describedby="${escapeHtml(hintId)}"` : '';
  const requiredAttr = opts.required ? ' required aria-required="true"' : '';
  return `
    <div class="form-field">
      <label class="form-label" for="${escapeHtml(opts.valueId)}">${escapeHtml(opts.label)}${renderRequiredIndicator(opts.required)}</label>
      <div class="capacity-input-row">
        <input type="number" id="${escapeHtml(opts.valueId)}" class="form-control" min="0" step="0.01"${requiredAttr}${describedBy}>
        <label class="sr-only" for="${escapeHtml(opts.unitId)}">${escapeHtml(opts.label)} unit</label>
        <select id="${escapeHtml(opts.unitId)}" class="form-control capacity-unit-select">
          <option value="MB">MB</option>
          <option value="GB" selected>GB</option>
        </select>
      </div>
      ${opts.hint ? `<div class="form-hint" id="${escapeHtml(hintId)}">${escapeHtml(opts.hint)}</div>` : ''}
      <p id="${escapeHtml(opts.valueId)}-error" class="field-error" hidden></p>
    </div>
  `;
}
