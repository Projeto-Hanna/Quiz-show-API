import { timingSafeEqual } from 'node:crypto';
import type { Socket } from 'socket.io';
import { trustProxyHops } from '../app.js';

/**
 * Constant-time string comparison for secret tokens (hostToken / playerToken).
 */
export function safeTokenEquals(
  a: string | undefined,
  b: string | undefined,
): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Extracts the client IP for a Socket.IO connection, respecting TRUST_PROXY.
 */
export function getSocketClientIp(socket: Socket): string {
  if (trustProxyHops !== false) {
    const forwarded = socket.handshake.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim() !== '') {
      const parts = forwarded
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length > 0) {
        const index = Math.max(0, parts.length - trustProxyHops);
        return parts[index] || socket.handshake.address;
      }
    }
  }
  return socket.handshake.address;
}

/**
 * Expected domain validation/state error whose message is safe to return to clients.
 */
export class RoomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoomError';
  }
}

export function toClientErrorMessage(err: unknown, context: string): string {
  if (err instanceof RoomError) {
    return err.message;
  }
  console.error(`[Quiz Show Server] Unexpected error in ${context}:`, err);
  return 'Erro interno do servidor.';
}
