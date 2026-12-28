/** Shared contracts between the Electron main process, preload bridge and React renderer. */

export type ProviderKind = 'lmstudio' | 'temuborg';
export type TaskMode = 'ask' | 'plan' | 'build';
export type AgentMode = 'plan' | 'act';
export type RewindScope = 'files' | 'chat' | 'both';
export type ThemeMode = 'dark' | 'light' | 'system';
export type ProjectTemplate = 'empty' | 'vanilla-web' | 'python-cli' | 'node-cli' | 'rust-cli';

export type TaskState =
  | 'ready'
  | 'inspecting'
  | 'planning'
  | 'executing'
  | 'waiting_for_approval'
  | 'running_checks'
  | 'reconnecting'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'outcome_unknown';

export const ACTIVE_TASK_STATES: TaskState[] = [
  'inspecting',
  'planning',
  'executing',
  'waiting_for_approval',
  'running_checks',
  'reconnecting',
];

export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  contextTokens: number;
  temperature: number;
  supportsVision: boolean;
}

export interface AppSettings {
  provider: ProviderKind;
  providers: Record<ProviderKind, ProviderConfig>;
  bridge: {
    command: string;
    /** Operator-controlled: lets Source Forge ask the Bridge to run its write/execute tools. */
    writeEnabled: boolean;
    allowedOperations: string[];
  };
  agent: {
    maxIterations: number;
    maxMinutes: number;
    maxToolCalls: number;
    maxOutputTokens: number;
  };
  subagents: {
    enabled: boolean;
    maxConcurrent: number;
    timeoutMs: number;
    maxSteps?: number;
    returnBudgetTokens?: number;
  };
  appearance: {
    theme: ThemeMode;
  };
  visionEnabled: boolean;
  onboardingComplete: boolean;
}

export interface ConnectionTest {
  kind: ProviderKind;
  ok: boolean;
  reachable: boolean;
  endpoint: string;
  localRoute: 'local' | 'loopback-gateway' | 'unknown' | 'remote';
  latencyMs: number | null;
  error: string | null;
  detail: string;
  checkedAt: string;
}

export interface ModelInfo {
  id: string;
  ownedBy?: string;
  state?: string;
  type?: string;
  capabilities?: string[];
  contextLength?: number;
}

export interface ProviderModels {
  kind: ProviderKind;
  ok: boolean;
  endpoint: string;
  models: ModelInfo[];
  error: string | null;
}

export interface ModelCapabilities {
  provider: ProviderKind;
  model: string;
  listed: boolean;
  completionOk: boolean;
  toolCallOk: boolean;
  toolRoundTripOk: boolean;
  streamingOk: boolean;
  /** True when the complete Build tool set was sent without a server error. */
  buildToolsetOk?: boolean;
  /** True when a streamed tool call was parsed with valid arguments. */
  streamedToolCallOk?: boolean;
  /** Independent compatibility result for the optional run_subagent tool. */
  subagentToolOk?: boolean;
  /** Tool names that failed individually when the full catalog failed. */
  incompatibleTools?: string[];
  supportsVision: boolean;
  /** True only after a live probe, never inferred from a model name or /models listing. */
  checked: boolean;
  verifiedAt: string | null;
  error: string | null;
  steps: { name: string; ok: boolean; detail: string; ms: number }[];
}

export interface ApprovalRules {
  /** Auto-approve strictly allowlisted read-only shell commands (no chaining or redirection). */
  autoApproveReadOnlyShell: boolean;
  /** Auto-approve file edits inside these project-relative directories. */
  autoApproveWriteDirs: string[];
}

export interface ProjectConfigSummary {
  hasAgentsMd: boolean;
  hasSourceforgeJson: boolean;
  testCommand: string | null;
  buildCommand: string | null;
  lintCommand: string | null;
  ignorePaths: string[];
  approvalPresets: ApprovalRules;
  hasMcpJson?: boolean;
  subagents?: {
    enabled?: boolean;
    maxConcurrent?: number;
    timeoutMs?: number;
    maxSteps?: number;
    returnBudgetTokens?: number;
  };
}

