import { User } from '../models/index.js';

/**
 * Escapes regex metacharacters so user-supplied strings match literally.
 */
export function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Finds a user by normalized email, with an escaped case-insensitive fallback
 * for legacy mixed-case email records.
 */
export function findUserByEmail(normalizedEmail) {
  return User.findOne({
    $or: [
      { email: normalizedEmail },
      { email: { $regex: new RegExp(`^${escapeRegex(normalizedEmail)}$`, 'i') } },
    ],
  });
}
