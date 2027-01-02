export const CSS = `
  :root {
    color-scheme: light dark;

    /* Role-Split WCAG AA (>= 4.5:1) Design Tokens - Light */
    --bg: #F8FAFC;
    --surface: #FFFFFF;
    --border: #E2E8F0;
    --control-border: #64748B;
    --focus-ring: #4F46E5;
    --lightbox-border: #94A3B8;
    --lightbox-success-text: #4ADE80;
    --text-1: #0F172A;
    --text-2: #475569;

    --primary: #4F46E5;
    --primary-h: #4338CA;
    --primary-on-fill: #FFFFFF;
    --primary-text: #4338CA;

    --danger: #DC2626;
    --danger-h: #B91C1C;
    --danger-text: #B91C1C;
    --danger-hover-bg: #FEF2F2;

    --success: #16A34A;
    --success-text: #15803D;

    --warning: #D97706;
    --warning-text: #B45309;

    --active-bg: #EEF2FF;
    --secondary-bg: #EEF2FF;
    --secondary-bg-h: #E0E7FF;
    --table-stripe: rgba(241, 245, 249, 0.55);

    --badge-info-bg: #E1F0FA;
    --badge-info-text: #0550AE;
    --badge-success-bg: #DCFCE7;
    --badge-success-text: #166534;
    --badge-primary-bg: #DBEAFE;
    --badge-primary-text: #1E40AF;
    --badge-danger-bg: #FEE2E2;
    --badge-danger-text: #991B1B;
    --badge-warning-bg: #FEF3C7;
    --badge-warning-text: #92400E;

    --banner-warn-bg: #FEF3C7;
    --banner-warn-border: #D97706;
    --banner-warn-text: #78350F;

    --error-banner-bg: #FEF2F2;
    --error-banner-border: #FCA5A5;
    --error-banner-text: #991B1B;

    --icon-blue-bg: #E0F2FE;
    --icon-blue-fg: #0369A1;
    --icon-indigo-bg: #EEF2FF;
    --icon-indigo-fg: #4338CA;
    --icon-amber-bg: #FEF3C7;
    --icon-amber-fg: #B45309;

    --radius: 10px;
    --radius-sm: 6px;
    --shadow-sm: 0 1px 2px rgba(0,0,0,.04);
    --shadow-md: 0 4px 12px rgba(15,23,42,.08);
    --sidebar-width: 240px;
    --header-height: 64px;

    /* Legacy Mapping */
    --kami-ink: var(--text-1);
    --kami-ink-muted: var(--text-2);
    --kami-blue: var(--primary);
    --kami-border: var(--border);
    --github-gray: #F1F5F9;
    --header-bg: #0F172A;
    --card-bg: var(--surface);
    --overlay-bg: rgba(15, 23, 42, 0.6);
    --modal-bg: var(--surface);
    --body-bg: var(--bg);
  }

  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0B0E14;
      --surface: #11141A;
      --border: #1F2937;
      --control-border: #64748B;
      --focus-ring: #818CF8;
      --lightbox-border: #94A3B8;
      --lightbox-success-text: #4ADE80;
      --text-1: #F8FAFC;
      --text-2: #94A3B8;

      --primary: #4F46E5;
      --primary-h: #4338CA;
      --primary-on-fill: #FFFFFF;
      --primary-text: #A5B4FC;

      --danger: #EF4444;
      --danger-h: #DC2626;
      --danger-text: #F87171;
      --danger-hover-bg: #2A1519;

      --success: #22C55E;
      --success-text: #4ADE80;

      --warning: #F59E0B;
      --warning-text: #FBBF24;

      --active-bg: #1E2240;
      --secondary-bg: #1E2240;
      --secondary-bg-h: #282D54;
      --table-stripe: rgba(30, 41, 59, 0.45);

      --badge-info-bg: #172554;
      --badge-info-text: #93C5FD;
      --badge-success-bg: #14532D;
      --badge-success-text: #86EFAC;
      --badge-primary-bg: #1E3A5F;
      --badge-primary-text: #93C5FD;
      --badge-danger-bg: #450A0A;
      --badge-danger-text: #FCA5A5;
      --badge-warning-bg: #451A03;
      --badge-warning-text: #FDE68A;

      --banner-warn-bg: #292008;
      --banner-warn-border: #92400E;
      --banner-warn-text: #FDE68A;

      --error-banner-bg: #2A1519;
      --error-banner-border: #7F1D1D;
      --error-banner-text: #FCA5A5;

      --icon-blue-bg: #0C2D48;
      --icon-blue-fg: #38BDF8;
      --icon-indigo-bg: #1E2240;
      --icon-indigo-fg: #A5B4FC;
      --icon-amber-bg: #3B2306;
      --icon-amber-fg: #FBBF24;

      --github-gray: #1A1F26;
      --overlay-bg: rgba(2, 6, 23, 0.72);
    }
  }

  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: 'Inter', -apple-system, system-ui, sans-serif;
    background: var(--bg);
    color: var(--text-1);
    height: 100dvh;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    -webkit-font-smoothing: antialiased;
    overflow: hidden;
  }

  input, select, textarea {
    font-family: inherit;
    color: var(--text-1);
    background: var(--surface);
    border: 1px solid var(--control-border);
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  header {
    height: var(--header-height);
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0 1.5rem;
    flex-shrink: 0;
    z-index: 100;
  }
  .header-left {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
  }
  .mobile-menu-btn {
    display: none;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: var(--radius-sm);
    border: 1px solid var(--control-border);
    background: var(--surface);
    color: var(--text-1);
    cursor: pointer;
    flex-shrink: 0;
  }
  .mobile-menu-btn:hover { background: var(--bg); }

  .logo {
    font-size: 1.125rem;
    font-weight: 700;
    letter-spacing: -0.025em;
    color: var(--text-1);
    text-decoration: none;
    display: block;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .logo:hover { color: var(--primary-text); }

  .user-capsule {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.375rem 0.75rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9999px;
    cursor: default;
    transition: all 0.2s;
    flex-shrink: 0;
  }
  .user-capsule:hover { background: var(--surface); border-color: var(--primary); }
  .user-avatar {
    width: 28px;
    height: 28px;
    background: var(--primary);
    color: var(--primary-on-fill);
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-size: 0.75rem;
    font-weight: 700;
    flex-shrink: 0;
  }
  .user-details { line-height: 1.2; }
  .user-name { font-size: 0.8125rem; font-weight: 600; color: var(--text-1); }
  .user-email { font-size: 0.6875rem; color: var(--text-2); }

  .app-container {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
    position: relative;
  }

  dialog.mobile-nav-dialog {
    margin: 0;
    padding: 0;
    border: none;
    width: min(280px, 85vw);
    height: 100dvh;
    max-width: 85vw;
    max-height: 100dvh;
    background: var(--surface);
    color: var(--text-1);
    box-shadow: var(--shadow-md);
  }
  dialog.mobile-nav-dialog:not([open]) { display: none; }
  dialog.mobile-nav-dialog[open] {
    display: flex;
    flex-direction: column;
  }
  dialog.mobile-nav-dialog::backdrop {
    background: var(--overlay-bg);
    backdrop-filter: blur(4px);
  }
  .mobile-nav-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.875rem 1rem;
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .mobile-nav-title {
    font-size: 0.875rem;
    font-weight: 700;
    color: var(--text-1);
  }
  .mobile-nav-close-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: var(--radius-sm);
    border: 1px solid var(--control-border);
    background: var(--surface);
    color: var(--text-1);
    cursor: pointer;
    flex-shrink: 0;
  }
  .mobile-nav-close-btn:hover { background: var(--bg); }
  .mobile-nav-mount {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  aside {
    width: var(--sidebar-width);
    border-right: 1px solid var(--border);
    background: var(--surface);
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
  }
  .sidebar-content {
    flex: 1;
    overflow-y: auto;
    padding: 1rem 0.75rem;
  }
  .sidebar-header {
    padding: 0.5rem 0.75rem;
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-2);
    margin-bottom: 0.5rem;
  }
  .nav-group { margin-bottom: 1.5rem; }

  .tree-item {
    width: 100%;
    text-align: left;
    border: none;
    background: transparent;
    font-family: inherit;
    padding: 0.625rem 0.75rem;
    font-size: 0.875rem;
    font-weight: 500;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    cursor: pointer;
    color: var(--text-2);
    border-radius: var(--radius-sm);
    transition: all 0.2s;
    margin-bottom: 2px;
  }
  .tree-item:hover { background: var(--bg); color: var(--text-1); }
  .tree-item svg,
  .btn svg,
  .mobile-menu-btn svg,
  .mobile-nav-close-btn svg {
    flex-shrink: 0;
  }
  .tree-item.active {
    background: var(--active-bg);
    color: var(--primary-text);
    font-weight: 600;
    border-left: 3px solid var(--primary);
    border-top-left-radius: 0;
    border-bottom-left-radius: 0;
  }

  .sidebar-footer {
    border-top: 1px solid var(--border);
    padding: 1rem;
    background: var(--surface);
    flex-shrink: 0;
  }
  .sidebar-footer-text {
    font-size: 0.75rem;
    color: var(--text-2);
    text-align: center;
    font-weight: 500;
  }

  main {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    scroll-padding-top: calc(var(--sticky-toolbar-height, 72px) + 12px);
    background: var(--bg);
    min-width: 0;
  }
  .admin-view {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .admin-view[hidden] { display: none; }

  .view-title {
    margin: 0;
    font-size: 1rem;
    font-weight: 600;
    color: var(--text-1);
    line-height: 1.4;
  }
  .section-heading {
    margin: 0 0 1.5rem 0;
    font-size: 1.125rem;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: var(--text-1);
  }
  .card-heading {
    margin: 0 0 0.5rem 0;
    font-size: 1rem;
    font-weight: 600;
    color: var(--text-1);
  }

  .sticky-toolbar-stack {
    position: sticky;
    top: 0;
    z-index: 50;
    background: var(--bg);
  }
  .toolbar {
    padding: 1rem 1.5rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.75rem 1rem;
    background: var(--bg);
    position: sticky;
    top: 0;
    z-index: 50;
    min-height: 72px;
  }
  .sticky-toolbar-stack > .toolbar {
    position: static;
    top: auto;
    z-index: auto;
  }
  .bulk-toolbar {
    display: none;
    min-height: auto;
    padding: 0.75rem 1.5rem;
    background: var(--banner-warn-bg);
    color: var(--banner-warn-text);
    border-bottom: 1px solid var(--banner-warn-border);
  }
  .bulk-toolbar[hidden] { display: none; }
  .bulk-toolbar-inner {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.75rem;
    font-weight: 600;
    width: 100%;
  }

  .breadcrumbs {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.375rem;
    font-size: 1rem;
    flex: 1 1 200px;
    min-width: 0;
  }
  .breadcrumb-item {
    border: none;
    background: transparent;
    padding: 0.125rem 0.25rem;
    border-radius: 4px;
    font-family: inherit;
    font-size: inherit;
    color: var(--text-2);
    cursor: pointer;
    transition: color 0.2s;
  }
  .breadcrumb-item:hover { color: var(--primary-text); }
  .breadcrumb-item.current { color: var(--text-1); font-weight: 600; cursor: default; }
  .breadcrumb-sep { color: var(--text-2); opacity: 0.6; user-select: none; }

  .search-box {
    position: relative;
    flex: 0 1 240px;
    min-width: 180px;
  }
  .search-input {
    padding: 0.5rem 0.75rem 0.5rem 2.25rem;
    border-radius: var(--radius-sm);
    border: 1px solid var(--control-border);
    background: var(--surface);
    color: var(--text-1);
    width: 100%;
    font-size: 0.875rem;
    transition: all 0.2s;
  }
  .search-input:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(79, 70, 229, 0.15); }
  .search-icon {
    position: absolute;
    left: 0.75rem;
    top: 50%;
    transform: translateY(-50%);
    color: var(--text-2);
    font-size: 0.875rem;
    display: flex;
    pointer-events: none;
  }

  .actions {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    flex-wrap: wrap;
    flex-shrink: 0;
  }
  .btn {
    padding: 0.5rem 0.875rem;
    border-radius: var(--radius-sm);
    font-family: inherit;
    font-size: 0.875rem;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid var(--control-border);
    background: var(--surface);
    color: var(--text-1);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    transition: all 0.2s;
    box-shadow: var(--shadow-sm);
    white-space: nowrap;
  }
  .btn:hover { background: var(--bg); border-color: var(--text-2); }
  .btn:active { transform: scale(0.96); }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }

  .btn-primary {
    background: var(--primary);
    color: var(--primary-on-fill);
    border-color: var(--primary);
  }
  .btn-primary:hover { background: var(--primary-h); border-color: var(--primary-h); }

  .btn-danger {
    color: var(--danger-text);
    border-color: var(--danger);
    background: transparent;
  }
  .btn-danger:hover { background: var(--danger-hover-bg); }

  .btn-secondary {
    background: var(--secondary-bg);
    color: var(--primary-text);
    border-color: transparent;
  }
  .btn-secondary:hover { background: var(--secondary-bg-h); }

  .btn-mini { padding: 0.25rem 0.5rem; font-size: 0.75rem; font-weight: 500; border-radius: 4px; }
  .btn.is-copied { color: var(--success-text); }

  .content-area { padding: 0 1.5rem 2.5rem 1.5rem; }

  .file-list-card {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: var(--shadow-sm);
    width: 100%;
  }

  .table-scroll {
    width: 100%;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }

  .file-table,
  .token-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.875rem;
  }
  .file-table td,
  .token-table td {
    padding: 0.75rem 1rem;
  }
  .file-table .col-select { width: 48px; text-align: center; }
  .file-table .col-icon { width: 48px; text-align: center; }
  .file-table .col-size { width: 100px; white-space: nowrap; }
  .file-table .col-type { width: 84px; white-space: nowrap; }
  .file-table .col-actions { width: 180px; text-align: right; }
  .file-table tbody tr:hover,
  .token-table tbody tr:hover {
    background: var(--bg);
  }
  .file-row-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.375rem;
    flex-wrap: nowrap;
  }
  .file-checkbox,
  .select-all-checkbox {
    width: 24px;
    height: 24px;
    margin: 0;
    cursor: pointer;
    accent-color: var(--primary);
    vertical-align: middle;
  }
  .grid-checkbox-hit {
    position: absolute;
    top: 0.375rem;
    left: 0.375rem;
    z-index: 10;
    width: 32px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--surface) 82%, transparent);
    cursor: pointer;
    overflow: visible;
  }

  .file-name {
    border: none;
    background: transparent;
    padding: 0.125rem 0.25rem;
    margin: -0.125rem -0.25rem;
    border-radius: 4px;
    font-family: inherit;
    font-size: inherit;
    color: var(--text-1);
    font-weight: 500;
    cursor: pointer;
    text-decoration: none;
    text-align: left;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    display: inline-block;
  }
  .file-name:hover { color: var(--primary-text); text-decoration: underline; }

  .file-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 1.25rem; }
  .grid-item {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: var(--surface);
    transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
    box-shadow: var(--shadow-sm);
    position: relative;
  }
  .grid-item:hover { transform: translateY(-4px); box-shadow: var(--shadow-md); border-color: var(--primary); }

  .grid-preview-btn {
    border: none;
    padding: 0;
    margin: 0;
    background: var(--bg);
    width: 100%;
    aspect-ratio: 1 / 1;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    overflow: hidden;
    flex-shrink: 0;
  }
  .grid-preview {
    width: 100%;
    height: 100%;
    object-fit: cover;
    background: var(--bg);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 2.5rem;
    transition: transform 0.5s;
  }
  .grid-item:hover .grid-preview { transform: scale(1.05); }

  .grid-info { padding: 1rem; flex: 1; display: flex; flex-direction: column; gap: 0.75rem; min-height: 0; }
  .grid-name {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text-1);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    display: block;
  }
  .grid-actions { display: flex; gap: 0.5rem; }

  .stat-card {
    padding: 1.5rem;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow-sm);
  }
  .stats-highlight { display: flex; align-items: center; gap: 1.25rem; }
  .stats-icon {
    width: 48px;
    height: 48px;
    border-radius: 12px;
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .icon-blue { background: var(--icon-blue-bg); color: var(--icon-blue-fg); }
  .icon-indigo { background: var(--icon-indigo-bg); color: var(--icon-indigo-fg); }
  .icon-amber { background: var(--icon-amber-bg); color: var(--icon-amber-fg); }

  .stat-label { font-size: 0.75rem; font-weight: 600; color: var(--text-2); text-transform: uppercase; margin-bottom: 0.25rem; letter-spacing: 0.025em; }
  .stat-value { font-size: 1.5rem; font-weight: 800; color: var(--text-1); letter-spacing: -0.025em; }

  .text-muted { color: var(--text-2); }
  .text-primary { color: var(--primary-text); }
  .text-success { color: var(--success-text); }
  .text-warning { color: var(--warning-text); }
  .text-danger { color: var(--danger-text); }

  table { width: 100%; border-collapse: collapse; min-width: 640px; }
  th { background: var(--bg); padding: 0.75rem 1rem; text-align: left; font-size: 0.75rem; font-weight: 600; text-transform: uppercase; color: var(--text-2); border-bottom: 1px solid var(--border); }
  td { padding: 1rem; border-bottom: 1px solid var(--border); vertical-align: middle; color: var(--text-1); }
  tr:nth-child(even) { background: var(--table-stripe); }

  .badge { padding: 0.25rem 0.625rem; border-radius: 9999px; font-size: 0.75rem; font-weight: 600; text-transform: uppercase; display: inline-block; }
  .badge-success { background: var(--badge-success-bg); color: var(--badge-success-text); }
  .badge-primary { background: var(--badge-primary-bg); color: var(--badge-primary-text); }
  .badge-danger { background: var(--badge-danger-bg); color: var(--badge-danger-text); }
  .badge-warning { background: var(--badge-warning-bg); color: var(--badge-warning-text); }
  .badge-scope {
    display: inline-block;
    background: var(--badge-info-bg);
    color: var(--badge-info-text);
    border: 1px solid transparent;
    padding: 2px 6px;
    border-radius: 4px;
    font-size: 0.75rem;
    font-weight: 600;
    margin-right: 4px;
  }

  .progress-bg { height: 0.5rem; width: 100%; background: var(--bg); border-radius: 9999px; overflow: hidden; border: 1px solid var(--border); }
  .progress-fill { height: 100%; border-radius: 9999px; transition: width 0.3s; }

  .error-banner {
    padding: 1.5rem;
    margin: 1rem;
    border-radius: var(--radius);
    background: var(--error-banner-bg);
    border: 1px solid var(--error-banner-border);
    color: var(--error-banner-text);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    text-align: center;
  }
  .error-banner-msg {
    font-size: 0.875rem;
    font-weight: 500;
  }
  .empty-state {
    padding: 3.5rem 1.5rem;
    text-align: center;
    color: var(--text-2);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.875rem;
  }
  .empty-state-icon {
    color: var(--primary-text);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .empty-state-title {
    font-size: 1rem;
    font-weight: 700;
    color: var(--text-1);
    margin: 0;
  }
  .empty-state-desc {
    font-size: 0.875rem;
    color: var(--text-2);
    max-width: 380px;
    margin: 0;
    line-height: 1.5;
  }

  /* Shared Accessible Form Controls */
  .form-stack { display: grid; gap: 1rem; }
  .form-field { display: flex; flex-direction: column; gap: 0.375rem; }
  .form-label {
    display: block;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-1);
  }
  .required-marker {
    color: var(--danger-text);
    font-weight: 700;
  }
  .field-error {
    margin: 0;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--danger-text);
    line-height: 1.4;
  }
  .field-error[hidden] { display: none; }
  .form-control {
    width: 100%;
    padding: 0.625rem 0.75rem;
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text-1);
    font-size: 0.875rem;
  }
  .form-control[aria-invalid="true"] {
    border-color: var(--danger);
  }
  .form-control-mono {
    font-family: monospace;
    font-size: 0.8125rem;
    min-height: 100px;
  }
  .form-hint {
    font-size: 0.75rem;
    color: var(--text-2);
    line-height: 1.4;
    white-space: pre-wrap;
  }
  .form-fieldset {
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
    padding: 0.75rem 1rem;
    margin: 0;
  }
  .form-legend {
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-1);
    padding: 0 0.25rem;
  }
  .checkbox-row {
    display: flex;
    flex-wrap: wrap;
    gap: 1.25rem;
    margin-top: 0.25rem;
  }
  .checkbox-label {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.875rem;
    color: var(--text-1);
    cursor: pointer;
  }
  .capacity-input-row {
    display: flex;
    gap: 0.5rem;
  }
  .capacity-unit-select {
    width: 96px;
    flex-shrink: 0;
  }
  .advanced-details {
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
    padding: 0.75rem;
    background: var(--bg);
  }
  .folder-skip-notice {
    margin: 0 0 1rem 0;
    padding: 0.625rem 0.875rem;
    border-radius: var(--radius-sm);
    background: var(--banner-warn-bg);
    border: 1px solid var(--banner-warn-border);
    color: var(--banner-warn-text);
    font-size: 0.8125rem;
    font-weight: 500;
  }
  .folder-skip-notice[hidden] { display: none; }
  .rename-preview {
    margin-top: 1rem;
    padding: 0.75rem;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--bg);
    font-size: 0.8125rem;
  }
  .rename-preview[hidden] { display: none; }
  .rename-preview-title {
    font-weight: 600;
    color: var(--text-1);
    margin-bottom: 0.5rem;
  }
  .rename-preview-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.375rem;
  }
  .rename-preview-item {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.375rem;
    font-family: monospace;
    font-size: 0.75rem;
    word-break: break-all;
  }
  .rename-preview-old { color: var(--text-2); text-decoration: line-through; }
  .rename-preview-new { color: var(--primary-text); font-weight: 600; }
  .share-result-header {
    display: flex;
    justify-content: flex-end;
    margin-bottom: 0.375rem;
  }
  .advanced-details summary {
    cursor: pointer;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-2);
  }
  .advanced-details[open] summary {
    margin-bottom: 0.75rem;
    color: var(--text-1);
  }
  .token-banner {
    display: none;
    margin-top: 1.25rem;
    padding: 1rem 1.25rem;
    background: var(--banner-warn-bg);
    border: 1px solid var(--banner-warn-border);
    border-radius: var(--radius-sm);
    color: var(--banner-warn-text);
    word-break: break-all;
  }
  .token-banner-title {
    font-weight: 700;
    font-size: 0.75rem;
    text-transform: uppercase;
    margin-bottom: 0.5rem;
    color: var(--banner-warn-text);
  }
  .token-banner-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .token-value {
    color: var(--text-1);
    font-weight: 700;
    font-family: monospace;
    font-size: 0.9375rem;
    word-break: break-all;
  }

  /* Native <dialog> Modals & Lightbox */
  dialog.modal {
    border: none;
    padding: 0;
    margin: auto;
    background: transparent;
    color: var(--text-1);
    max-width: calc(100vw - 2rem);
    max-height: calc(100dvh - 2rem);
    overflow: visible;
  }
  dialog.modal:not([open]) { display: none; }
  dialog.modal[open] {
    display: flex;
    align-items: center;
    justify-content: center;
  }
  dialog.modal::backdrop {
    background: var(--overlay-bg);
    backdrop-filter: blur(4px);
  }
  .modal-content {
    background: var(--surface);
    color: var(--text-1);
    border-radius: var(--radius);
    padding: 1.5rem 2rem;
    width: min(460px, calc(100vw - 2rem));
    max-height: 90dvh;
    overflow-y: auto;
    border: 1px solid var(--border);
    box-shadow: var(--shadow-md);
    position: relative;
  }
  .modal-content-wide {
    width: min(540px, calc(100vw - 2rem));
  }
  .modal-title {
    margin: 0 0 1rem 0;
    font-size: 1.125rem;
    font-weight: 700;
    color: var(--text-1);
  }
  .modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.75rem;
    margin-top: 1.5rem;
    flex-wrap: wrap;
  }

  /* Top-layer Popover Toast & Loader */
  #toast {
    position: fixed;
    inset: auto 1.5rem 1.5rem auto;
    margin: 0;
    border: 1px solid var(--border);
    background: var(--text-1);
    color: var(--surface);
    padding: 0.75rem 1.25rem;
    border-radius: var(--radius-sm);
    font-size: 0.875rem;
    font-weight: 500;
    max-width: min(420px, calc(100vw - 3rem));
    display: none;
    z-index: 2000;
    box-shadow: var(--shadow-md);
  }
  #toast.toast-visible { display: block; }
  #toast.toast-success { background: var(--badge-success-bg); color: var(--badge-success-text); border-color: var(--success); }
  #toast.toast-warning { background: var(--banner-warn-bg); color: var(--banner-warn-text); border-color: var(--banner-warn-border); }
  #toast.toast-error { background: var(--error-banner-bg); color: var(--error-banner-text); border-color: var(--error-banner-border); }

  .loading-overlay {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100dvh;
    max-width: none;
    max-height: none;
    margin: 0;
    border: none;
    padding: 1.5rem;
    background: var(--overlay-bg);
    display: none;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    z-index: 1500;
    backdrop-filter: blur(4px);
  }
  .loading-overlay.loader-visible { display: flex; }

  #dropzone {
    position: fixed;
    inset: 0;
    background: rgba(79, 70, 229, 0.12);
    border: 3px dashed var(--primary);
    z-index: 1600;
    display: none;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }
  #dropzone h2 {
    background: var(--surface);
    padding: 1.5rem 3rem;
    border-radius: var(--radius);
    box-shadow: var(--shadow-md);
    border: 1px solid var(--primary);
    color: var(--primary-text);
  }

  dialog#lightbox {
    --focus-ring: #818CF8;
    --focus-halo: #0F172A;
    border: none;
    padding: 0;
    margin: 0;
    width: 100vw;
    height: 100dvh;
    max-width: none;
    max-height: none;
    background: rgba(2, 6, 23, 0.96);
    color: #F8FAFC;
  }
  dialog#lightbox:not([open]) { display: none; }
  dialog#lightbox[open] {
    display: flex;
    flex-direction: column;
  }
  dialog#lightbox::backdrop {
    background: rgba(2, 6, 23, 0.85);
    backdrop-filter: blur(4px);
  }
  .lightbox-header {
    height: 64px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0 1.5rem;
    color: #F8FAFC;
    border-bottom: 1px solid #1E293B;
    flex-shrink: 0;
  }
  .lightbox-header-meta {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
  }
  .lightbox-header-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
  }
  .lightbox-download-btn {
    background: #1E293B;
    border: 1px solid var(--lightbox-border);
    color: #F8FAFC;
    text-decoration: none;
    height: 36px;
    padding: 0 0.75rem;
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    border-radius: var(--radius-sm);
    font-size: 0.8125rem;
    font-weight: 600;
  }
  .lightbox-download-btn:hover { background: #334155; }
  .lightbox-counter {
    font-size: 0.75rem;
    font-weight: 600;
    color: #CBD5E1;
    white-space: nowrap;
  }
  .lightbox-close-btn {
    background: transparent;
    border: 1px solid var(--lightbox-border);
    color: #F8FAFC;
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: var(--radius-sm);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .lightbox-close-btn:hover { background: #1E293B; }
  .lightbox-body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .lightbox-content {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.5rem 3.75rem 3.25rem 3.75rem;
    min-height: 0;
    position: relative;
  }
  .lightbox-meta {
    position: absolute;
    left: 50%;
    bottom: 0.75rem;
    transform: translateX(-50%);
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.3rem 0.75rem;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.88);
    border: 1px solid #334155;
    color: #E2E8F0;
    font-size: 0.75rem;
    font-weight: 600;
    max-width: calc(100% - 2rem);
    white-space: nowrap;
    z-index: 4;
  }
  .lightbox-meta:empty { display: none; }
  .lightbox-meta-item[hidden] { display: none; }
  .lightbox-meta-item + .lightbox-meta-item:not([hidden])::before {
    content: '•';
    margin-right: 0.5rem;
    color: #64748B;
  }
  .lightbox-nav-btn {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    z-index: 5;
    width: 40px;
    height: 40px;
    padding: 0;
    border-radius: var(--radius-sm);
    border: 1px solid var(--lightbox-border);
    background: rgba(15, 23, 42, 0.85);
    color: #F8FAFC;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .lightbox-nav-btn:hover:not(:disabled) { background: #1E293B; }
  .lightbox-nav-btn:disabled { opacity: 0.35; cursor: not-allowed; }
  .lightbox-nav-prev { left: 1rem; }
  .lightbox-nav-next { right: 1rem; }
  .lightbox-loading,
  .lightbox-error {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    color: #CBD5E1;
    font-size: 0.875rem;
    text-align: center;
  }
  .lightbox-loading[hidden],
  .lightbox-error[hidden] { display: none; }
  .lightbox-img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    box-shadow: 0 0 40px rgba(0,0,0,0.5);
    border-radius: 4px;
  }
  .lightbox-img[hidden] { display: none; }
  .lightbox-sidebar {
    width: 360px;
    background: #0F172A;
    border-left: 1px solid #1E293B;
    padding: 1.5rem;
    color: #F8FAFC;
    overflow-y: auto;
    flex-shrink: 0;
  }
  .lightbox-sidebar .form-fieldset {
    border-color: var(--lightbox-border);
  }
  .lightbox-sidebar .form-legend {
    color: #CBD5E1;
  }
  .lightbox-sidebar .btn {
    background: #1E293B;
    border-color: var(--lightbox-border);
    color: #F8FAFC;
  }
  .lightbox-sidebar .btn:hover { background: #334155; }
  .lightbox-sidebar .btn.is-copied { color: var(--lightbox-success-text); }
  .lightbox-sidebar .btn-primary {
    background: var(--primary);
    border-color: var(--primary);
    color: var(--primary-on-fill);
  }
  .lightbox-sidebar .btn-primary:hover { background: var(--primary-h); }
  .lightbox-resize-fieldset {
    margin-bottom: 1.25rem;
    padding: 0.75rem;
  }
  .resize-presets {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    margin-bottom: 0.75rem;
  }
  .resize-preset-btn.is-active {
    background: var(--primary);
    border-color: var(--primary);
    color: var(--primary-on-fill);
  }
  .resize-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem;
  }
  .resize-field { margin-bottom: 0; }
  .resize-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    margin-top: 0.75rem;
  }
  .lightbox-checkbox-label {
    color: #E2E8F0;
    font-size: 0.8125rem;
  }
  .btn-toggle-optimize[aria-pressed="true"],
  .btn-toggle-optimize.is-active {
    background: var(--active-bg);
    border-color: var(--primary);
    color: var(--primary-text);
  }

  .copy-group { margin-bottom: 1.25rem; }
  .copy-group label {
    display: block;
    font-size: 0.75rem;
    color: #CBD5E1;
    margin-bottom: 0.375rem;
    font-weight: 600;
    text-transform: uppercase;
  }
  .copy-row { display: flex; gap: 0.5rem; }
  .copy-group input,
  .copy-group select {
    width: 100%;
    background: #1E293B;
    border: 1px solid var(--lightbox-border);
    border-radius: var(--radius-sm);
    padding: 0.5rem 0.625rem;
    color: #F8FAFC;
    font-size: 0.8125rem;
    font-family: monospace;
    transition: border-color 0.2s;
  }
  .copy-group select { font-family: inherit; }
  .copy-group input:focus,
  .copy-group select:focus { border-color: var(--primary); }
  .exif-hint {
    background: rgba(245, 158, 11, 0.14);
    border: 1px solid rgba(251, 191, 36, 0.35);
    color: #FDE68A;
    padding: 0.75rem;
    border-radius: var(--radius-sm);
    font-size: 0.75rem;
    margin-bottom: 1.25rem;
  }

  .truncate { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .flex { display: flex; }
  .items-center { align-items: center; }
  .justify-between { justify-content: space-between; }
  .gap-2 { gap: 0.5rem; }
  .mt-4 { margin-top: 1rem; }

  a:focus-visible,
  button:focus-visible,
  input:focus-visible,
  select:focus-visible,
  textarea:focus-visible,
  [tabindex]:not([tabindex="-1"]):focus-visible,
  .btn:focus-visible,
  .logo:focus-visible,
  .tree-item:focus-visible,
  .breadcrumb-item:focus-visible,
  .file-name:focus-visible,
  .grid-preview-btn:focus-visible,
  .table-scroll:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
    box-shadow: 0 0 0 4px var(--focus-halo, var(--surface));
  }

  /* Tablet Breakpoint */
  @media (max-width: 1024px) {
    .toolbar { padding: 0.875rem 1rem; }
    .content-area { padding: 0 1rem 2rem 1rem; }
    .search-box { flex: 1 1 200px; }
    .lightbox-sidebar { width: 320px; }
  }

  /* Reflow & Short Viewport Unsticking (WCAG 2.2 SC 1.4.10) */
  @media (max-width: 768px), (max-height: 500px) {
    body {
      height: auto;
      min-height: 100dvh;
      overflow: visible;
    }
    .app-container,
    main {
      overflow: visible;
    }
    .sticky-toolbar-stack,
    .toolbar {
      position: static;
    }
    main {
      scroll-padding-top: 0;
    }
  }

  /* Mobile Breakpoint */
  @media (max-width: 768px) {
    header { padding: 0 1rem; }
    .mobile-menu-btn { display: inline-flex; }
    .user-email { display: none; }
    .user-capsule { padding: 0.25rem 0.5rem; gap: 0.5rem; }

    #admin-sidebar {
      display: none;
    }

    .toolbar {
      padding: 0.75rem 1rem;
      min-height: auto;
    }
    .search-box { flex: 1 1 100%; max-width: none; }
    .actions { width: 100%; }
    .content-area { padding: 0 0.75rem 2rem 0.75rem; }

    #main-audit table {
      min-width: 0;
      width: 100%;
      display: block;
    }
    #main-audit thead {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    #main-audit tbody {
      display: block;
      width: 100%;
    }
    #main-audit tr {
      display: flex;
      flex-direction: column;
      gap: 0.375rem;
      padding: 0.875rem 1rem;
      border-bottom: 1px solid var(--border);
    }
    #main-audit tr:last-child { border-bottom: none; }
    #main-audit td {
      display: block;
      padding: 0;
      border-bottom: none;
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    #main-audit td.audit-cell-action { order: 1; }
    #main-audit td.audit-cell-time { order: 2; font-size: 0.75rem; }
    #main-audit td.audit-cell-user { order: 3; }
    #main-audit td.audit-cell-ip { order: 4; }
    #main-audit td.audit-cell-details { order: 5; }
    #main-audit td[colspan="5"] {
      width: 100%;
      text-align: center;
      padding: 1.5rem 0.5rem;
    }

    .modal-content,
    .modal-content-wide {
      padding: 1.25rem;
      width: calc(100vw - 1.5rem);
    }

    .lightbox-body { flex-direction: column; overflow-y: auto; }
    .lightbox-content {
      flex: 0 0 auto;
      min-height: 220px;
      max-height: 45dvh;
      padding: 1rem 3rem 3rem 3rem;
    }
    .lightbox-download-btn span { display: none; }
    .lightbox-download-btn { padding: 0 0.5rem; }
    .lightbox-sidebar {
      width: 100%;
      border-left: none;
      border-top: 1px solid #1E293B;
      padding: 1.25rem;
      overflow-y: visible;
    }
  }

  /* Scoped components: session-expiry banner, repo selector, search clear, dedupe notice, protected badges */
  .session-expired-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.75rem 1.5rem;
    background: var(--banner-warn-bg);
    color: var(--banner-warn-text);
    border-bottom: 1px solid var(--banner-warn-border);
    font-size: 0.875rem;
    font-weight: 500;
  }
  .session-expired-banner[hidden] { display: none; }
  .session-expired-banner-body {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  .toolbar-nav-group {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex-wrap: wrap;
    min-width: 0;
  }
  .repo-selector-wrap {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
  }
  .repo-selector-wrap[hidden] { display: none; }
  .repo-selector-label {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--text-2);
    white-space: nowrap;
  }
  .repo-selector {
    height: 32px;
    padding: 0 0.625rem;
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--text-1);
    background: var(--surface);
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
  }

  .search-box {
    position: relative;
  }
  .search-box .search-input {
    padding-right: 2rem;
  }
  .search-clear-btn {
    position: absolute;
    right: 0.375rem;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-2);
    cursor: pointer;
  }
  .search-clear-btn[hidden] { display: none; }
  .search-clear-btn:hover {
    background: var(--secondary-bg);
    color: var(--text-1);
  }

  .inline-notice-banner,
  .dedupe-notice-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
    padding: 0.625rem 1rem;
    margin-bottom: 1rem;
    border-radius: var(--radius-sm);
    font-size: 0.8125rem;
    line-height: 1.4;
  }
  .inline-notice-banner[hidden],
  .dedupe-notice-banner[hidden] { display: none; }
  .inline-notice-banner {
    background: var(--banner-warn-bg);
    border: 1px solid var(--banner-warn-border);
    color: var(--banner-warn-text);
  }
  .dedupe-notice-banner {
    background: var(--badge-info-bg);
    border: 1px solid var(--primary);
    color: var(--text-1);
  }
  .dedupe-notice-actions {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
  }

  .protected-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.125rem 0.45rem;
    border-radius: 999px;
    font-size: 0.6875rem;
    font-weight: 600;
    line-height: 1.25;
    background: var(--badge-warning-bg);
    color: var(--badge-warning-text);
    border: 1px solid var(--banner-warn-border);
    white-space: nowrap;
    vertical-align: middle;
  }
  .protected-badge[hidden] { display: none; }
  .grid-item {
    position: relative;
  }
  .grid-protected-badge {
    position: absolute;
    top: 0.5rem;
    right: 0.5rem;
    z-index: 2;
    pointer-events: none;
  }
  .file-name-cell {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
    max-width: 100%;
  }
  .file-name-cell .file-name {
    flex: 0 1 auto;
    min-width: 0;
    width: auto;
  }

  .lightbox-protected-banner {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.625rem;
    padding: 0.75rem 0.875rem;
    margin-bottom: 1rem;
    border-radius: var(--radius-sm);
    background: rgba(217, 119, 6, 0.14);
    border: 1px solid rgba(245, 158, 11, 0.55);
    color: #FDE68A;
    font-size: 0.8125rem;
    line-height: 1.4;
  }
  .lightbox-protected-banner[hidden] { display: none; }
  .lightbox-protected-banner-text {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
  }
`;
