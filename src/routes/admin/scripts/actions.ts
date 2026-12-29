import { FILE_ACTIONS } from './actions/fileActions';
import { REPO_ACTIONS } from './actions/repoActions';
import { SHARE_ACTIONS } from './actions/shareActions';
import { TOKEN_ACTIONS } from './actions/tokenActions';

export const ACTIONS = `
  ${FILE_ACTIONS}
  ${REPO_ACTIONS}
  ${SHARE_ACTIONS}
  ${TOKEN_ACTIONS}
`;
