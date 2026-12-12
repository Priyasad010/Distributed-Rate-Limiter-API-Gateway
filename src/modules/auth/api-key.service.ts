import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';

export const API_KEY_PREFIX = 'gw_live_';

@Injectable()
export class ApiKeyService {
  /** Generates a new key. The raw value must be shown to the user once and never stored. */
  generate(): { raw: string; hash: string; prefix: string } {
    const raw = `${API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
    return { raw, hash: this.hash(raw), prefix: raw.slice(0, 12) };
  }

  hash(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }
}
