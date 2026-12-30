import { Hono } from 'hono';
import { AppEnvironment } from '../../../types/env';
import { dbService } from '../../../services/database';
import { requireD1 } from '../../../middleware/requireD1';

const auditApi = new Hono<AppEnvironment>();

auditApi.get('/', requireD1, async (c) => {
  try {
    const logs = await dbService.getAuditLogs(c.env.DB!, 50);
    return c.json({ logs });
  } catch (err: any) {
    return c.json({ error: 'Failed to query audit logs' }, 500);
  }
});

export default auditApi;
