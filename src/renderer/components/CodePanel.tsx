import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Editor, { loader, type OnMount } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';
import {
  AlertTriangle, ChevronRight, Code2, FileCode2, FileText, FolderOpen, LoaderCircle, Lock, LockOpen, PanelRightOpen, RefreshCw, Save, Search, X,
} from 'lucide-react';
import type { Controller } from '../state/useController';
import { usePreviewSession } from '../state/liveStore';
import { basename, languageForPath } from '../lib';

(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    if (label === 'json') return new jsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
    if (label === 'typescript' || label === 'javascript') return new tsWorker();
    return new editorWorker();
  },
};
loader.config({ monaco });

monaco.editor.defineTheme('source-forge-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '64748b', fontStyle: 'italic' },
    { token: 'keyword', foreground: '7db4ff' },
    { token: 'string', foreground: '9be2b0' },
    { token: 'number', foreground: 'f5c27a' },
    { token: 'type.identifier', foreground: '8fd8e8' },
    { token: 'tag', foreground: '7db4ff' },
    { token: 'attribute.name', foreground: 'c4b5fd' },
  ],
  colors: {
    'editor.background': '#0b1320',
    'editor.foreground': '#dbe6f5',
    'editorLineNumber.foreground': '#3f5474',
    'editorLineNumber.activeForeground': '#93b4e5',
    'editor.selectionBackground': '#1e3a5f',
    'editor.inactiveSelectionBackground': '#172b47',
    'editor.lineHighlightBackground': '#101c30',
    'editorCursor.foreground': '#60a5fa',
    'editorIndentGuide.background1': '#1a2940',
    'editorIndentGuide.activeBackground1': '#2d466b',
    'editorGutter.background': '#0b1320',
    'scrollbarSlider.background': '#24364f88',
    'scrollbarSlider.hoverBackground': '#33507a',
  },
});
monaco.editor.defineTheme('source-forge-light', {
  base: 'vs',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '7a879a', fontStyle: 'italic' },
    { token: 'keyword', foreground: '1d4ed8' },
    { token: 'string', foreground: '047857' },
  ],
  colors: {
    'editor.background': '#ffffff',
    'editor.foreground': '#172033',
    'editorLineNumber.foreground': '#9aa8bc',
    'editorLineNumber.activeForeground': '#334155',
    'editor.lineHighlightBackground': '#f3f7fd',
    'editorCursor.foreground': '#2563eb',
    'editorIndentGuide.background1': '#e5ebf4',
  },
});
const tsCompiler: monaco.languages.typescript.CompilerOptions = {
  target: monaco.languages.typescript.ScriptTarget.ES2020,
  module: monaco.languages.typescript.ModuleKind.ESNext,
  moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
  jsx: monaco.languages.typescript.JsxEmit.ReactJSX,
  allowNonTsExtensions: true,
  allowJs: true,
  checkJs: false,
  esModuleInterop: true,
  skipLibCheck: true,
  noEmit: true,
};
monaco.languages.typescript.typescriptDefaults.setCompilerOptions(tsCompiler);
monaco.languages.typescript.javascriptDefaults.setCompilerOptions(tsCompiler);
monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false });
monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false });
monaco.languages.json.jsonDefaults.setDiagnosticsOptions({ validate: true, allowComments: true });

const WebviewTag = 'webview' as unknown as React.ElementType;

