import type { AppSettings } from '../../shared/contracts';
import type { LlmTool } from '../providers';
import { ALLOWED_OPERATIONS, sharedToolDef } from './context';
import { runSubagentToolDef } from './subagents';

/**
 * Full Build tool catalog. Used both for advertising tools to the model and for
 * probe compatibility tests, so the probed schemas are exactly the schemas Build sends.
 */
export function buildToolCatalog(settings: AppSettings, options: { subagents?: boolean } = {}): LlmTool[] {
  const defs: LlmTool[] = ['list_files', 'read_file', 'search_text'].map((name) => sharedToolDef(name));
  const subagentsOn = options.subagents ?? settings.subagents?.enabled === true;
  if (subagentsOn) defs.push(runSubagentToolDef());
  defs.push({
    type: 'function',
    function: {
      name: 'update_plan',
      description: 'Record a short checklist for the current task. This only updates the task plan shown to the operator; it changes no project files.',
      parameters: { type: 'object', properties: { steps: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, description: 'Short, concrete steps.' } }, required: ['steps'], additionalProperties: false },
    },
  });
  defs.push({
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Propose replacing a project file with complete new content. The operator must approve the exact diff before the Bridge applies it. Read the file first. Do not use for secrets, lockfiles, dependency folders or files over 1 MiB.',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Project-relative file path.' }, content: { type: 'string', description: 'Complete new file content.' }, summary: { type: 'string', description: 'One short sentence describing the change.' } }, required: ['path', 'content'], additionalProperties: false },
    },
  });
  defs.push({
    type: 'function',
    function: {
      name: 'search_replace',
      description: 'Edit a project file by replacing exact unique text anchors. Prefer this over write_file for surgical edits. Provide edits with old_str (exact current text) and new_str. Each old_str must match exactly one location. Writes are atomic and keep line endings.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Project-relative file path.' },
          edits: {
            type: 'array', minItems: 1, maxItems: 12,
            items: { type: 'object', properties: { old_str: { type: 'string', description: 'Exact unique existing text including surrounding context.' }, new_str: { type: 'string', description: 'Replacement text.' } }, required: ['old_str', 'new_str'], additionalProperties: false },
            description: 'Ordered edits. Each old_str must be unique in the current file.',
          },
          summary: { type: 'string', description: 'One short sentence describing the change.' },
        },
        required: ['path', 'edits'], additionalProperties: false,
      },
    },
  });
  defs.push({
    type: 'function',
    function: {
      name: 'search_tools',
      description: 'Search the local index of connected MCP server tools and activate matching schemas for this task. Use this instead of guessing external tool names.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'What the tool should do.' }, limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum matches (default 5).' } }, required: ['query'], additionalProperties: false },
    },
  });
  defs.push({
    type: 'function',
    function: {
      name: 'load_skill',
      description: 'Load the full instructions for a workspace or user skill listed in Available skills. Read-only.',
      parameters: { type: 'object', properties: { name: { type: 'string', description: 'Skill name from the catalog.' } }, required: ['name'], additionalProperties: false },
    },
  });
  const ops = settings.bridge.allowedOperations.filter((o) => ALLOWED_OPERATIONS.has(o));
  defs.push({
    type: 'function',
    function: {
      name: 'run_check',
      description: `Run one accepted project check through the Bridge (after operator approval) and return its real exit code, output and diagnostics. ${ops.length ? `Allowed operations: ${ops.join(', ')}.` : 'No check operations are currently allowed by the operator.'}`,
      parameters: { type: 'object', properties: { operation: { type: 'string', enum: ops.length ? ops : ['test'], description: 'Project check to run.' } }, required: ['operation'], additionalProperties: false },
    },
  });
  return defs;
}
