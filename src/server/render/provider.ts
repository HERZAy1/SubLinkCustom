/**
 * `/p/:token/:subId` document: one subscription's nodes rendered as a mihomo
 * proxy-provider file (`proxies:` list, names prefixed). The `udp` policy is three-state:
 * `inherit` keeps whatever the airport declared (including "no field at all"), `on`/`off`
 * force the value.
 */
import { stringify as stringifyYaml } from 'yaml';
import type { ProfileOptions, ProxyNode } from '../../shared/types';

export interface ProviderDocumentInput {
  label: string;
  proxies: readonly ProxyNode[];
  options: ProfileOptions;
}

function prefixName(label: string, name: string): string {
  return `${label} · ${name}`;
}

/** Render the provider document served to clients. */
export function renderProviderDocument(input: ProviderDocumentInput): string {
  const udp = input.options.udp === 'inherit' ? undefined : input.options.udp === 'on';
  const proxies: ProxyNode[] = input.proxies.map((node) => {
    const name = prefixName(input.label, node.name);
    return udp === undefined ? { ...node, name } : { ...node, name, udp };
  });
  return stringifyYaml({ proxies }, { lineWidth: 0 });
}
