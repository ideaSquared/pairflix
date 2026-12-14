import { createDb } from '@pairflix/db';
import {
  AdminAuditLogQuerySchema,
  AdminAuditLogRotationRequestSchema,
  AdminChangeStatusRequestSchema,
  AdminContentListQuerySchema,
  AdminCreateUserRequestSchema,
  AdminPaginationQuerySchema,
  AdminRemoveContentRequestSchema,
  AdminResetPasswordRequestSchema,
  AdminSettingsPatchRequestSchema,
  AdminUpdateContentRequestSchema,
  AdminUpdateUserRequestSchema,
  AdminUserListQuerySchema,
  AdminUsersExportQuerySchema,
} from '@pairflix/lib.validation';
import { Hono } from 'hono';
import { auditInfo, auditWarn } from '../lib/audit';
import {
  cleanupOldLogs,
  getAuditLogStats,
  getLogSources,
  listAuditLogs,
  type AuditLogEntry,
} from '../lib/adminAuditLogs';
import {
  approveContent,
  dismissReport,
  flagContent,
  getContentReports,
  listContent,
  removeContent,
  updateContent,
} from '../lib/adminContent';
import { getDashboardStats } from '../lib/adminDashboard';
import { getSettings, updateSettings } from '../lib/adminSettings';
import {
  EmailTakenError,
  UsernameTakenError,
  createUser,
  deleteUser,
  exportUsersCsv,
  forcePasswordReset,
  getLockedAccounts,
  getUserById,
  listUserSessions,
  listUsers,
  resendVerification,
  resetPassword,
  terminateAllUserSessions,
  terminateUserSession,
  unlockUser,
  updateUser,
} from '../lib/adminUsers';
import {
  sendAccountStatusEmail,
  sendAdminPasswordResetEmail,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from '../lib/email';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { validate } from '../middleware/validate';
import type { AppEnv } from '../types';

const AUDIT_LOG_LEVELS: AuditLogEntry['level'][] = [
  'info',
  'warn',
  'error',
  'debug',
];

const isAuditLogLevel = (value: string): value is AuditLogEntry['level'] =>
  AUDIT_LOG_LEVELS.some(level => level === value);

export const adminRoutes = new Hono<AppEnv>();

adminRoutes.use('*', requireAuth, requireAdmin);

adminRoutes.get('/dashboard-stats', async c => {
  const db = createDb(c.env.DB);
  return c.json(await getDashboardStats(db));
});

adminRoutes.get(
  '/users/export',
  validate('query', AdminUsersExportQuerySchema),
  async c => {
    const input = c.req.valid('query');
    const db = createDb(c.env.DB);
    const csv = await exportUsersCsv(db, input);
    await auditInfo(db, 'Exported users CSV', 'admin', input);
    return c.text(csv, 200, {
      'Content-Type': 'text/csv',
      'Content-Disposition': 'attachment; filename="users.csv"',
    });
  }
);

adminRoutes.get(
  '/users',
  validate('query', AdminUserListQuerySchema),
  async c => {
    const input = c.req.valid('query');
    const db = createDb(c.env.DB);
    return c.json(await listUsers(db, input));
  }
);

adminRoutes.post(
  '/users',
  validate('json', AdminCreateUserRequestSchema),
  async c => {
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    try {
      const user = await createUser(db, input);
      await auditInfo(db, 'Admin created user', 'admin', {
        userId: user.id,
        email: user.email,
      });
      return c.json(user, 201);
    } catch (error) {
      if (error instanceof EmailTakenError) {
        return c.json({ error: 'email_taken' }, 409);
      }
      if (error instanceof UsernameTakenError) {
        return c.json({ error: 'username_taken' }, 409);
      }
      throw error;
    }
  }
);

adminRoutes.get(
  '/locked-accounts',
  validate('query', AdminPaginationQuerySchema),
  async c => {
    const input = c.req.valid('query');
    const db = createDb(c.env.DB);
    return c.json(await getLockedAccounts(db, input));
  }
);

adminRoutes.get('/users/:userId', async c => {
  const db = createDb(c.env.DB);
  const user = await getUserById(db, c.req.param('userId'));
  if (!user) return c.json({ error: 'user_not_found' }, 404);
  return c.json(user);
});

adminRoutes.patch(
  '/users/:userId',
  validate('json', AdminUpdateUserRequestSchema),
  async c => {
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const userId = c.req.param('userId');
    try {
      const user = await updateUser(db, userId, input);
      if (!user) return c.json({ error: 'user_not_found' }, 404);
      await auditInfo(db, 'Admin updated user', 'admin', {
        userId,
        changes: input,
      });
      return c.json(user);
    } catch (error) {
      if (error instanceof EmailTakenError) {
        return c.json({ error: 'email_taken' }, 409);
      }
      if (error instanceof UsernameTakenError) {
        return c.json({ error: 'username_taken' }, 409);
      }
      throw error;
    }
  }
);

adminRoutes.delete('/users/:userId', async c => {
  const db = createDb(c.env.DB);
  const userId = c.req.param('userId');
  const deleted = await deleteUser(db, userId);
  if (!deleted) return c.json({ error: 'user_not_found' }, 404);
  await auditWarn(db, 'Admin deleted user', 'admin', { userId });
  return c.body(null, 204);
});

/**
 * Consolidates Express's two competing status-change endpoints (`status` and `status-enhanced`,
 * which had materially different side effects) into one that always does the fuller behavior:
 * revoke sessions on suspend/ban, and notify the user by email for the three statuses worth an
 * explanation (active/suspended/banned -- see `lib/email.ts`'s `sendAccountStatusEmail`).
 */
adminRoutes.patch(
  '/users/:userId/status',
  validate('json', AdminChangeStatusRequestSchema),
  async c => {
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const userId = c.req.param('userId');
    const { status, reason } = input;
    const user = await updateUser(db, userId, { status });
    if (!user) return c.json({ error: 'user_not_found' }, 404);

    if (status === 'suspended' || status === 'banned') {
      await terminateAllUserSessions(db, userId);
    }
    if (status === 'active' || status === 'suspended' || status === 'banned') {
      await sendAccountStatusEmail(c.env, user.email, status, reason);
    }
    await auditWarn(db, 'Admin changed user status', 'admin', {
      userId,
      status,
      reason,
    });
    return c.json(user);
  }
);

adminRoutes.post(
  '/users/:userId/reset-password',
  validate('json', AdminResetPasswordRequestSchema, { defaultBody: {} }),
  async c => {
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const userId = c.req.param('userId');
    const result = await resetPassword(db, userId);
    if (!result) return c.json({ error: 'user_not_found' }, 404);

    await auditWarn(db, 'Admin reset user password', 'admin', {
      userId,
      emailed: input.sendEmail,
    });
    if (!input.sendEmail) {
      return c.json({ newPassword: result.newPassword });
    }
    const user = await getUserById(db, userId);
    if (user) {
      await sendAdminPasswordResetEmail(c.env, user.email, result.newPassword);
    }
    return c.json({ ok: true });
  }
);

adminRoutes.post('/users/:userId/force-password-reset', async c => {
  const db = createDb(c.env.DB);
  const userId = c.req.param('userId');
  const result = await forcePasswordReset(db, userId);
  if (!result) return c.json({ error: 'user_not_found' }, 404);

  const user = await getUserById(db, userId);
  if (user) await sendPasswordResetEmail(c.env, user.email, result.token);
  await auditWarn(db, 'Admin forced password reset', 'admin', { userId });
  return c.json({ ok: true });
});

adminRoutes.post('/users/:userId/resend-verification', async c => {
  const db = createDb(c.env.DB);
  const userId = c.req.param('userId');
  const result = await resendVerification(db, userId);
  if (result === 'not_found') return c.json({ error: 'user_not_found' }, 404);
  if (result === 'already_verified') {
    return c.json({ error: 'already_verified' }, 400);
  }

  const user = await getUserById(db, userId);
  if (user) await sendVerificationEmail(c.env, user.email, result.token);
  await auditInfo(db, 'Admin resent verification email', 'admin', { userId });
  return c.json({ ok: true });
});

adminRoutes.post('/users/:userId/unlock', async c => {
  const db = createDb(c.env.DB);
  const userId = c.req.param('userId');
  const user = await unlockUser(db, userId);
  if (!user) return c.json({ error: 'user_not_found' }, 404);
  await auditInfo(db, 'Admin unlocked account', 'admin', { userId });
  return c.json(user);
});

adminRoutes.get('/users/:userId/sessions', async c => {
  const db = createDb(c.env.DB);
  const userId = c.req.param('userId');
  const user = await getUserById(db, userId);
  if (!user) return c.json({ error: 'user_not_found' }, 404);
  return c.json({ sessions: await listUserSessions(db, userId) });
});

adminRoutes.delete('/users/:userId/sessions/:sessionId', async c => {
  const db = createDb(c.env.DB);
  const userId = c.req.param('userId');
  const deleted = await terminateUserSession(
    db,
    userId,
    c.req.param('sessionId')
  );
  if (!deleted) return c.json({ error: 'session_not_found' }, 404);
  await auditWarn(db, 'Admin terminated session', 'admin', {
    userId,
    sessionId: c.req.param('sessionId'),
  });
  return c.body(null, 204);
});

adminRoutes.delete('/users/:userId/sessions', async c => {
  const db = createDb(c.env.DB);
  const userId = c.req.param('userId');
  const count = await terminateAllUserSessions(db, userId);
  await auditWarn(db, 'Admin terminated all sessions', 'admin', {
    userId,
    count,
  });
  return c.json({ terminated: count });
});

adminRoutes.get('/audit-logs/sources', async c => {
  const db = createDb(c.env.DB);
  return c.json({ sources: await getLogSources(db) });
});

adminRoutes.get('/audit-logs/stats', async c => {
  const db = createDb(c.env.DB);
  return c.json(await getAuditLogStats(db));
});

adminRoutes.post(
  '/audit-logs/rotation',
  validate('json', AdminAuditLogRotationRequestSchema, { defaultBody: {} }),
  async c => {
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const deleted = await cleanupOldLogs(db, input.retentionDays);
    await auditInfo(db, 'Admin ran audit log rotation', 'admin', deleted);
    return c.json({ deleted });
  }
);

adminRoutes.get(
  '/audit-logs/:level',
  validate('query', AdminAuditLogQuerySchema),
  async c => {
    const level = c.req.param('level');
    if (!isAuditLogLevel(level)) {
      return c.json(
        {
          error: 'Invalid input',
          details: [`level must be one of: ${AUDIT_LOG_LEVELS.join(', ')}`],
        },
        400
      );
    }
    const input = c.req.valid('query');
    const db = createDb(c.env.DB);
    return c.json(await listAuditLogs(db, { ...input, level }));
  }
);

adminRoutes.get(
  '/audit-logs',
  validate('query', AdminAuditLogQuerySchema),
  async c => {
    const input = c.req.valid('query');
    const db = createDb(c.env.DB);
    return c.json(await listAuditLogs(db, input));
  }
);

adminRoutes.get('/settings', async c => {
  const db = createDb(c.env.DB);
  return c.json(await getSettings(db));
});

adminRoutes.patch(
  '/settings',
  validate('json', AdminSettingsPatchRequestSchema),
  async c => {
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const settings = await updateSettings(db, input);
    await auditInfo(db, 'Admin updated settings', 'admin', {
      keys: Object.keys(input),
    });
    return c.json(settings);
  }
);

adminRoutes.get(
  '/content',
  validate('query', AdminContentListQuerySchema),
  async c => {
    const input = c.req.valid('query');
    const db = createDb(c.env.DB);
    return c.json(await listContent(db, input));
  }
);

adminRoutes.get('/content/:contentId/reports', async c => {
  const db = createDb(c.env.DB);
  return c.json({
    reports: await getContentReports(db, c.req.param('contentId')),
  });
});

adminRoutes.patch(
  '/content/:contentId',
  validate('json', AdminUpdateContentRequestSchema),
  async c => {
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const contentId = c.req.param('contentId');
    const updated = await updateContent(db, contentId, input);
    if (!updated) return c.json({ error: 'content_not_found' }, 404);
    await auditInfo(db, 'Admin updated content', 'admin', {
      contentId,
      changes: input,
    });
    return c.json(updated);
  }
);

adminRoutes.patch('/content/:contentId/flag', async c => {
  const db = createDb(c.env.DB);
  const contentId = c.req.param('contentId');
  const updated = await flagContent(db, contentId);
  if (!updated) return c.json({ error: 'content_not_found' }, 404);
  await auditWarn(db, 'Admin flagged content', 'admin', { contentId });
  return c.json(updated);
});

adminRoutes.patch('/content/:contentId/approve', async c => {
  const db = createDb(c.env.DB);
  const contentId = c.req.param('contentId');
  const updated = await approveContent(db, contentId);
  if (!updated) return c.json({ error: 'content_not_found' }, 404);
  await auditInfo(db, 'Admin approved content', 'admin', { contentId });
  return c.json(updated);
});

adminRoutes.patch(
  '/content/:contentId/remove',
  validate('json', AdminRemoveContentRequestSchema, { defaultBody: {} }),
  async c => {
    const input = c.req.valid('json');
    const db = createDb(c.env.DB);
    const contentId = c.req.param('contentId');
    const updated = await removeContent(db, contentId, input.reason);
    if (!updated) return c.json({ error: 'content_not_found' }, 404);
    await auditWarn(db, 'Admin removed content', 'admin', {
      contentId,
      reason: input.reason,
    });
    return c.json(updated);
  }
);

adminRoutes.patch('/reports/:reportId/dismiss', async c => {
  const db = createDb(c.env.DB);
  const reportId = c.req.param('reportId');
  const dismissed = await dismissReport(db, reportId);
  if (!dismissed) return c.json({ error: 'report_not_found' }, 404);
  await auditInfo(db, 'Admin dismissed content report', 'admin', {
    reportId,
  });
  return c.json(dismissed);
});
