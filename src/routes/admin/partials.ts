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
            extraAttrs: 'aria-expanded="false" aria-controls="admin-sidebar"',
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
          ${renderNavButton({
            id: 'nav-providers',
            icon: 'box',
            label: 'Providers',
            onclick: "switchView('providers')",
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
  mainFiles: `
    <section class="admin-view" id="main-files" aria-labelledby="files-view-heading">
      <h1 id="files-view-heading" class="sr-only">Files</h1>
      <div class="toolbar bulk-toolbar" id="bulk-toolbar">
        <div class="bulk-toolbar-inner">
          <span id="selected-count">0 items selected</span>
          <button type="button" class="btn btn-danger" onclick="bulkDelete()">Delete</button>
          <button type="button" class="btn" onclick="showMoveModal()">Move</button>
          <button type="button" class="btn" onclick="showBatchRenameModal()">Rename</button>
          <button type="button" class="btn btn-secondary" onclick="clearSelection()">Clear</button>
        </div>
      </div>
      <div class="toolbar">
        <nav class="breadcrumbs" id="breadcrumbs" aria-label="Breadcrumb"></nav>
        <div class="search-box">
          <label for="file-search" class="sr-only">Search files</label>
          <span class="search-icon">${renderIcon('search', 16)}</span>
          <input type="text" class="search-input" id="file-search" placeholder="Search files..." oninput="filterFiles(this.value)">
        </div>
        <div class="actions">
          <button type="button" class="btn btn-secondary" onclick="selectAll()" title="Select All">
            ${renderIcon('check-square', 16)}
            All
          </button>
          <button type="button" class="btn btn-secondary" onclick="selectNone()" title="Select None">
            ${renderIcon('square', 16)}
            None
          </button>
          <button type="button" class="btn btn-secondary" onclick="selectInvert()" title="Invert Selection">
            ${renderIcon('invert', 16)}
            Invert
          </button>
          <button type="button" class="btn" onclick="toggleViewMode()" id="toggle-view-btn">
            ${renderIcon('grid', 16)}
            Grid View
          </button>
          <button type="button" class="btn btn-primary" onclick="fi.click()">
            ${renderIcon('plus', 16)}
            Add file
          </button>
          <button type="button" class="btn" onclick="showNewFolderModal()">New folder</button>
        </div>
      </div>
      <div class="content-area">
        <div id="file-container"></div>
      </div>
    </section>
  `,
  mainRepos: `
    <section class="admin-view" id="main-repos" aria-labelledby="repos-view-heading" hidden>
      <div class="toolbar">
        <div class="breadcrumbs"><h1 id="repos-view-heading" class="view-title">System Settings</h1></div>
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
  mainProviders: `
    <section class="admin-view" id="main-providers" aria-labelledby="providers-view-heading" hidden>
      <div class="toolbar">
        <div class="breadcrumbs"><h1 id="providers-view-heading" class="view-title">Storage Providers</h1></div>
        <div class="actions">
          <button type="button" class="btn btn-primary" onclick="showAddProviderModal()">Add Provider</button>
        </div>
      </div>
      <div class="content-area">
        <h2 class="section-heading">Configured Providers</h2>
        <div id="provider-list" style="display: grid; gap: 1rem;">
          <div class="empty-state">Loading providers...</div>
        </div>
      </div>
    </section>
  `,
  mainTokens: `
    <section class="admin-view" id="main-tokens" aria-labelledby="tokens-view-heading" hidden>
      <div class="toolbar">
        <div class="breadcrumbs"><h1 id="tokens-view-heading" class="view-title">API Tokens</h1></div>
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
        <div class="breadcrumbs"><h1 id="audit-view-heading" class="view-title">Audit Logs</h1></div>
        <div class="actions">
          <button type="button" class="btn btn-primary" onclick="loadAuditLogs()">Refresh</button>
        </div>
      </div>
      <div class="content-area">
        <div class="file-list-card table-scroll">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>User</th>
                <th>Action</th>
                <th>IP Address</th>
                <th>Details</th>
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

    <dialog id="lightbox" aria-labelledby="lightbox-filename" tabindex="-1">
      <div class="lightbox-header">
        <div id="lightbox-filename" class="truncate" style="font-weight:600; font-size: 1.125rem;">image.jpg</div>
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
      <div class="lightbox-body">
        <div class="lightbox-content">
          <img id="lightbox-img" class="lightbox-img" src="" alt="">
        </div>
        <div class="lightbox-sidebar">
          <div class="exif-hint"><span aria-hidden="true">✨</span> <b>Privacy Guard</b>: Metadata stripped automatically.</div>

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
                <div class="copy-group" style="margin-bottom:0;">
                  <label for="copy-signed">Generated Signed URL</label>
                  <div class="copy-row">
                    <input type="text" id="copy-signed" readonly placeholder="Link will appear here..." onclick="this.select()">
                    <button type="button" class="btn btn-mini" id="btn-copy-signed" onclick="copySignedUrlFromLightbox()" disabled>Copy</button>
                  </div>
                </div>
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
        <div class="form-stack">
          ${renderTextField({ id: 'renameSearch', label: 'Find text', placeholder: 'e.g. IMG_' })}
          ${renderTextField({ id: 'renameReplace', label: 'Replace with', placeholder: 'e.g. photo_' })}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onclick="hideBatchRenameModal()">Cancel</button>
          <button type="button" class="btn btn-primary" onclick="applyBatchRename()">Rename All</button>
        </div>
      </div>
    </dialog>

    <dialog class="modal" id="addTokenModal" aria-labelledby="addTokenModalTitle" tabindex="-1">
      <div class="modal-content modal-content-wide">
        <h2 class="modal-title" id="addTokenModalTitle">Generate API Token</h2>
        <div class="form-stack">
          ${renderTextField({ id: 'tokenName', label: 'Token Name', placeholder: 'e.g. PicGo Desktop' })}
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
            <button type="button" class="btn btn-mini btn-secondary" id="btnCopyToken" onclick="copyWithFeedback(document.getElementById('tokenValue').textContent, this)">Copy</button>
          </div>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" id="btnAddTokenCancel" onclick="hideAddTokenModal()">Cancel</button>
          <button type="button" class="btn btn-primary" id="btnGenerateToken" onclick="generateToken()">Generate</button>
        </div>
      </div>
    </dialog>

    <dialog class="modal" id="newFolderModal" aria-labelledby="newFolderModalTitle" tabindex="-1">
      <div class="modal-content">
        <h2 class="modal-title" id="newFolderModalTitle">New folder</h2>
        <div class="form-stack">
          ${renderTextField({ id: 'newFolderName', label: 'Folder name', placeholder: 'e.g. 2026/travel' })}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onclick="hideNewFolderModal()">Cancel</button>
          <button type="button" class="btn btn-primary" onclick="createNewFolder()">Create</button>
        </div>
      </div>
    </dialog>

    <dialog class="modal" id="moveModal" aria-labelledby="moveModalTitle" tabindex="-1">
      <div class="modal-content">
        <h2 class="modal-title" id="moveModalTitle">Move to folder</h2>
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
          <button type="button" class="btn btn-primary" onclick="bulkMove()">Move</button>
        </div>
      </div>
    </dialog>

    <dialog class="modal" id="addRepoModal" aria-labelledby="addRepoModalTitle" tabindex="-1">
      <div class="modal-content modal-content-wide">
        <h2 class="modal-title" id="addRepoModalTitle">Register Repository</h2>
        <div class="form-stack">
          ${renderTextField({ id: 'repoId', label: 'Repository ID', placeholder: 'e.g. v2' })}
          ${renderTextField({ id: 'repoOwner', label: 'GitHub Owner', placeholder: 'e.g. octocat' })}
          ${renderTextField({ id: 'repoName', label: 'GitHub Repository Name', placeholder: 'e.g. image-bucket' })}
          ${renderTextField({ id: 'repoBranch', label: 'Branch', placeholder: 'main' })}
          ${renderTextField({ id: 'repoSecret', label: 'Token Secret Name', placeholder: 'GITHUB_TOKEN' })}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onclick="hideAddRepoModal()">Cancel</button>
          <button type="button" class="btn btn-primary" onclick="addRepo()">Register</button>
        </div>
      </div>
    </dialog>

    <dialog class="modal" id="editRepoModal" aria-labelledby="editRepoModalTitle" tabindex="-1">
      <div class="modal-content modal-content-wide">
        <h2 class="modal-title" id="editRepoModalTitle">Edit Repository</h2>
        <input type="hidden" id="editRepoOldId">
        <div class="form-stack">
          ${renderTextField({ id: 'editRepoId', label: 'Repo ID' })}
          ${renderTextField({ id: 'editRepoOwner', label: 'GitHub Owner' })}
          ${renderTextField({ id: 'editRepoName', label: 'GitHub Repo Name' })}
          ${renderTextField({ id: 'editRepoBranch', label: 'Branch' })}
          ${renderCapacityField({
            valueId: 'editRepoCapacity',
            unitId: 'editRepoCapacityUnit',
            label: 'Capacity Limit',
            hint: 'Automatically converted to bytes on save.',
          })}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onclick="hideEditRepoModal()">Cancel</button>
          <button type="button" class="btn btn-primary" onclick="updateRepo()">Save Changes</button>
        </div>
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

    <dialog class="modal" id="addProviderModal" aria-labelledby="addProviderModalTitle" tabindex="-1">
      <div class="modal-content modal-content-wide">
        <h2 class="modal-title" id="addProviderModalTitle">Add Storage Provider</h2>
        <div class="form-stack">
          ${renderTextField({ id: 'providerId', label: 'Provider ID', placeholder: 'e.g. github-main' })}
          ${renderTextField({ id: 'providerName', label: 'Display Name', placeholder: 'e.g. GitHub Main' })}
          ${renderSelectField({
            id: 'providerType',
            label: 'Type',
            onchange: 'toggleProviderSettingsHint()',
            options: [{ value: 'github', label: 'GitHub' }],
          })}
          ${renderFieldsetGroup({
            legend: 'GitHub Configuration',
            content: `
              <div class="form-stack" style="margin-top:0.5rem;">
                ${renderTextField({ id: 'providerGhOwner', label: 'GitHub Owner', placeholder: 'e.g. your-org' })}
                ${renderTextField({ id: 'providerGhRepo', label: 'GitHub Repository', placeholder: 'e.g. your-repo' })}
                ${renderTextField({ id: 'providerGhBranch', label: 'Branch', placeholder: 'main', value: 'main' })}
                ${renderTextField({ id: 'providerGhSecret', label: 'Token Secret Name', placeholder: 'GITHUB_TOKEN', value: 'GITHUB_TOKEN' })}
              </div>
            `,
          })}
          <details class="advanced-details" id="addProviderAdvanced">
            <summary>Advanced Settings (JSON override)</summary>
            ${renderTextareaField({
              id: 'providerSettings',
              label: 'Settings (JSON)',
              placeholder: '{}',
              rows: 4,
              monospace: true,
              hint: 'Example: {"owner": "...", "repo": "...", "branch": "main", "tokenSecretName": "GITHUB_TOKEN"}',
              hintId: 'providerSettingsHint',
            })}
          </details>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onclick="hideAddProviderModal()">Cancel</button>
          <button type="button" class="btn btn-primary" onclick="addProvider()">Add Provider</button>
        </div>
      </div>
    </dialog>

    <dialog class="modal" id="editProviderModal" aria-labelledby="editProviderModalTitle" tabindex="-1">
      <div class="modal-content modal-content-wide">
        <h2 class="modal-title" id="editProviderModalTitle">Edit Provider</h2>
        <input type="hidden" id="editProviderId">
        <div class="form-stack">
          ${renderTextField({ id: 'editProviderName', label: 'Display Name' })}
          ${renderSelectField({
            id: 'editProviderType',
            label: 'Type',
            options: [{ value: 'github', label: 'GitHub' }],
          })}
          ${renderSelectField({
            id: 'editProviderStatus',
            label: 'Status',
            options: [
              { value: 'active', label: 'Active' },
              { value: 'readonly', label: 'Read-Only' },
              { value: 'draining', label: 'Draining' },
              { value: 'archived', label: 'Archived' },
            ],
          })}
          ${renderCapacityField({
            valueId: 'editProviderCapacity',
            unitId: 'editProviderCapacityUnit',
            label: 'Capacity Limit',
            hint: 'Automatically converted to bytes on save.',
          })}
          ${renderFieldsetGroup({
            legend: 'GitHub Configuration',
            content: `
              <div class="form-stack" style="margin-top:0.5rem;">
                ${renderTextField({ id: 'editProviderGhOwner', label: 'GitHub Owner' })}
                ${renderTextField({ id: 'editProviderGhRepo', label: 'GitHub Repository' })}
                ${renderTextField({ id: 'editProviderGhBranch', label: 'Branch' })}
                ${renderTextField({ id: 'editProviderGhSecret', label: 'Token Secret Name' })}
              </div>
            `,
          })}
          <details class="advanced-details" id="editProviderAdvanced">
            <summary>Advanced Settings (JSON override)</summary>
            ${renderTextareaField({
              id: 'editProviderSettings',
              label: 'Settings (JSON)',
              rows: 5,
              monospace: true,
            })}
          </details>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onclick="hideEditProviderModal()">Cancel</button>
          <button type="button" class="btn btn-primary" onclick="updateProvider()">Save Changes</button>
        </div>
      </div>
    </dialog>

    <input type="file" id="fileInput" style="display: none" multiple />
  `,
};