export function CodePanel({ ctrl, active, theme }: { ctrl: Controller; active: boolean; theme: 'dark' | 'light' | 'system' }) {
  const { openTabs, activeFile, pendingReveal, workspace, tree, lockedFiles } = ctrl;
  const preview = usePreviewSession(workspace?.id ?? null);
  const { saveFile, closeTab, updateBuffer, openFile, reloadTab, toggleLock } = ctrl.actions;
  const { setActiveFile, setPendingReveal } = ctrl.setters;
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [diagnostics, setDiagnostics] = useState(0);
  const [split, setSplit] = useState(false);
  const saveRef = useRef<() => void>(() => undefined);
  const activeTab = openTabs.find((t) => t.path === activeFile) ?? null;
  saveRef.current = () => { if (activeTab?.dirty) void saveFile(activeTab.path); };

  const updateDiagnostics = useCallback(() => {
    try {
      const markers = monaco.editor.getModelMarkers({});
      const fileSet = new Set(ctrl.openTabs.map((t) => t.path));
      setDiagnostics(markers.filter((m) => m.severity >= 4 && (fileSet.size === 0 || Array.from(fileSet).some((p) => m.resource.path.endsWith(`/${p}`) || m.resource.path === `/${p}`))).length);
    } catch {
      setDiagnostics(0);
    }
  }, [ctrl.openTabs]);

  useEffect(() => {
    updateDiagnostics();
    const sub = monaco.editor.onDidChangeMarkers(() => updateDiagnostics());
    return () => sub.dispose();
  }, [updateDiagnostics]);

  useEffect(() => {
    setSplit(false);
  }, [workspace?.id]);

  useEffect(() => {
    if (!pendingReveal || !active) return;
    if (pendingReveal.path !== activeFile) return;
    const editor = editorRef.current;
    if (!editor) return;
    const line = Math.max(1, pendingReveal.line);
    window.setTimeout(() => {
      try {
        editor.revealLineInCenter(line);
        editor.setPosition({ lineNumber: line, column: 1 });
        editor.focus();
      } catch {
        /* model is still mounting */
      }
      setPendingReveal(null);
    }, 40);
  }, [pendingReveal, activeFile, active, setPendingReveal]);

  const onMount: OnMount = (editor) => {
    editorRef.current = editor;
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current());
    editor.onDidChangeCursorPosition((e) => setCursor({ line: e.position.lineNumber, column: e.position.column }));
    if (pendingReveal && pendingReveal.path === activeFile) {
      const line = Math.max(1, pendingReveal.line);
      window.setTimeout(() => {
        editor.revealLineInCenter(line);
        editor.setPosition({ lineNumber: line, column: 1 });
        editor.focus();
        setPendingReveal(null);
      }, 80);
    }
  };

  const runAction = (actionId: string) => {
    try {
      editorRef.current?.getAction(actionId)?.run();
    } catch {
      /* action is not available for this language */
    }
  };

  const quickFiles = useMemo(() => tree.filter((t) => t.type === 'file').slice(0, 12), [tree]);
  const splitAvailable = Boolean(preview && preview.kind === 'web' && preview.status === 'running' && preview.url);
  const language = activeTab ? languageForPath(activeTab.path) : '';

  return (
    <div className="code-wrap">
      <div className="editor-tabs">
        <div className="editor-tabs-scroll">
          {openTabs.map((t) => (
            <div key={t.path} className={`editor-tab ${t.path === activeFile ? 'active' : ''}`}>
              <button type="button" className="editor-tab-main" onClick={() => setActiveFile(t.path)} title={t.path}>
                {languageForPath(t.path) === 'typescript' || languageForPath(t.path) === 'javascript' || languageForPath(t.path) === 'python' ? <FileCode2 size={14} className="ficon ts" /> : <FileText size={14} className="ficon" />}
                <span>{basename(t.path)}</span>
                {t.dirty && <span className="dirty-dot" title="Unsaved changes" />}
              </button>
              <button type="button" className="editor-tab-close" onClick={() => closeTab(t.path)} title={`Close ${basename(t.path)}`}><X size={13} /></button>
            </div>
          ))}
          {openTabs.length === 0 && <span className="editor-tabs-empty">No open files</span>}
        </div>
        <div className="editor-actions">
          <button type="button" className="icon-btn small" onClick={() => runAction('actions.find')} disabled={!activeTab} title="Find (Ctrl+F)"><Search size={15} /></button>
          <button type="button" className="icon-btn small" onClick={() => runAction('editor.action.revealDefinition')} disabled={!activeTab} title="Go to definition (F12)"><ChevronRight size={16} /></button>
          <button type="button" className="icon-btn small" onClick={() => runAction('editor.action.startFindReplaceAction')} disabled={!activeTab} title="Replace (Ctrl+H)"><RefreshCw size={14} /></button>
          <button type="button" className="icon-btn small" onClick={() => void saveFile()} disabled={!activeTab?.dirty} title="Save (Ctrl+S)"><Save size={15} /></button>
          <button
            type="button"
            className={`icon-btn small ${activeTab && lockedFiles.includes(activeTab.path) ? 'active' : ''}`}
            onClick={() => activeTab && void toggleLock(activeTab.path)}
            disabled={!activeTab}
            title={activeTab ? (lockedFiles.includes(activeTab.path) ? 'Locked: agent edits are blocked. Click to unlock.' : 'Lock this file against agent edits') : 'Open a file to lock it'}
            aria-label={activeTab && lockedFiles.includes(activeTab.path) ? 'Unlock file' : 'Lock file'}
          >{activeTab && lockedFiles.includes(activeTab.path) ? <Lock size={14} /> : <LockOpen size={14} />}</button>
          <button type="button" className={`icon-btn small ${split ? 'active' : ''}`} onClick={() => setSplit((v) => !v)} disabled={!splitAvailable} title={splitAvailable ? 'Toggle live preview beside the code' : 'Run a web preview to use split view'}><PanelRightOpen size={16} /></button>
        </div>
      </div>

      {activeTab?.externalChange && (
        <div className="editor-banner amber">
          <AlertTriangle size={14} />
          <span>{activeTab.path} changed on disk and your buffer has unsaved edits. Saving will be refused until you reload.</span>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => void reloadTab(activeTab.path)}><RefreshCw size={13} /> Reload from disk</button>
        </div>
      )}

      <div className="code-body">
        {activeTab ? (
          <>
            <div className="editor-host">
              <Editor
                path={activeTab.path}
                language={language}
                value={activeTab.content}
                theme={theme === 'dark' ? 'source-forge-dark' : 'source-forge-light'}
                onMount={onMount}
                onChange={(value) => updateBuffer(activeTab.path, value ?? '')}
                loading={<div className="editor-loading"><LoaderCircle size={18} className="spin" /> Loading editor…</div>}
                options={{
                  automaticLayout: true, fontSize: 13.5, fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace", fontLigatures: true,
                  minimap: { enabled: false }, scrollBeyondLastLine: false, smoothScrolling: true, cursorBlinking: 'smooth', padding: { top: 14, bottom: 24 },
                  lineHeight: 21.5, renderLineHighlight: 'all', tabSize: 2, wordWrap: 'off', bracketPairColorization: { enabled: true },
                  guides: { indentation: true, bracketPairs: true }, scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
                  stickyScroll: { enabled: true }, fixedOverflowWidgets: true, contextmenu: true, quickSuggestions: { other: true, comments: false, strings: false },
                  suggestOnTriggerCharacters: true, parameterHints: { enabled: true }, mouseWheelZoom: false, dragAndDrop: false, ariaLabel: `Code editor: ${activeTab.path}`,
                }}
              />
            </div>
            {split && splitAvailable && preview?.url && (
              <div className="split-preview">
                <div className="split-preview-head">
                  <span><PanelRightOpen size={14} /> Live preview</span>
                  <span className="browser-url compact">{preview.url}</span>
                </div>
                <WebviewTag key={`${preview.id}:${preview.url}:split`} className="preview-webview" src={preview.url} partition={`source-forge-preview-split-${preview.id}`} />
              </div>
            )}
          </>
        ) : (
          <div className="code-empty">
            <div className="empty-illustration"><Code2 size={30} /></div>
            <h2>Open a file to start coding</h2>
            <p>Double-click files in the Workspace tree, or pick one below. Edits you type here are your own changes; the agent's file changes always require your approval.</p>
            {quickFiles.length > 0 ? (
              <div className="quick-open-list">
                {quickFiles.map((f) => (
                  <button key={f.path} type="button" className="quick-open-row" onClick={() => void openFile(f.path)}>
                    <FileCode2 size={14} className="ficon ts" />
                    <span className="quick-file">{basename(f.path)}</span>
                    <span className="quick-path">{f.path}</span>
                    <ChevronRight size={14} />
                  </button>
                ))}
              </div>
            ) : (
              <button type="button" className="btn btn-secondary" onClick={() => void ctrl.actions.openProject()}><FolderOpen size={15} /> Open a project</button>
            )}
          </div>
        )}
      </div>

      <div className="editor-status">
        <div className="editor-status-left">
          <span className="lang-tag">{language || 'No file'}</span>
          {activeTab && <span>Ln {cursor.line}, Col {cursor.column}</span>}
          {activeTab && <span className="mono muted">{activeTab.baseSha ? `sha256 ${activeTab.baseSha.slice(0, 10)}` : 'new file'}</span>}
          {activeTab?.dirty && <span className="unsaved-tag">Unsaved</span>}
          {activeTab && lockedFiles.includes(activeTab.path) && <span className="mini-tag locked"><Lock size={10} /> Locked</span>}
        </div>
        <div className="editor-status-right">
          <span className={`diag-chip ${diagnostics > 0 ? 'has' : ''}`} title="Diagnostics reported by the built-in TypeScript/JavaScript/JSON language services. Python and Rust show syntax highlighting only.">
            {diagnostics} diagnostic{diagnostics === 1 ? '' : 's'}
          </span>
        </div>
      </div>
    </div>
  );
}
