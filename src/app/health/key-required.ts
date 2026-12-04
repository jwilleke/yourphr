/**
 * Why health stays off when the operator turned it on (yourphr#991).
 * The boot log and the health routes say this same sentence. The key's value is never in it.
 */
import { envNameFor } from '../../config/index.js';

export function healthKeyRefusal(): string {
  return `yourphr.health.enabled is on, but ${envNameFor('yourphr.database.encryption.key')} is not set — health stays off, because wearable readings are never stored unlocked (yourphr#991). Set the key and restart to turn it on.`;
}
