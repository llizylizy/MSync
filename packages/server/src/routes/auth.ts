import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hashPassword, verifyPassword } from '../crypto/vault.js';
import { nowIso, type AppDatabase } from '../db/database.js';

export const SESSION_COOKIE = 'msync_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function getSessionToken(request: FastifyRequest): string | null {
  const cookieToken = request.cookies?.[SESSION_COOKIE];
  if (cookieToken) return cookieToken;
  const auth = request.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

export function isValidSession(db: AppDatabase, token: string | null): boolean {
  if (!token) return false;
  const row = db
    .prepare('SELECT token, expires_at FROM sessions WHERE token = ?')
    .get(token) as { token: string; expires_at: string } | undefined;
  if (!row) return false;
  if (row.expires_at <= nowIso()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return false;
  }
  return true;
}

function createSession(db: AppDatabase, reply: FastifyReply): string {
  const token = crypto.randomBytes(32).toString('hex');
  const now = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO sessions (token, expires_at, created_at) VALUES (?, ?, ?)').run(
    token,
    expiresAt,
    now
  );
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: SESSION_TTL_MS / 1000,
  });
  return token;
}

export function registerAuthRoutes(app: FastifyInstance, db: AppDatabase): void {
  app.get('/api/auth/status', async (request) => {
    const admin = db
      .prepare('SELECT username, created_at FROM admin_user WHERE id = 1')
      .get() as { username: string; created_at: string } | undefined;

    const token = getSessionToken(request);
    const authenticated = admin ? isValidSession(db, token) : false;

    return {
      initialized: Boolean(admin),
      authenticated,
      username: authenticated && admin ? admin.username : null,
    };
  });

  app.post<{ Body: { username?: string; password?: string } }>(
    '/api/auth/setup',
    async (request, reply) => {
      const existing = db.prepare('SELECT id FROM admin_user WHERE id = 1').get();
      if (existing) {
        return reply.code(409).send({ error: 'Admin account is already initialized' });
      }

      const username = (request.body?.username ?? 'admin').trim();
      const password = request.body?.password ?? '';
      if (!username || username.length < 2) {
        return reply.code(400).send({ error: 'Username must be at least 2 characters' });
      }
      if (password.length < 6) {
        return reply.code(400).send({ error: 'Password must be at least 6 characters' });
      }

      const now = nowIso();
      db.prepare(
        `INSERT INTO admin_user (id, username, password_hash, created_at, updated_at)
         VALUES (1, ?, ?, ?, ?)`
      ).run(username, hashPassword(password), now, now);

      const token = createSession(db, reply);
      return { ok: true, username, token };
    }
  );

  app.post<{ Body: { username?: string; password?: string } }>(
    '/api/auth/login',
    async (request, reply) => {
      const admin = db
        .prepare('SELECT username, password_hash FROM admin_user WHERE id = 1')
        .get() as { username: string; password_hash: string } | undefined;

      if (!admin) {
        return reply.code(400).send({ error: 'Admin account not yet initialized' });
      }

      const username = (request.body?.username ?? '').trim();
      const password = request.body?.password ?? '';
      if (username !== admin.username || !verifyPassword(password, admin.password_hash)) {
        return reply.code(401).send({ error: 'Invalid username or password' });
      }

      const token = createSession(db, reply);
      return { ok: true, username: admin.username, token };
    }
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const token = getSessionToken(request);
    if (token) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.post<{ Body: { currentPassword?: string; newPassword?: string } }>(
    '/api/auth/change-password',
    async (request, reply) => {
      const admin = db
        .prepare('SELECT username, password_hash FROM admin_user WHERE id = 1')
        .get() as { username: string; password_hash: string } | undefined;
      if (!admin) {
        return reply.code(400).send({ error: 'Admin not initialized' });
      }
      const current = request.body?.currentPassword ?? '';
      const next = request.body?.newPassword ?? '';
      if (!verifyPassword(current, admin.password_hash)) {
        return reply.code(401).send({ error: 'Current password is incorrect' });
      }
      if (next.length < 6) {
        return reply.code(400).send({ error: 'New password must be at least 6 characters' });
      }
      db.prepare('UPDATE admin_user SET password_hash = ?, updated_at = ? WHERE id = 1').run(
        hashPassword(next),
        nowIso()
      );
      return { ok: true };
    }
  );
}
