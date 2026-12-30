import { escapeHtml } from '../../utils/escape';

export type AdminIconName =
  | 'home'
  | 'audit'
  | 'lock'
  | 'settings'
  | 'box'
  | 'search'
  | 'check-square'
  | 'square'
  | 'invert'
  | 'grid'
  | 'list'
  | 'plus'
  | 'folder'
  | 'image'
  | 'upload'
  | 'close'
  | 'menu'
  | 'trash'
  | 'chevron-left'
  | 'chevron-right'
  | 'download';

const ICON_PATHS: Record<AdminIconName, string> = {
  home: '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline>',
  audit:
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>',
  settings:
    '<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>',
  box: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line>',
  search:
    '<circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>',
  'check-square':
    '<polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path>',
  square: '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>',
  invert:
    '<polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path>',
  grid: '<rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect>',
  list: '<line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>',
  folder:
    '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>',
  image:
    '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline>',
  upload:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line>',
  close: '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>',
  menu: '<line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="18" x2="21" y2="18"></line>',
  trash:
    '<path d="M3 6h18"></path><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path>',
  'chevron-left': '<polyline points="15 18 9 12 15 6"></polyline>',
  'chevron-right': '<polyline points="9 18 15 12 9 6"></polyline>',
  download:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>',
};

/**
 * Render a decorative inline SVG icon hidden from assistive technologies.
 */
export function renderIcon(name: AdminIconName, size = 18, extraStyle = ''): string {
  const paths = ICON_PATHS[name];
  const styleAttr = extraStyle ? ` style="${escapeHtml(extraStyle)}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"${styleAttr}>${paths}</svg>`;
}

export interface IconButtonOptions {
  id?: string;
  className?: string;
  ariaLabel: string;
  title?: string;
  icon: AdminIconName;
  iconSize?: number;
  onclick?: string;
  extraAttrs?: string;
}

/**
 * Render an accessible icon-only native button with required aria-label.
 */
export function renderIconButton(opts: IconButtonOptions): string {
  const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
  const clsAttr = opts.className ? ` class="${escapeHtml(opts.className)}"` : ' class="btn"';
  const titleAttr = opts.title ? ` title="${escapeHtml(opts.title)}"` : '';
  const onclickAttr = opts.onclick ? ` onclick="${escapeHtml(opts.onclick)}"` : '';
  const extra = opts.extraAttrs ? ` ${opts.extraAttrs}` : '';
  return `<button type="button"${idAttr}${clsAttr} aria-label="${escapeHtml(opts.ariaLabel)}"${titleAttr}${onclickAttr}${extra}>${renderIcon(opts.icon, opts.iconSize ?? 20)}</button>`;
}

export interface NavButtonOptions {
  id?: string;
  className?: string;
  icon: AdminIconName;
  label: string;
  active?: boolean;
  onclick?: string;
  dataAttrs?: Record<string, string>;
}

/**
 * Render a native <button type="button"> sidebar navigation item with aria-current support.
 */
export function renderNavButton(opts: NavButtonOptions): string {
  const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
  const activeClass = opts.active ? ' active' : '';
  const extraClass = opts.className ? ` ${escapeHtml(opts.className)}` : '';
  const ariaCurrent = opts.active ? ' aria-current="page"' : '';
  const onclickAttr = opts.onclick ? ` onclick="${escapeHtml(opts.onclick)}"` : '';
  const dataStr = opts.dataAttrs
    ? Object.entries(opts.dataAttrs)
        .map(([k, v]) => ` data-${escapeHtml(k)}="${escapeHtml(v)}"`)
        .join('')
    : '';
  return `<button type="button"${idAttr} class="tree-item${extraClass}${activeClass}"${ariaCurrent}${onclickAttr}${dataStr}>${renderIcon(opts.icon, 18)}<span>${escapeHtml(opts.label)}</span></button>`;
}