export type SubagentRole = 'scout' | 'verifier';
export type SubagentRunStatus = 'running' | 'completed' | 'error' | 'cancelled';
export type SubagentResultStatus = 'ok' | 'partial' | 'error' | 'pass' | 'fail';

export interface SubagentFinding {
  path: string;
  lines: string;
  detail: string;
}

export interface SubagentCommandRun {
  command: string;
  exit_code: number | null;
}

export interface SubagentFailure {
  path: string;
  line: number | null;
  error: string;
}

export interface SubagentStructuredResult {
  role: SubagentRole;
  status: SubagentResultStatus;
  summary: string;
  findings?: SubagentFinding[];
  commands_run?: SubagentCommandRun[];
  failures?: SubagentFailure[];
  truncated: boolean;
}

export interface SubagentStep {
  stepNumber: number;
  actionSummary: string;
  at: string;
}

export interface SubagentRun {
  id: string;
  conversationId: string;
  turnId: string;
  toolCallId: string | null;
  role: SubagentRole;
  task: string;
  scope: string[];
  status: SubagentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  stepCount: number;
  maxSteps: number;
  trace: SubagentStep[];
  result: SubagentStructuredResult | null;
  truncated: boolean;
  rawTokensUsed: number;
  error: string | null;
}

export interface Workspace {
  id: string;
  name: string;
  path: string;
  kind: string;
  hasGit: boolean;
  gitBranch: string | null;
  createdAt: string;
  lastOpenedAt: string;
  projectConfig?: ProjectConfigSummary | null;
}

export interface TreeEntry {
  path: string;
  name: string;
  type: 'file' | 'directory';
  depth: number;
  size?: number;
}

export interface GitStatus {
  available: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: { path: string; status: string; staged: boolean }[];
  error?: string;
}

export interface GitCommit {
  hash: string;
  subject: string;
  author: string;
  date: string;
}

export interface GitBranches {
  available: boolean;
  current: string | null;
  branches: string[];
  error?: string;
}

export interface GitOperationResult {
  ok: boolean;
  message: string;
  status: GitStatus | null;
}

export interface VerificationGate {
  operation: string;
  command: string | null;
  source: 'config' | 'auto' | 'none';
  reason: string;
}

export interface VerificationRecord {
  operation: string;
  command: string | null;
  status: 'passed' | 'failed';
  exitCode: number | null;
  checkedAt: string;
  summary: string;
  output: string;
  source: 'agent' | 'operator';
}

export interface FileContent {
  path: string;
  content: string;
  sha256: string;
  bytes: number;
  lines: number;
  truncated: boolean;
  binary?: boolean;
}

