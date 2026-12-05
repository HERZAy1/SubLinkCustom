/**
 * normalizeProfileConfig: defensive deep-ish copy of a profile config.
 * The editor never mutates nested objects in place, so one clean copy per level is
 * enough — and a partially populated config from the API cannot crash the editor.
 */
import { DEFAULT_OPTIONS, DEFAULT_REGIONS } from '@shared/constants';
import type { GroupTarget, ProfileConfig, ProfileGroup, RegionGroupConfig } from '@shared/types';
import { newId } from './ids';

function normalizeOptions(input: ProfileConfig['options'] | undefined): ProfileConfig['options'] {
  const merged = { ...DEFAULT_OPTIONS, ...(input ?? {}) };
  const customRules = Array.isArray(merged.customRules)
    ? merged.customRules.filter((line): line is string => typeof line === 'string')
    : [];
  return {
    ...merged,
    customRules,
    mode: merged.mode === 'inline' ? 'inline' : merged.mode === 'local' ? 'local' : 'provider',
  };
}

function normalizeGroups(input: ProfileGroup[] | undefined): ProfileGroup[] {
  if (!Array.isArray(input)) return [];
  return input.map((group, index) => {
    const order = typeof group.order === 'number' && Number.isFinite(group.order) ? group.order : (index + 1) * 10;
    return {
      ...group,
      id: typeof group.id === 'string' && group.id ? group.id : newId('group'),
      name: typeof group.name === 'string' ? group.name : '',
      rulesetKeys: Array.isArray(group.rulesetKeys) ? group.rulesetKeys.filter((key) => typeof key === 'string') : [],
      target: (group.target ?? 'main') as GroupTarget,
      enabled: group.enabled !== false,
      order,
      includeIp: group.includeIp === true,
    };
  });
}

function normalizeRegions(input: RegionGroupConfig[] | undefined): RegionGroupConfig[] {
  if (!Array.isArray(input) || input.length === 0) return DEFAULT_REGIONS.map((region) => ({ ...region }));
  return input.map((region) => ({
    ...region,
    enabled: region.enabled !== false,
    filter: typeof region.filter === 'string' && region.filter ? region.filter : '.',
  }));
}

export function normalizeProfileConfig(config: ProfileConfig): ProfileConfig {
  const normalized: ProfileConfig = {
    name: typeof config.name === 'string' ? config.name : '',
    subscriptionIds: Array.isArray(config.subscriptionIds)
      ? config.subscriptionIds.filter((id) => typeof id === 'string')
      : [],
    groups: normalizeGroups(config.groups),
    regions: normalizeRegions(config.regions),
    options: normalizeOptions(config.options),
  };
  if (config.overrides !== undefined) normalized.overrides = config.overrides;
  return normalized;
}
