/**
 * NodeTable: the client-side node list used by the profile preview drawer and by the
 * per-subscription「查看节点」dialog. Three columns only — name, protocol and the
 * technology stack that node actually enables. Addresses and ports never appear here.
 */
import type { PreviewNode } from '@shared/types';

export interface NodeTableProps {
  nodes: readonly PreviewNode[];
  /** Rows to render before the "only the first N" note kicks in. */
  limit?: number;
  /** Emitted with the truncation note, e.g. 「节点」. */
  noun?: string;
  emptyText?: string;
}

export const NODE_TABLE_LIMIT = 200;

export function NodeTable({ nodes, limit = NODE_TABLE_LIMIT, noun = '节点', emptyText }: NodeTableProps) {
  if (nodes.length === 0) {
    return <p className="muted">{emptyText ?? `还没有${noun}。`}</p>;
  }

  return (
    <>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">节点</th>
              <th scope="col">协议</th>
              <th scope="col">技术栈</th>
            </tr>
          </thead>
          <tbody>
            {nodes.slice(0, limit).map((node) => (
              <tr key={`${node.subscription}-${node.name}`}>
                <td className="truncate-cell" title={node.name}>
                  {node.name}
                </td>
                <td>
                  <span className="badge badge--muted">{node.type.toUpperCase()}</span>
                </td>
                <td>
                  {node.features.length === 0 ? (
                    <span className="muted">—</span>
                  ) : (
                    <span className="chips">
                      {node.features.map((feature) => (
                        <span className="chip chip--sm chip--static" key={feature}>
                          {feature}
                        </span>
                      ))}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {nodes.length > limit ? (
        <p className="field__hint">
          仅显示前 {limit} 个{noun}，共 {nodes.length} 个。
        </p>
      ) : null}
    </>
  );
}
