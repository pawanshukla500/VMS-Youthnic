import type { FastifyRequest } from 'fastify';

/** Auth runs in the protected scope's onRequest hook before route rate limits. */
export function verifiedRequestRateKey(request: FastifyRequest): string {
  const user = (request as FastifyRequest & { user?: { user_id?: string; organization_id?: string } }).user;
  return user?.user_id && user.organization_id
    ? `member:${user.organization_id}:${user.user_id}`
    : `ip:${request.ip}`;
}
