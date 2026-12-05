/**
 * Profile repository: validates persisted profiles and offers token lookup for the
 * public `/sub/:token` endpoints.
 */
import { DEFAULT_OPTIONS } from '../../shared/constants';
import type { Profile } from '../../shared/types';
import type { ProfileRepository } from '../contracts';
import { JsonFile } from './json-file';
import type { Logger } from '../logger';

export interface ProfilesFile {
  version: 1;
  items: Profile[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProfile(value: unknown): value is Profile {
  if (!isRecord(value)) return false;
  const config = value.config;
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.token === 'string' &&
    isRecord(config) &&
    Array.isArray(config.subscriptionIds) &&
    Array.isArray(config.groups) &&
    isRecord(config.options)
  );
}

export function parseProfilesFile(raw: unknown): ProfilesFile | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return undefined;
  return {
    version: 1,
    items: raw.items.filter(isProfile).map(migrateLegacyUdp).map(fillMissingOptions),
  };
}

/**
 * Options added after a profile was written (e.g. `autoGroup`) are absent from older rows.
 * Spreading `DEFAULT_OPTIONS` under the stored object lands them on the documented default
 * — for `autoGroup` that means "no url-test group", so an old profile renders exactly the
 * menu it had plus the rename. In memory only, like the udp migration below.
 */
function fillMissingOptions(profile: Profile): Profile {
  const stored = profile.config.options;
  const rawOptions = stored as unknown as Record<string, unknown>;
  if (typeof rawOptions.autoGroup === 'boolean') return profile;
  return {
    ...profile,
    config: { ...profile.config, options: { ...DEFAULT_OPTIONS, ...stored } },
  };
}

/**
 * Rows written before the three-state policy stored `options.udp` as a boolean (`true` =
 * force on, `false` = force off). Both are migrated to `'inherit'` in memory: the whole point
 * of the new default is "the upstream decides", so replaying a stale `true` would reintroduce
 * exactly the rewriting we are removing — and a `false` is no better. The file is left
 * untouched here; the migrated value is persisted the next time the profile is written.
 */
function migrateLegacyUdp(profile: Profile): Profile {
  const rawOptions = profile.config.options as unknown as Record<string, unknown>;
  if (typeof rawOptions.udp !== 'boolean') return profile;
  return {
    ...profile,
    config: { ...profile.config, options: { ...profile.config.options, udp: 'inherit' } },
  };
}

export class ProfileStore implements ProfileRepository {
  constructor(private readonly file: JsonFile<ProfilesFile>) {}

  static create(opts: { filePath: string; logger: Logger }): ProfileStore {
    const file = new JsonFile<ProfilesFile>({
      filePath: opts.filePath,
      logger: opts.logger,
      parse: parseProfilesFile,
      fallback: () => ({ version: 1, items: [] }),
    });
    return new ProfileStore(file);
  }

  init(): Promise<void> {
    return this.file.init();
  }

  all(): Profile[] {
    return [...this.file.snapshot().items];
  }

  get(id: string): Profile | undefined {
    return this.file.snapshot().items.find((item) => item.id === id);
  }

  getByToken(token: string): Profile | undefined {
    if (!token) return undefined;
    return this.file.snapshot().items.find((item) => item.token === token);
  }

  async put(profile: Profile): Promise<void> {
    await this.file.update((current) => {
      const index = current.items.findIndex((item) => item.id === profile.id);
      const items = [...current.items];
      if (index >= 0) items[index] = profile;
      else items.push(profile);
      return { ...current, items };
    });
  }

  async remove(id: string): Promise<void> {
    await this.file.update((current) => ({
      ...current,
      items: current.items.filter((item) => item.id !== id),
    }));
  }
}