export interface SearchResult {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export interface SymbolResult {
  name: string;
  kind: string;
  path: string;
  line: number;
}

export interface Attachment {
  id: string;
  name: string;
  kind: 'file' | 'image';
  path?: string;
  mime?: string;
  dataUrl?: string;
  text?: string;
  bytes: number;
}

export interface TaskSummary {
  id: string;
  workspaceId: string;
  goal: string;
  mode: TaskMode;
  state: TaskState;
  model: string;
  provider: ProviderKind;
  projectRoot: string;
  baseRevision: string | null;
  error: string | null;
  verified: boolean | null;
  createdAt: string;
  updatedAt: string;
  filesChanged: number;
  openApprovals: number;
  turnId: string | null;
  turnStartIndex: number | null;
  /** Hard Plan/Act switch for tool availability. Defaults to 'act'. */
  agentMode?: AgentMode;
}

export interface ChatMessage {
  id: string;
  taskId: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  attachments?: Attachment[];
  createdAt: string;
}

export type ToolRisk = 'read' | 'write' | 'execute' | 'external';

export interface ToolReceipt {
  id: string;
  taskId: string;
  toolCallId: string;
  toolName: string;
  bridgeTool: string | null;
  argsJson: string;
  argsHash: string;
  resultJson: string | null;
  summary: string;
  status: 'running' | 'ok' | 'error' | 'denied' | 'pending_approval' | 'unknown';
  risk: ToolRisk;
  approvalId: string | null;
  suspicious: boolean;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  rawOutputPath?: string | null;
}

export interface ApprovalRequest {
  id: string;
  taskId: string;
  toolCallId: string | null;
  kind: 'bridge_write' | 'bridge_execute' | 'elicitation' | 'rollback';
  toolName: string;
  bridgeTool: string | null;
  argumentsJson: string;
  argsHash: string;
  workspaceId: string;
  workspacePath: string;
  summary: string;
  risk: ToolRisk;
  files: { path: string; action: string; diff?: string; added?: number; removed?: number }[];
  command: string | null;
  createdAt: string;
  decidedAt: string | null;
  status: 'pending' | 'approved' | 'denied' | 'expired';
}

export interface Checkpoint {
  id: string;
  taskId: string;
  workspaceId: string;
  patchId: string | null;
  label: string;
  filesJson: string;
  createdAt: string;
}

export interface TurnCheckpointFile {
  path: string;
  existed: boolean;
  sha256: string | null;
}

export interface TurnCheckpoint {
  id: string;
  taskId: string;
  workspaceId: string;
  turnId: string;
  label: string;
  /** Index in the stored LLM message list where this turn's user prompt begins. */
  llmIndex: number;
  files: TurnCheckpointFile[];
  /** True when the snapshot hit the file-count cap and does not describe the whole tree. */
  truncated?: boolean;
  /** Commit hash in the isolated shadow Git repository, when Git was available. */
  shadowCommit?: string | null;
  createdAt: string;
}

export interface ShadowCheckpoint {
  id: string;
  conversationId: string;
  turnId: string;
  workspaceId: string;
  commitHash: string;
  createdAt: string;
}

export interface PickedElement {
  selector: string;
  tag: string;
  component: string | null;
  sourceFile: string | null;
  line: number | null;
  rect: { x: number; y: number; width: number; height: number };
  outerHtml: string;
}

export interface McpServerConfig {
  name: string;
  type: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpWorkspaceConfig {
  servers: McpServerConfig[];
  source: 'workspace' | 'global';
  hasWorkspaceConfig: boolean;
  configHash: string;
  needsTrust: boolean;
  trusted: boolean;
}

export interface SkillSummary {
  name: string;
  description: string;
  context: 'inline' | 'fork';
  allowedTools: string[];
  argumentHint: string;
  source: 'workspace' | 'user';
}

export interface PatchFile {
  path: string;
  action: 'create' | 'update' | 'delete';
  baseSha256: string | null;
  newSha256: string | null;
  oldContent: string;
  newContent: string;
  added: number;
  removed: number;
}

export interface PatchRecord {
  id: string;
  taskId: string;
  workspaceId: string;
  checkpointId: string | null;
  bridgePatchId: string | null;
  title: string;
  files: PatchFile[];
  source: 'agent' | 'user';
  status: 'proposed' | 'applied' | 'undone' | 'failed';
  stale: boolean;
  createdAt: string;
  appliedAt: string | null;
  undoneAt: string | null;
}

export interface TaskDetail {
  task: TaskSummary;
  messages: ChatMessage[];
  receipts: ToolReceipt[];
  approvals: ApprovalRequest[];
  patches: PatchRecord[];
  checkpoints: Checkpoint[];
  turnCheckpoints: TurnCheckpoint[];
  subagentRuns: SubagentRun[];
  plan: string[];
  verification: VerificationRecord | null;
}

export interface TaskSearchMatch {
  type: 'goal' | 'message' | 'approval' | 'receipt';
  text: string;
  at: string;
}

export interface TaskSearchResult {
  task: TaskSummary;
  matches: TaskSearchMatch[];
}

export interface TaskExport {
  filename: string;
  markdown: string;
}

export interface RewindResult {
  ok: boolean;
  message: string;
  files: { path: string; action: 'restored' | 'removed' | 'unchanged' | 'failed' }[];
  detail: TaskDetail | null;
  scope?: RewindScope;
}

export interface SendTaskInput {
  taskId?: string;
  workspaceId: string;
  goal: string;
  mode: TaskMode;
  agentMode?: AgentMode;
  attachments?: Attachment[];
}

export interface SendTaskResult {
  task: TaskSummary;
}

export interface BridgeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  approval: string;
}

export interface BridgeStatus {
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  workspaceId: string | null;
  workspacePath: string | null;
  protocolVersion: string | null;
  serverName: string | null;
  serverVersion: string | null;
  transport: string;
  toolCount: number;
  readOnly: boolean | null;
  codingMode: boolean | null;
  killSwitch: boolean | null;
  writeTools: string[];
  readOnlyTools: string[];
  elicitationSupported: boolean;
  sandbox: string | null;
  error: string | null;
  checkedAt: string;
}

export interface AppEvent {
  type:
    | 'task:update'
    | 'task:detail'
    | 'message:delta'
    | 'approval:new'
    | 'approval:resolved'
    | 'bridge:status'
    | 'preview:update'
    | 'file:changed'
    | 'changes:update'
    | 'toast'
    | 'health:update'
    | 'subagent:start'
    | 'subagent:step'
    | 'subagent:complete'
    | 'subagent:error'
    | 'subagent:cancel'
    | 'context:update'
    | 'capabilities:update';
  taskId?: string;
  workspaceId?: string;
  detail?: TaskDetail;
  task?: TaskSummary;
  messageId?: string;
  delta?: string;
  approval?: ApprovalRequest;
  approvalId?: string;
  approvalStatus?: ApprovalRequest['status'];
  status?: BridgeStatus;
  session?: PreviewSession;
  paths?: string[];
  level?: 'info' | 'success' | 'warning' | 'error';
  message?: string;
  sessionId?: string;
  exitCode?: number | null;
  connection?: ConnectionTest;
  conversationId?: string;
  turnId?: string;
  subagentRunId?: string;
  toolCallId?: string | null;
  subagentRole?: SubagentRole;
  subagentTask?: string;
  scope?: string[];
  startedAt?: string;
  stepNumber?: number;
  maxSteps?: number;
  actionSummary?: string;
  subagentStatus?: SubagentResultStatus;
  subagentRunStatus?: SubagentRunStatus;
  durationMs?: number;
  stepCount?: number;
  structuredResult?: SubagentStructuredResult;
  rawTokensUsed?: number;
  error?: string;
  capability?: ModelCapabilities;
  contextUsedTokens?: number;
  contextWindowTokens?: number;
  contextMaxOutputTokens?: number;
  contextIteration?: number;
}

export interface PreviewSession {
  id: string;
  workspaceId: string;
  kind: 'web' | 'native' | 'static';
  title: string;
  command: string;
  args: string[];
  cwd: string;
  url: string | null;
  port: number | null;
  pid: number | null;
  status: 'starting' | 'running' | 'stopped' | 'failed' | 'exited';
  exitCode: number | null;
  startedAt: string;
  stoppedAt: string | null;
  logTail: string;
  error: string | null;
  detectedFrom: string;
}

export interface TerminalSession {
  id: string;
  workspaceId: string;
  title: string;
  cwd: string;
  pid: number | null;
  createdAt: string;
  alive: boolean;
}

export interface MemoryEntry {
  id: string;
  workspaceId: string;
  kind: 'decision' | 'pattern' | 'command' | 'fix' | 'limitation' | 'rule' | 'note';
  title: string;
  content: string;
  provenance: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryProposal {
  id: string;
  workspaceId: string;
  taskId: string | null;
  kind: MemoryEntry['kind'];
  title: string;
  content: string;
  provenance: string;
  status: 'pending' | 'accepted' | 'dismissed';
  createdAt: string;
  decidedAt: string | null;
}

export interface McpToolState {
  name: string;
  description: string;
  server: string;
  readOnly: boolean;
  enabled: boolean;
}

export interface McpControl {
  config: McpWorkspaceConfig;
  tools: McpToolState[];
  disabled: string[];
}

export interface ToolchainInfo {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  operations: string[];
  verified: boolean;
  note: string;
}

export interface Bootstrap {
  settings: AppSettings;
  workspaces: Workspace[];
  activeWorkspace: Workspace | null;
  tasks: TaskSummary[];
  bridge: BridgeStatus;
  modelCapabilities: ModelCapabilities[];
  toolchains: ToolchainInfo[];
  appVersion: string;
  dataDir: string;
}

export interface MemoryInput {
  workspaceId: string;
  kind: MemoryEntry['kind'];
  title: string;
  content: string;
  provenance?: string;
}

export interface RollbackResult {
  ok: boolean;
  status: 'undone' | 'conflict' | 'failed';
  message: string;
  files: { path: string; action: 'restored' | 'removed' | 'conflict' | 'failed' }[];
}

export interface PreviewCommand {
  label: string;
  command: string;
  args: string[];
  kind: 'web' | 'native';
  url?: string;
  detectedFrom: string;
}

export interface SourceForgeApi {
  app: {
    bootstrap(): Promise<Bootstrap>;
    chooseDirectory(mode: 'open' | 'parent'): Promise<string | null>;
    chooseImage(): Promise<string | null>;
    createProject(input: { name: string; parentDir: string; template: ProjectTemplate }): Promise<Workspace>;
    openWorkspace(path: string): Promise<Workspace>;
    closeWorkspace(): Promise<void>;
    openPreviewWindow(url: string): Promise<boolean>;
    saveTextFile(defaultName: string, content: string): Promise<string | null>;
    windowControl(action: 'minimize' | 'maximize' | 'close'): void;
  };
  settings: {
    update(patch: Record<string, unknown>): Promise<AppSettings>;
  };
  providers: {
    status(kind: ProviderKind): Promise<ConnectionTest>;
    listModels(kind: ProviderKind): Promise<ProviderModels>;
    probeModel(kind: ProviderKind, model: string): Promise<ModelCapabilities>;
    getCapabilities(kind: ProviderKind, model: string): Promise<ModelCapabilities | null>;
  };
  bridge: {
    status(workspaceId?: string): Promise<BridgeStatus>;
    reconnect(workspaceId?: string): Promise<BridgeStatus>;
    tools(workspaceId?: string): Promise<BridgeTool[]>;
  };
  workspace: {
    tree(workspaceId: string): Promise<TreeEntry[]>;
    refresh(workspaceId: string): Promise<Workspace>;
    gitStatus(workspaceId: string): Promise<GitStatus>;
    gitDiff(workspaceId: string, path?: string): Promise<string>;
    gitLog(workspaceId: string): Promise<GitCommit[]>;
    gitBranches(workspaceId: string): Promise<GitBranches>;
    gitStage(workspaceId: string, paths: string[]): Promise<GitOperationResult>;
    gitUnstage(workspaceId: string, paths: string[]): Promise<GitOperationResult>;
    gitCommit(workspaceId: string, message: string): Promise<GitOperationResult>;
    gitDiscard(workspaceId: string, path: string): Promise<GitOperationResult>;
    gitCreateBranch(workspaceId: string, name: string): Promise<GitOperationResult>;
    gitCheckoutBranch(workspaceId: string, name: string): Promise<GitOperationResult>;
    verificationGate(workspaceId: string): Promise<VerificationGate>;
    previewCommands(workspaceId: string): Promise<PreviewCommand[]>;
    mcpConfig(workspaceId: string): Promise<McpWorkspaceConfig>;
    trustMcp(workspaceId: string): Promise<McpWorkspaceConfig>;
    mcpControl(workspaceId: string): Promise<McpControl>;
    setMcpToolEnabled(workspaceId: string, name: string, enabled: boolean): Promise<McpControl>;
    skills(workspaceId: string): Promise<SkillSummary[]>;
    approvalRules(workspaceId: string): Promise<ApprovalRules>;
    updateApprovalRules(workspaceId: string, patch: Partial<ApprovalRules>): Promise<ApprovalRules>;
  };
  files: {
    read(workspaceId: string, path: string): Promise<FileContent>;
    write(workspaceId: string, path: string, content: string, baseSha256: string | null): Promise<FileContent>;
    create(workspaceId: string, path: string, kind: 'file' | 'directory'): Promise<void>;
    rename(workspaceId: string, from: string, to: string): Promise<void>;
    remove(workspaceId: string, path: string): Promise<void>;
    search(workspaceId: string, query: string): Promise<SearchResult[]>;
    symbols(workspaceId: string, query: string): Promise<SymbolResult[]>;
    attach(workspaceId: string, path: string): Promise<Attachment>;
    locked(workspaceId: string): Promise<string[]>;
    setLocked(workspaceId: string, path: string, locked: boolean): Promise<string[]>;
  };
  tasks: {
    list(workspaceId?: string): Promise<TaskSummary[]>;
    get(taskId: string): Promise<TaskDetail>;
    send(input: SendTaskInput): Promise<SendTaskResult>;
    stop(taskId: string): Promise<void>;
    pause(taskId: string): Promise<void>;
    resume(taskId: string): Promise<void>;
    resolveApproval(input: { approvalId: string; decision: 'approve' | 'deny'; rememberForSession?: boolean }): Promise<void>;
    reconcile(taskId: string, action: 'continue' | 'cancel'): Promise<TaskDetail>;
    remove(taskId: string): Promise<void>;
    compact(taskId: string): Promise<TaskDetail>;
    setAgentMode(taskId: string, mode: AgentMode): Promise<TaskSummary>;
    rewind(taskId: string, turnId: string, scope?: RewindScope): Promise<RewindResult>;
    verify(taskId: string, operation?: string): Promise<TaskDetail>;
    search(workspaceId: string, query: string): Promise<TaskSearchResult[]>;
    export(taskId: string): Promise<TaskExport>;
  };
  changes: {
    list(workspaceId: string): Promise<PatchRecord[]>;
    rollback(patchId: string): Promise<RollbackResult>;
    applyHunks(input: { patchId: string; path: string; decisions: ('accept' | 'reject')[] }): Promise<PatchRecord>;
  };
  terminal: {
    create(input: { workspaceId: string; cwd?: string; title?: string }): Promise<TerminalSession>;
    write(sessionId: string, data: string): void;
    resize(sessionId: string, cols: number, rows: number): void;
    close(sessionId: string): Promise<void>;
    onData(listener: (event: { sessionId: string; data: string }) => void): () => void;
    onExit(listener: (event: { sessionId: string; exitCode: number | null }) => void): () => void;
  };
  runner: {
    start(workspaceId: string, commandIndex?: number): Promise<PreviewSession>;
    stop(workspaceId: string): Promise<void>;
    status(workspaceId: string): Promise<PreviewSession | null>;
  };
  memory: {
    list(workspaceId: string): Promise<MemoryEntry[]>;
    add(input: MemoryInput): Promise<MemoryEntry>;
    update(id: string, patch: { title?: string; content?: string; kind?: MemoryEntry['kind'] }): Promise<MemoryEntry>;
    remove(id: string): Promise<void>;
    listProposals(workspaceId: string): Promise<MemoryProposal[]>;
    acceptProposal(id: string): Promise<MemoryProposal>;
    dismissProposal(id: string): Promise<MemoryProposal>;
  };
  onEvent(listener: (event: AppEvent) => void): () => void;
}
