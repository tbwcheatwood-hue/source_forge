import type {
  AppEvent, AppSettings, TaskSummary, ToolReceipt, Workspace,
} from '../../shared/contracts';
import type { Store } from '../db';
import type { GitService, WorkspaceService } from '../files';
import type { BridgeManager } from '../mcp';
import type { LspManager } from '../lsp';
import type { ProviderService } from '../providers';

export interface AgentDeps {
  store: Store;
  providers: ProviderService;
  bridge: BridgeManager;
  git: GitService;
  files: WorkspaceService;
  getSettings: () => AppSettings;
  getWorkspace: (id: string) => Workspace | null;
  emit: (event: AppEvent) => void;
  lsp?: LspManager | null;
}

export interface ActiveRun {
  abort: AbortController;
  stopReason: 'pause' | 'stop' | null;
  /** Set while a Bridge call that Source Forge already approved is in flight. */
  bridgeApproval?: { tool: string; workspaceId: string } | null;
  /** The Bridge build_run currently in flight for this run, so a hard stop can call build_cancel. */
  activeBridgeRun?: { workspaceId: string; runId: string } | null;
}

export interface ToolOutcome {
  ok: boolean;
  result: unknown;
  summary: string;
  exitCode?: number | null;
  stdout?: string | null;
  stderr?: string | null;
  suspicious?: boolean;
  rawOutputPath?: string | null;
  command?: string | null;
}

export interface ToolContext {
  task: TaskSummary;
  workspace: Workspace;
  receipt: ToolReceipt;
  run: ActiveRun;
}

export class RunInterrupted extends Error {
  constructor() {
    super('Run interrupted by operator.');
    this.name = 'RunInterrupted';
  }
}
