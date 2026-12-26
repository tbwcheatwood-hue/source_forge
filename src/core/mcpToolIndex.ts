import type { BridgeTool } from '../shared/contracts';

export interface McpIndexEntry {
  name: string;
  server: string;
  description: string;
  tags: string[];
  schema: Record<string, unknown>;
  tool: BridgeTool;
}

const MAX_ACTIVE_TOOLS = 8;

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
}

/**
 * Local MCP tool index. Keeps full schemas out of the prompt until the model asks for them
 * through search_tools. Active schemas per task are kept in a bounded LRU (max 8).
 */
export class McpToolIndex {
  private entries = new Map<string, McpIndexEntry>();
  private lruByScope = new Map<string, string[]>();

  indexBridgeTools(workspaceId: string, tools: BridgeTool[], server = 'bridge'): void {
    const prefix = `${workspaceId}:`;
    for (const key of Array.from(this.entries.keys())) if (key.startsWith(prefix)) this.entries.delete(key);
    for (const tool of tools) {
      if (!tool?.name) continue;
      const description = String(tool.description ?? '');
      const tags = Array.from(new Set(tokenize(`${tool.name} ${description}`))).slice(0, 12);
      this.entries.set(`${workspaceId}:${tool.name}`, {
        name: tool.name, server, description, tags,
        schema: (tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} }) as Record<string, unknown>,
        tool,
      });
    }
  }

  clearWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}:`;
    for (const key of Array.from(this.entries.keys())) if (key.startsWith(prefix)) this.entries.delete(key);
    this.lruByScope.delete(workspaceId);
  }

  size(workspaceId: string): number {
    const prefix = `${workspaceId}:`;
    return Array.from(this.entries.keys()).filter((k) => k.startsWith(prefix)).length;
  }

  search(workspaceId: string, query: string, limit = 5): McpIndexEntry[] {
    const prefix = `${workspaceId}:`;
    const all = Array.from(this.entries.entries()).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
    const q = query.trim().toLowerCase();
    const qTokens = tokenize(q);
    const scored = all.map((entry) => {
      const name = entry.name.toLowerCase();
      const hay = `${entry.name} ${entry.description} ${entry.tags.join(' ')}`.toLowerCase();
      let score = 0;
      if (!q) score = 1;
      else {
        if (name === q) score += 100;
        if (name.includes(q)) score += 40;
        if (hay.includes(q)) score += 20;
        for (const t of qTokens) {
          if (name.includes(t)) score += 8;
          else if (hay.includes(t)) score += 3;
          else if (entry.tags.includes(t)) score += 4;
        }
      }
      return { entry, score };
    }).filter((s) => s.score > 0);
    scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
    const cap = Math.max(1, Math.min(10, Math.floor(limit) || 5));
    return scored.slice(0, cap).map((s) => s.entry);
  }

  /** Activate selected tools for a task scope; returns the bounded active set. */
  activate(scope: string, names: string[]): string[] {
    const current = this.lruByScope.get(scope) ?? [];
    for (const name of names) {
      const idx = current.indexOf(name);
      if (idx >= 0) current.splice(idx, 1);
      current.push(name);
    }
    while (current.length > MAX_ACTIVE_TOOLS) current.shift();
    this.lruByScope.set(scope, current);
    return current.slice();
  }

  active(scope: string): string[] {
    return (this.lruByScope.get(scope) ?? []).slice();
  }

  get(workspaceId: string, name: string): McpIndexEntry | null {
    return this.entries.get(`${workspaceId}:${name}`) ?? null;
  }

  /** Build an OpenAI-style tool definition for an indexed MCP tool. */
  toolDef(workspaceId: string, name: string): { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } } | null {
    const entry = this.get(workspaceId, name);
    if (!entry) return null;
    return {
      type: 'function',
      function: {
        name: entry.name,
        description: `MCP tool (${entry.server}): ${entry.description}`.slice(0, 500),
        parameters: entry.schema,
      },
    };
  }

}

export const MAX_ACTIVE_MCP_TOOLS = MAX_ACTIVE_TOOLS;
