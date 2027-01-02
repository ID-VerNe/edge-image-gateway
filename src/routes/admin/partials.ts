import { escapeHtml } from '../../utils/escape';
import { renderIcon, renderIconButton, renderNavButton } from './uiHelpers';
import {
  renderTextField,
  renderSelectField,
  renderTextareaField,
  renderFieldsetGroup,
  renderCopyField,
  renderCapacityField,
} from './formHelpers';

export const PARTIALS = {
  header: (userEmail: string, appTitle: string) => {
    const userName = userEmail.split('@')[0];
    const userInitial = userName.charAt(0).toUpperCase();
    return `
      <header>
        <div class="header-left">
          ${renderIconButton({
            id: 'mobile-menu-btn',
            className: 'mobile-menu-btn',
            ariaLabel: 'Open navigation menu',
            title: 'Menu',
            icon: 'menu',
            iconSize: 20,
            extraAttrs: 'aria-expanded="false" aria-controls="mobile-nav-dialog"',
          })}
          <a class="logo" href="/admin">${escapeHtml(appTitle)}</a>
        </div>
        <div class="user-capsule">
          <div class="user-avatar" aria-hidden="true">${escapeHtml(userInitial)}</div>
          <div class="user-details">
            <div class="user-name">${escapeHtml(userName)}</div>
            <div class="user-email">${escapeHtml(userEmail)}</div>
          </div>
        </div>
      </header>
    `;
  },
  sidebar: (appTitle: string) => `
    <aside id="admin-sidebar">
      <nav class="sidebar-content" aria-label="Admin navigation">
        <div class="nav-group">
          <div class="sidebar-header">Storage</div>
          <div id="file-tree-sidebar">
            ${renderNavButton({
              className: 'root',
              icon: 'home',
              label: 'All Files',
              active: true,
              dataAttrs: { action: 'load-files', path: '' },
            })}
          </div>
        </div>

        <div class="nav-group">
          <div class="sidebar-header">System</div>
          ${renderNavButton({
            id: 'nav-audit',
            icon: 'audit',
            label: 'Audit Logs',
            onclick: "switchView('audit')",
          })}
          ${renderNavButton({
            id: 'nav-tokens',
            icon: 'lock',
            label: 'API Tokens',
            onclick: "switchView('tokens')",
          })}
          ${renderNavButton({
            id: 'nav-settings',
            icon: 'settings',
            label: 'Settings',
            onclick: "switchView('repos')",
          })}
        </div>
      </nav>
      <div class="sidebar-footer">
        <div class="sidebar-footer-text">
          ${escapeHtml(appTitle)}
        </div>
      </div>
    </aside>
  `,
  sessionExpiredBanner: `
    <div id="session-expired-banner" class="session-expired-banner" role="alert" hidden>
      <div class="session-expired-banner-body">
        <span id="session-expired-message">Your admin session has expired. Sign in again to continue.</span>
      </div>
      <button type="button" class="btn btn-primary btn-mini" id="btn-session-reload" data-action="reload-session">Sign in again</button>
    </div>
  `,
  mainFiles: `
    <section class="admin-view" id="main-files" aria-labelledby="files-view-heading">
      <h1 id="files-view-heading" class="sr-only" tabindex="-1">Files</h1>
      <div class="sticky-toolbar-stack">
        <div class="toolbar">
          <div class="toolbar-nav-group">
            <nav class="breadcrumbs" id="breadcrumbs" aria-label="Breadcrumb"></nav>
            <div class="repo-selector-wrap" id="repo-selector-wrap" hidden>
              <label for="repo-selector" class="repo-selector-label">Repository</label>
              <select id="repo-selector" class="repo-selector" aria-label="Select repository"></select>
            </div>
          </div>
          <div class="search-box">
            <label for="file-search" class="sr-only">Search files</label>
            <span class="search-icon">${renderIcon('search', 16)}</span>
            <input type="text" class="search-input" id="file-search" placeholder="Filter this folder...">
            <button type="button" class="search-clear-btn" id="btn-clear-search" aria-label="Clear search" title="Clear search" hidden>&times;</button>
          </div>
          <div class="actions">
            <button type="button" class="btn" onclick="toggleViewMode()" id="toggle-view-btn">
              ${renderIcon('grid', 16)}
              Grid View
            </button>
            <button type="button" class="btn btn-toggle-optimize" id="toggle-optimize-btn" aria-pressed="false" title="Compress raster images to WebP (max 8MP) before upload" onclick="toggleUploadOptimize()">
              Optimize (WebP)
            </button>
            <button type="button" class="btn btn-primary" onclick="fi.click()">
              ${renderIcon('plus', 16)}
              Add file
            </button>
            <button type="button" class="btn" onclick="showNewFolderModal()">New folder</button>
          </div>
        </div>
        <div class="toolbar bulk-toolbar" id="bulk-toolbar" hidden>
          <div class="bulk-toolbar-inner">
            <span id="selected-count">0 items selected</span>
            <button type="button" class="btn btn-danger" id="btn-bulk-delete" onclick="bulkDelete()">Delete</button>
            <button type="button" class="btn" id="btn-bulk-move" onclick="showMoveModal()">Move</button>
            <button type="button" class="btn" id="btn-bulk-rename" onclick="showBatchRenameModal()">Rename</button>
            <button type="button" class="btn btn-secondary" onclick="selectInvert()">Invert</button>
            <button type="button" class="btn btn-secondary" onclick="clearSelection()">Clear</button>
          </div>
        </div>
      </div>
      <div class="content-area">
        <div id="repo-readonly-banner" class="inline-notice-banner" role="status" hidden></div>
        <div id="dedupe-notice" class="dedupe-notice-banner" role="status" aria-live="polite" hidden></div>
        <div id="file-container"></div>
      </div>
    </section>
  `,
  mainRepos: `
    <section class="admin-view" id="main-repos" aria-labelledby="repos-view-heading" hidden>
      <div class="toolbar">
        <div class="breadcrumbs"><h1 id="repos-view-heading" class="view-title" tabindex="-1">System Settings</h1></div>
        <div class="actions">
          <button type="button" class="btn btn-primary" onclick="showAddRepoModal()">Register New Repo</button>
          <button type="button" class="btn" onclick="purgeCache()">Purge Edge Cache</button>
        </div>
      </div>
      <div class="content-area">
        <div id="stats-dashboard" style="display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap:1.25rem; margin-bottom:2rem;">
          <div class="stat-card stats-highlight">
            <div class="stats-icon icon-blue">${renderIcon('folder', 24)}</div>
            <div>
              <div class="stat-label">Total Repositories</div>
              <div class="stat-value" id="stat-repos">-</div>
            </div>
          </div>
          <div class="stat-card stats-highlight">
            <div class="stats-icon icon-indigo">${renderIcon('image', 24)}</div>
            <div>
              <div class="stat-label">Total Images</div>
              <div class="stat-value" id="stat-files">-</div>
            </div>
          </div>
          <div class="stat-card stats-highlight">
            <div class="stats-icon icon-amber">${renderIcon('box', 24)}</div>
            <div>
              <div class="stat-label">Total Storage Used</div>
              <div class="stat-value" id="stat-size">-</div>
            </div>
          </div>
        </div>

        <h2 class="section-heading">Managed Repositories</h2>
        <div id="repo-settings-list" style="display: grid; gap: 1rem;"></div>
      </div>
    </section>
  `,
  mainTokens: `
    <section class="admin-view" id="main-tokens" aria-labelledby="tokens-view-heading" hidden>
      <div class="toolbar">
        <div class="breadcrumbs"><h1 id="tokens-view-heading" class="view-title" tabindex="-1">API Tokens</h1></div>
        <div class="actions">
          <button type="button" class="btn btn-primary" onclick="showAddTokenModal()">Generate New Token</button>
        </div>
      </div>
      <div class="content-area">
        <div class="file-list-card" style="padding: 1.5rem 2rem; margin-bottom: 1.5rem; background: var(--github-gray);">
          <h2 class="card-heading">Authentication for PicGo / External Tools</h2>
          <p class="text-muted" style="font-size:0.875rem; margin:0;">Endpoint: <code>/admin/api/upload</code><br>Header: <code>Authorization: Bearer &lt;token&gt;</code></p>
        </div>
        <div id="token-list" class="file-list-card"></div>
      </div>
    </section>
  `,
  mainAudit: `
    <section class="admin-view" id="main-audit" aria-labelledby="audit-view-heading" hidden>
      <div class="toolbar">
        <div class="breadcrumbs"><h1 id="audit-view-heading" class="view-title" tabindex="-1">Audit Logs</h1></div>
        <div class="actions">
          <button type="button" class="btn btn-primary" onclick="loadAuditLogs()">Refresh</button>
        </div>
      </div>
      <div class="content-area">
        <div class="file-list-card table-scroll" tabindex="0" role="region" aria-label="Audit logs table">
          <table>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">User</th>
                <th scope="col">Action</th>
                <th scope="col">IP Address</th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody id="audit-log-list">
              <tr><td colspan="5" style="padding:3rem; text-align:center;" class="text-muted">Loading logs...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `,
  modals: `
    <div id="sr-status" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
    <div id="sr-alert" class="sr-only" role="alert" aria-live="assertive" aria-atomic="true"></div>

    <div id="toast" popover="manual"></div>

    <div class="loading-overlay" id="global-loader" popover="manual">
      <div id="loader-status" style="font-weight: 600; color: #fff; margin-bottom: 1rem;">Processing...</div>
      <div class="progress-bg" id="upload-progress-container" style="width: min(300px, calc(100vw - 3rem)); display: none; background: rgba(255,255,255,0.12); border: none;">
        <div class="progress-fill" id="upload-progress-bar" role="progressbar" aria-label="Upload progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" style="background: var(--primary); height: 100%; width: 0%;"></div>
      </div>
      <div class="progress-text" id="upload-progress-text" style="color: rgba(255,255,255,0.85); font-size: 0.8125rem; margin-top: 0.5rem;"></div>
    </div>

    <div id="dropzone">
      <div style="text-align: center;">
        ${renderIcon('upload', 48, 'color: var(--primary); margin-bottom: 1rem;')}
        <h2>Drop files to upload</h2>
      </div>
    </div>

    <dialog id="mobile-nav-dialog" class="mobile-nav-dialog" aria-label="Admin navigation" tabindex="-1">
      <div class="mobile-nav-header">
        <span class="mobile-nav-title">Navigation</span>
        ${renderIconButton({
          id: 'mobile-nav-close-btn',
          className: 'mobile-nav-close-btn',
          ariaLabel: 'Close navigation menu',
          title: 'Close',
          icon: 'close',
          iconSize: 20,
          onclick: 'closeMobileDrawer()',
        })}
      </div>
      <div id="mobile-nav-mount" class="mobile-nav-mount"></div>
    </dialog>

    <dialog id="lightbox" aria-labelledby="lightbox-filename" tabindex="-1">
      <div class="lightbox-header">
        <div class="lightbox-header-meta">
          <div id="lightbox-filename" class="truncate" style="font-weight:600; font-size: 1.125rem;">image.jpg</div>
          <span id="lightbox-protected-badge" class="protected-badge" hidden>${renderIcon('lock', 12)} Protected</span>
          <span id="lightbox-counter" class="lightbox-counter" aria-live="polite"></span>
        </div>
        <div class="lightbox-header-actions">
          <a id="lightbox-download" class="btn btn-mini lightbox-download-btn" href="" download="" aria-label="Download original image" title="Download original image">
            ${renderIcon('download', 16)}
            <span>Download</span>
          </a>
          ${renderIconButton({
            id: 'btn-close-lightbox',
            className: 'lightbox-close-btn',
            ariaLabel: 'Close lightbox',
            title: 'Close',
            icon: 'close',
            iconSize: 22,
            onclick: 'closeLightbox()',
          })}
        </div>
      </div>
      <div class="lightbox-body">
        <div class="lightbox-content">
          ${renderIconButton({
            id: 'lightbox-prev',
            className: 'lightbox-nav-btn lightbox-nav-prev',
            ariaLabel: 'Previous image',
            title: 'Previous image',
            icon: 'chevron-left',
            iconSize: 24,
            onclick: 'navigateLightbox(-1)',
          })}
          <div id="lightbox-loading" class="lightbox-loading" hidden>Loading image...</div>
          <div id="lightbox-error" class="lightbox-error" hidden>
            <div id="lightbox-error-msg" class="lightbox-error-msg">Failed to load image preview.</div>
            <button type="button" class="btn btn-mini" id="btn-lightbox-retry" onclick="retryLightboxImage()">Retry</button>
          </div>
          <img id="lightbox-img" class="lightbox-img" src="" alt="">
          ${renderIconButton({
            id: 'lightbox-next',
            className: 'lightbox-nav-btn lightbox-nav-next',
            ariaLabel: 'Next image',
            title: 'Next image',
            icon: 'chevron-right',
            iconSize: 24,
            onclick: 'navigateLightbox(1)',
          })}
          <div id="lightbox-meta" class="lightbox-meta" aria-live="polite">
            <span id="lightbox-meta-dims" class="lightbox-meta-item" hidden></span>
            <span id="lightbox-meta-size" class="lightbox-meta-item" hidden></span>
            <span id="lightbox-meta-format" class="lightbox-meta-item" hidden></span>
          </div>
        </div>
        <div class="lightbox-sidebar">
          <div class="exif-hint"><span aria-hidden="true">✨</span> <b>Privacy Guard</b>: Metadata stripped automatically.</div>
          <div id="lightbox-protected-banner" class="lightbox-protected-banner" role="status" hidden>
            <div class="lightbox-protected-banner-text">
              <span id="lightbox-protected-banner-msg">Protected asset — unsigned public links return 403.</span>
            </div>
            <button type="button" class="btn btn-mini btn-primary" id="btn-lightbox-use-signed" data-action="use-signed-links">Use Signed Links</button>
          </div>

          ${renderFieldsetGroup({
            id: 'lightbox-resize-builder',
            legend: 'Resize Query Builder',
            className: 'lightbox-resize-fieldset',
            content: `
              <div class="resize-presets" role="group" aria-label="Quick width presets">
                <button type="button" class="btn btn-mini resize-preset-btn is-active" data-resize-preset="" aria-pressed="true">Original</button>
                <button type="button" class="btn btn-mini resize-preset-btn" data-resize-preset="320" aria-pressed="false">320w</button>
                <button type="button" class="btn btn-mini resize-preset-btn" data-resize-preset="640" aria-pressed="false">640w</button>
                <button type="button" class="btn btn-mini resize-preset-btn" data-resize-preset="1280" aria-pressed="false">1280w</button>
                <button type="button" class="btn btn-mini resize-preset-btn" data-resize-preset="1920" aria-pressed="false">1920w</button>
              </div>
              <div class="resize-grid">
                <div class="copy-group resize-field">
                  <label for="resize-w">Width (w)</label>
                  <input type="number" id="resize-w" min="16" max="4096" step="1" inputmode="numeric" placeholder="Auto">
                </div>
                <div class="copy-group resize-field">
                  <label for="resize-h">Height (h)</label>
                  <input type="number" id="resize-h" min="16" max="4096" step="1" inputmode="numeric" placeholder="Auto">
                </div>
                <div class="copy-group resize-field">
                  <label for="resize-q">Quality (q)</label>
                  <input type="number" id="resize-q" min="1" max="100" step="1" inputmode="numeric" placeholder="Auto">
                </div>
                <div class="copy-group resize-field">
                  <label for="resize-fit">Fit</label>
                  <select id="resize-fit">
                    <option value="">Default</option>
                    <option value="cover">cover</option>
                    <option value="contain">contain</option>
                    <option value="inside">inside</option>
                    <option value="fill">fill</option>
                  </select>
                </div>
              </div>
              <div class="resize-footer">
                <label class="checkbox-label lightbox-checkbox-label" for="resize-enlarge">
                  <input type="checkbox" id="resize-enlarge">
                  Enlarge
                </label>
                <button type="button" class="btn btn-mini" id="btn-resize-reset">Reset</button>
              </div>
            `,
          })}

          ${renderCopyField({ id: 'copy-markdown', label: 'Markdown' })}
          ${renderCopyField({ id: 'copy-raw', label: 'Direct Link' })}
          ${renderCopyField({ id: 'copy-html', label: 'HTML' })}
          ${renderCopyField({ id: 'copy-bbcode', label: 'BBCode' })}

          <hr style="border:0; border-top:1px solid #1E293B; margin:1.5rem 0;">

          ${renderFieldsetGroup({
            legend: 'Signed URL (Temporary)',
            content: `
              <div class="form-stack" style="margin-top:0.5rem;">
                <div class="copy-group" style="margin-bottom:0;">
                  <label for="copy-signed-expiry">Expiration</label>
                  <div class="copy-row">
                    <select id="copy-signed-expiry">
                      <option value="3600">1 Hour</option>
                      <option value="86400" selected>24 Hours</option>
                      <option value="604800">7 Days</option>
                    </select>
                    <button type="button" class="btn btn-mini btn-primary" onclick="generateSignedUrlForLightbox(this)">Generate</button>
                  </div>
                </div>
                ${renderCopyField({
                  id: 'copy-signed',
                  label: 'Generated Signed URL',
                  buttonId: 'btn-copy-signed',
                  placeholder: 'Link will appear here...',
                  onclick: 'copySignedUrlFromLightbox()',
                  disabled: true,
                })}
              </div>
            `,
          })}
        </div>
      </div>
    </dialog>

    <dialog class="modal" id="confirmModal" aria-labelledby="confirmModalTitle" tabindex="-1">
      <div class="modal-content">
        <h2 class="modal-title" id="confirmModalTitle">Confirm Action</h2>
        <p id="confirmModalMessage" class="text-muted" style="font-size:0.875rem; margin:0 0 1.25rem 0; white-space:pre-line;"></p>
        <div id="confirmModalInputWrap" class="form-field" style="display:none; margin-bottom:1.25rem;">
          <label class="form-label" id="confirmModalInputLabel" for="confirmModalInput">Confirmation</label>
          <input type="text" id="confirmModalInput" class="form-control" autocomplete="off">
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" id="confirmModalCancel">Cancel</button>
          <button type="button" class="btn btn-primary" id="confirmModalConfirm">Confirm</button>
        </div>
      </div>
    </dialog>

    <dialog class="modal" id="batchRenameModal" aria-labelledby="batchRenameModalTitle" tabindex="-1">
      <div class="modal-content">
        <h2 class="modal-title" id="batchRenameModalTitle">Batch Rename</h2>
        <p class="text-muted" style="font-size:0.875rem; margin:0 0 1.25rem 0;">Replace text in selected filenames.</p>
        <div id="renameFolderNotice" class="folder-skip-notice" hidden></div>
        <form novalidate onsubmit="event.preventDefault(); applyBatchRename()">
          <div class="form-stack">
            ${renderTextField({ id: 'renameSearch', label: 'Find text', placeholder: 'e.g. IMG_', oninput: 'updateBatchRenamePreview()' })}
            ${renderTextField({ id: 'renameReplace', label: 'Replace with', placeholder: 'e.g. photo_', oninput: 'updateBatchRenamePreview()' })}
          </div>
          <div id="renamePreview" class="rename-preview" hidden></div>
          <div class="modal-actions">
            <button type="button" class="btn" onclick="hideBatchRenameModal()">Cancel</button>
            <button type="submit" class="btn btn-primary" id="btnApplyBatchRename">Rename All</button>
          </div>
        </form>
      </div>
    </dialog>

    <dialog class="modal" id="addTokenModal" aria-labelledby="addTokenModalTitle" tabindex="-1">
      <div class="modal-content modal-content-wide">
        <h2 class="modal-title" id="addTokenModalTitle">Generate API Token</h2>
        <form novalidate onsubmit="event.preventDefault(); generateToken()">
          <div class="form-stack">
            ${renderTextField({ id: 'tokenName', label: 'Token Name', placeholder: 'e.g. PicGo Desktop', required: true })}
            ${renderFieldsetGroup({
              legend: 'Permissions',
              content: `
                <div class="checkbox-row">
                  <label class="checkbox-label" for="scopeRead"><input type="checkbox" id="scopeRead" value="read" checked> Read</label>
                  <label class="checkbox-label" for="scopeWrite"><input type="checkbox" id="scopeWrite" value="write" checked> Write</label>
                  <label class="checkbox-label" for="scopeDelete"><input type="checkbox" id="scopeDelete" value="delete"> Delete</label>
                </div>
              `,
            })}
            ${renderTextField({ id: 'tokenPathPrefix', label: 'Path Prefix (Optional)', placeholder: 'e.g. /photos/' })}
            ${renderSelectField({
              id: 'tokenExpires',
              label: 'Expiration',
              options: [
                { value: '', label: 'Never expire' },
                { value: '7', label: '7 Days' },
                { value: '30', label: '30 Days' },
                { value: '365', label: '1 Year' },
              ],
            })}
          </div>
          <div id="tokenDisplay" class="token-banner">
            <div class="token-banner-title">Save this token now! It will not be shown again.</div>
            <div class="token-banner-row">
              <div id="tokenValue" class="token-value"></div>
              <button type="button" class="btn btn-mini btn-secondary" id="btnCopyToken" aria-label="Copy generated API token" onclick="copyWithFeedback(document.getElementById('tokenValue').textContent, this)">Copy</button>
            </div>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" id="btnAddTokenCancel" onclick="hideAddTokenModal()">Cancel</button>
            <button type="submit" class="btn btn-primary" id="btnGenerateToken">Generate</button>
          </div>
        </form>
      </div>
    </dialog>

    <dialog class="modal" id="newFolderModal" aria-labelledby="newFolderModalTitle" tabindex="-1">
      <div class="modal-content">
        <h2 class="modal-title" id="newFolderModalTitle">New folder</h2>
        <form novalidate onsubmit="event.preventDefault(); createNewFolder()">
          <div class="form-stack">
            ${renderTextField({ id: 'newFolderName', label: 'Folder name', placeholder: 'e.g. 2026/travel', required: true })}
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" onclick="hideNewFolderModal()">Cancel</button>
            <button type="submit" class="btn btn-primary">Create</button>
          </div>
        </form>
      </div>
    </dialog>

    <dialog class="modal" id="moveModal" aria-labelledby="moveModalTitle" tabindex="-1">
      <div class="modal-content">
        <h2 class="modal-title" id="moveModalTitle">Move to folder</h2>
        <div id="moveFolderNotice" class="folder-skip-notice" hidden></div>
        <form novalidate onsubmit="event.preventDefault(); bulkMove()">
          <div class="form-stack">
            ${renderTextField({
              id: 'moveTargetPath',
              label: 'Target directory',
              placeholder: 'e.g. 2026/travel',
              hint: 'Enter target directory path relative to root (leave blank for root).',
              hintId: 'moveTargetPathHint',
            })}
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" onclick="hideMoveModal()">Cancel</button>
            <button type="submit" class="btn btn-primary">Move</button>
          </div>
        </form>
      </div>
    </dialog>

    <dialog class="modal" id="addRepoModal" aria-labelledby="addRepoModalTitle" tabindex="-1">
      <div class="modal-content modal-content-wide">
        <h2 class="modal-title" id="addRepoModalTitle">Register Repository</h2>
        <form novalidate onsubmit="event.preventDefault(); addRepo()">
          <div class="form-stack">
            ${renderTextField({ id: 'repoId', label: 'Repository ID', placeholder: 'e.g. v2', required: true })}
            ${renderTextField({ id: 'repoOwner', label: 'GitHub Owner', placeholder: 'e.g. octocat', required: true })}
            ${renderTextField({ id: 'repoName', label: 'GitHub Repository Name', placeholder: 'e.g. image-bucket', required: true })}
            ${renderTextField({ id: 'repoBranch', label: 'Branch', placeholder: 'main' })}
            ${renderTextField({ id: 'repoSecret', label: 'Token Secret Name', placeholder: 'GITHUB_TOKEN' })}
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" onclick="hideAddRepoModal()">Cancel</button>
            <button type="submit" class="btn btn-primary">Register</button>
          </div>
        </form>
      </div>
    </dialog>

    <dialog class="modal" id="editRepoModal" aria-labelledby="editRepoModalTitle" tabindex="-1">
      <div class="modal-content modal-content-wide">
        <h2 class="modal-title" id="editRepoModalTitle">Edit Repository</h2>
        <form novalidate onsubmit="event.preventDefault(); updateRepo()">
          <input type="hidden" id="editRepoOldId">
          <div class="form-stack">
            ${renderTextField({ id: 'editRepoId', label: 'Repo ID' })}
            ${renderTextField({ id: 'editRepoOwner', label: 'GitHub Owner' })}
            ${renderTextField({ id: 'editRepoName', label: 'GitHub Repo Name' })}
            ${renderTextField({ id: 'editRepoBranch', label: 'Branch' })}
            ${renderSelectField({
              id: 'editRepoStatus',
              label: 'Status',
              options: [
                { value: 'active', label: 'Active' },
                { value: 'readonly', label: 'Read-Only' },
                { value: 'full', label: 'Full' },
                { value: 'draining', label: 'Draining' },
                { value: 'inactive', label: 'Inactive' },
                { value: 'archived', label: 'Archived' },
              ],
            })}
            ${renderCapacityField({
              valueId: 'editRepoCapacity',
              unitId: 'editRepoCapacityUnit',
              label: 'Capacity Limit',
              hint: 'Automatically converted to bytes on save.',
              required: true,
            })}
          </div>
          <div class="modal-actions">
            <button type="button" class="btn" onclick="hideEditRepoModal()">Cancel</button>
            <button type="submit" class="btn btn-primary">Save Changes</button>
          </div>
        </form>
      </div>
    </dialog>

    <dialog class="modal" id="shareModal" aria-labelledby="shareModalTitle" tabindex="-1">
      <div class="modal-content">
        <h2 class="modal-title" id="shareModalTitle">Generate Signed Link</h2>
        <input type="hidden" id="shareFilePath">
        <div class="form-stack">
          ${renderSelectField({
            id: 'shareExpiry',
            label: 'Link Expiration',
            options: [
              { value: '3600', label: '1 Hour' },
              { value: '86400', label: '24 Hours', selected: true },
              { value: '604800', label: '7 Days' },
              { value: '2592000', label: '30 Days' },
            ],
          })}
          <div id="shareResult" style="display:none;">
            <div class="share-result-header">
              <button type="button" class="btn btn-primary btn-mini" id="btn-copy-share" aria-label="Copy generated signed link" onclick="copyShareUrl(this)">Copy Link</button>
            </div>
            ${renderTextareaField({
              id: 'shareUrl',
              label: 'Signed URL',
              rows: 4,
              readonly: true,
              monospace: true,
            })}
          </div>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onclick="hideShareModal()">Close</button>
          <button type="button" class="btn btn-primary" id="btn-generate-share" onclick="generateShareLink()">Generate & Copy</button>
        </div>
      </div>
    </dialog>

    <input type="file" id="fileInput" accept=".png,.jpg,.jpeg,.gif,.webp,.avif,.svg,.bmp,.ico,.tiff" style="display: none" multiple />
  `,
};
