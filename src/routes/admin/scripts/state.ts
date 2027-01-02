export const STATE = `
  let currentPath = '';
  let viewMode = localStorage.getItem('gateway_view_mode') || 'list';
  let uploadOptimize = localStorage.getItem('gateway_upload_optimize') === 'true';
  let repos = [];
  let visibleFiles = [];
  let selectedFiles = new Set();
  let currentLightboxPath = '';
  let lightboxSignedUrl = '';
  let fileDomCache = new Map();
  const fi = document.getElementById('fileInput');
`;
