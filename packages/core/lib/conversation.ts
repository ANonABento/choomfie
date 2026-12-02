/**
 * Rate limiting and uptime formatting.
 */

export function isRateLimited(
  lastMessageTime: Map<string, number>,
  userId: string,
  rateLimitMs: number
): boolean {
  const now = Date.now();
  const last = lastMessageTime.get(userId) || 0;
  if (now - last < rateLimitMs) return true;
  lastMessageTime.set(userId, now);
  return false;
}

// Re-export formatDuration as formatUptime for backwards compat
export { formatDuration as formatUptime } from "./time.ts";
