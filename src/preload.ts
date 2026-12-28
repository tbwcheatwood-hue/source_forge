import { contextBridge, ipcRenderer } from 'electron';
import type { AppEvent, SourceForgeApi } from './shared/contracts';

function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>;
}

const api: SourceForgeApi = {
  app: {
    bootstrap: () => invoke('app:bootstrap'),
    chooseDirectory: (mode) => invoke('app:chooseDirectory', mode),
    chooseImage: () => invoke('app:chooseImage'),
    createProject: (input) => invoke('app:createProject', input),
    openWorkspace: (path) => invoke('app:openWorkspace', path),
    closeWorkspace: () => invoke('app:closeWorkspace'),
    openPreviewWindow: (url) => invoke('app:openPreviewWindow', url),
    saveTextFile: (defaultName, content) => invoke('app:saveTextFile', defaultName, content),
    windowControl: (action) => ipcRenderer.send('app:windowControl', action),
  },
  settings: {
    update: (patch) => invoke('settings:update', patch),
  },
  providers: {
    status: (kind) => invoke('providers:status', kind),
    listModels: (kind) => invoke('providers:listModels', kind),
    probeModel: (kind, model) => invoke('providers:probeModel', kind, model),
    getCapabilities: (kind, model) => invoke('providers:getCapabilities', kind, model),
  },
  bridge: {
    status: (workspaceId) => invoke('bridge:status', workspaceId),
    reconnect: (workspaceId) => invoke('bridge:reconnect', workspaceId),
    tools: (workspaceId) => invoke('bridge:tools', workspaceId),
  },
  workspace: {
    tree: (workspaceId) => invoke('workspace:tree', workspaceId),
    refresh: (workspaceId) => invoke('workspace:refresh', workspaceId),
    gitStatus: (workspaceId) => invoke('workspace:gitStatus', workspaceId),
    gitDiff: (workspaceId, path) => invoke('workspace:gitDiff', workspaceId, path),
    gitLog: (workspaceId) => invoke('workspace:gitLog', workspaceId),
    gitBranches: (workspaceId) => invoke('workspace:gitBranches', workspaceId),
    gitStage: (workspaceId, paths) => invoke('workspace:gitStage', workspaceId, paths),
    gitUnstage: (workspaceId, paths) => invoke('workspace:gitUnstage', workspaceId, paths),
    gitCommit: (workspaceId, message) => invoke('workspace:gitCommit', workspaceId, message),
    gitDiscard: (workspaceId, path) => invoke('workspace:gitDiscard', workspaceId, path),
    gitCreateBranch: (workspaceId, name) => invoke('workspace:gitCreateBranch', workspaceId, name),
    gitCheckoutBranch: (workspaceId, name) => invoke('workspace:gitCheckoutBranch', workspaceId, name),
    verificationGate: (workspaceId) => invoke('workspace:verificationGate', workspaceId),
    previewCommands: (workspaceId) => invoke('workspace:previewCommands', workspaceId),
    mcpConfig: (workspaceId) => invoke('workspace:mcpConfig', workspaceId),
    trustMcp: (workspaceId) => invoke('workspace:trustMcp', workspaceId),
    mcpControl: (workspaceId) => invoke('workspace:mcpControl', workspaceId),
    setMcpToolEnabled: (workspaceId, name, enabled) => invoke('workspace:setMcpToolEnabled', workspaceId, name, enabled),
    skills: (workspaceId) => invoke('workspace:skills', workspaceId),
    approvalRules: (workspaceId) => invoke('workspace:approvalRules', workspaceId),
    updateApprovalRules: (workspaceId, patch) => invoke('workspace:updateApprovalRules', workspaceId, patch),
  },
  files: {
    read: (workspaceId, path) => invoke('files:read', workspaceId, path),
    write: (workspaceId, path, content, baseSha256) => invoke('files:write', workspaceId, path, content, baseSha256),
    create: (workspaceId, path, kind) => invoke('files:create', workspaceId, path, kind),
    rename: (workspaceId, from, to) => invoke('files:rename', workspaceId, from, to),
    remove: (workspaceId, path) => invoke('files:remove', workspaceId, path),
    search: (workspaceId, query) => invoke('files:search', workspaceId, query),
    symbols: (workspaceId, query) => invoke('files:symbols', workspaceId, query),
    attach: (workspaceId, path) => invoke('files:attach', workspaceId, path),
    locked: (workspaceId) => invoke('files:locked', workspaceId),
    setLocked: (workspaceId, path, locked) => invoke('files:setLocked', workspaceId, path, locked),
  },
  tasks: {
    list: (workspaceId) => invoke('tasks:list', workspaceId),
    get: (taskId) => invoke('tasks:get', taskId),
    send: (input) => invoke('tasks:send', input),
    stop: (taskId) => invoke('tasks:stop', taskId),
    pause: (taskId) => invoke('tasks:pause', taskId),
    resume: (taskId) => invoke('tasks:resume', taskId),
    resolveApproval: (input) => invoke('tasks:resolveApproval', input),
    reconcile: (taskId, action) => invoke('tasks:reconcile', taskId, action),
    remove: (taskId) => invoke('tasks:remove', taskId),
    compact: (taskId) => invoke('tasks:compact', taskId),
    setAgentMode: (taskId, mode) => invoke('tasks:setAgentMode', taskId, mode),
    rewind: (taskId, turnId, scope) => invoke('tasks:rewind', taskId, turnId, scope),
    verify: (taskId, operation) => invoke('tasks:verify', taskId, operation),
    search: (workspaceId, query) => invoke('tasks:search', workspaceId, query),
    export: (taskId) => invoke('tasks:export', taskId),
  },
  changes: {
    list: (workspaceId) => invoke('changes:list', workspaceId),
    rollback: (patchId) => invoke('changes:rollback', patchId),
    applyHunks: (input) => invoke('changes:applyHunks', input),
  },
  terminal: {
    create: (input) => invoke('terminal:create', input),
    write: (sessionId, data) => ipcRenderer.send('terminal:write', sessionId, data),
    resize: (sessionId, cols, rows) => ipcRenderer.send('terminal:resize', sessionId, cols, rows),
    close: (sessionId) => invoke('terminal:close', sessionId),
    onData: (listener) => {
      const wrapped = (_event: unknown, payload: { sessionId: string; data: string }) => listener(payload);
      ipcRenderer.on('terminal:data', wrapped);
      return () => ipcRenderer.removeListener('terminal:data', wrapped);
    },
    onExit: (listener) => {
      const wrapped = (_event: unknown, payload: { sessionId: string; exitCode: number | null }) => listener(payload);
      ipcRenderer.on('terminal:exit', wrapped);
      return () => ipcRenderer.removeListener('terminal:exit', wrapped);
    },
  },
  runner: {
    start: (workspaceId, commandIndex) => invoke('runner:start', workspaceId, commandIndex),
    stop: (workspaceId) => invoke('runner:stop', workspaceId),
    status: (workspaceId) => invoke('runner:status', workspaceId),
  },
  memory: {
    list: (workspaceId) => invoke('memory:list', workspaceId),
    add: (input) => invoke('memory:add', input),
    update: (id, patch) => invoke('memory:update', id, patch),
    remove: (id) => invoke('memory:remove', id),
    listProposals: (workspaceId) => invoke('memory:listProposals', workspaceId),
    acceptProposal: (id) => invoke('memory:acceptProposal', id),
    dismissProposal: (id) => invoke('memory:dismissProposal', id),
  },
  onEvent: (listener) => {
    const wrapped = (_event: unknown, payload: AppEvent) => listener(payload);
    ipcRenderer.on('app:event', wrapped);
    return () => ipcRenderer.removeListener('app:event', wrapped);
  },
};

contextBridge.exposeInMainWorld('sourceForge', api);
