/**
 * RBAC preHandler factories.
 *
 * Pure factory functions — no Fastify plugin needed. Each one returns
 * an async preHandler that the route declares in its options:
 *
 *   app.get('/api/v1/...', { preHandler: requireSession() }, handler);
 *   app.post('/api/v1/...', { preHandler: requireRole('admin') }, handler);
 *
 * Role hierarchy is operator=1, auditor=2, admin=3 (from
 * @quorum-backoffice/shared/ROLE_HIERARCHY). `hasAtLeastRole` already
 * implements the comparisons, so e.g. admin satisfies auditor.
 */
import type { FastifyRequest } from 'fastify';
import type { Capability, UserRole } from '@quorum-backoffice/shared';
import { hasAtLeastRole, hasCapability } from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';

/**
 * Require an authenticated session. Use on any route that should only
 * be reachable by a logged-in user. Returns 401 when there is no user
 * on the request (no cookie, expired cookie, or x-test-actor shim
 * absent).
 */
export function requireSession() {
  return async (req: FastifyRequest): Promise<void> => {
    if (!req.session?.user) {
      throw new AppError('unauthorized', 'authentication required', 401);
    }
  };
}

/**
 * Require a session whose role is at least `minRole` per the hierarchy
 * operator=1, auditor=2, admin=3. 401 if no session, 403 if too low.
 */
export function requireRole(minRole: UserRole) {
  return async (req: FastifyRequest): Promise<void> => {
    if (!req.session?.user) {
      throw new AppError('unauthorized', 'authentication required', 401);
    }
    if (!hasAtLeastRole(req.session.user.role, minRole)) {
      throw new AppError(
        'forbidden',
        `role '${minRole}' required`,
        403,
        { actual: req.session.user.role, required: minRole },
      );
    }
  };
}

/**
 * Require a session whose role holds a CAPABILITY.
 *
 * Capabilities are the authorization vocabulary for privileged actions that
 * must not be tied to a role name (the device-request decision is the first
 * one: `dispositivo.solicitud.decidir` belongs to `admin` and `prefectura`).
 * Adding a role later means editing the grant map, never the routes.
 *
 * 401 if there is no session, 403 when the role lacks the capability.
 */
export function requireCapability(capability: Capability) {
  return async (req: FastifyRequest): Promise<void> => {
    if (!req.session?.user) {
      throw new AppError('unauthorized', 'authentication required', 401);
    }
    if (!hasCapability(req.session.user.role, capability)) {
      throw new AppError(
        'forbidden',
        `capability '${capability}' required`,
        403,
        { actual: req.session.user.role, required: capability },
      );
    }
  };
}
