import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, normalize } from 'node:path';
import type { SkillSummary, Workspace } from '../shared/contracts';
import { isInside } from './util';

export interface Skill extends SkillSummary {
  /** Absolute path of the SKILL.md file. */
  path: string;
  /** Absolute skill folder (the parent directory of SKILL.md). */
  dir: string;
  /** Full Markdown body without frontmatter. */
  body: string;
  /** Raw frontmatter text. */
  frontmatter: string;
}

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  context?: 'inline' | 'fork';
  allowedTools?: string[];
  argumentHint?: string;
}

function unquote(raw: string): string {
  const v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return v;
}

/** Parse flat YAML frontmatter (key: value, inline lists and comma lists). */
export function parseSkillFrontmatter(text: string): { frontmatter: string; body: string; data: SkillFrontmatter } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { frontmatter: '', body: text.trim(), data: {} };
  const frontmatter = match[1];
  const body = text.slice(match[0].length).trim();
  const raw: Record<string, string> = {};
  let lastKey = '';
  for (const line of frontmatter.split(/\r?\n/)) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (m) {
      lastKey = m[1].toLowerCase();
      raw[lastKey] = m[2].trim();
      continue;
    }
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (item && lastKey) raw[lastKey] = raw[lastKey] ? `${raw[lastKey]},${unquote(item[1])}` : unquote(item[1]);
  }
  const list = (value: string | undefined): string[] => {
    if (!value) return [];
    let v = value.trim();
    if (v.startsWith('[') && v.endsWith(']')) v = v.slice(1, -1);
    return v.split(',').map((s) => unquote(s)).filter(Boolean);
  };
  const contextRaw = unquote(raw.context ?? 'inline').toLowerCase();
  const data: SkillFrontmatter = {
    name: raw.name !== undefined ? unquote(raw.name) : undefined,
    description: raw.description !== undefined ? unquote(raw.description) : undefined,
    context: contextRaw === 'fork' ? 'fork' : 'inline',
    allowedTools: list(raw['allowed-tools'] ?? raw.allowed_tools),
    argumentHint: raw['argument-hint'] !== undefined ? unquote(raw['argument-hint']) : '',
  };
  return { frontmatter, body, data };
}

/** Discover and validate SKILL.md folders from workspace and user home. */
export function discoverSkills(workspace: Pick<Workspace, 'path'> | null, home = homedir()): Skill[] {
  const roots: { dir: string; source: 'workspace' | 'user' }[] = [];
  if (workspace) {
    roots.push({ dir: join(workspace.path, '.agents', 'skills'), source: 'workspace' });
    roots.push({ dir: join(workspace.path, '.sourceforge', 'skills'), source: 'workspace' });
  }
  roots.push({ dir: join(home, '.sourceforge', 'skills'), source: 'user' });
  const byName = new Map<string, Skill>();
  for (const root of roots) {
    if (!existsSync(root.dir)) continue;
    let dirs: string[] = [];
    try {
      dirs = readdirSync(root.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }
    for (const dirName of dirs) {
      const skillPath = join(root.dir, dirName, 'SKILL.md');
      if (!existsSync(skillPath)) continue;
      try {
        if (!statSync(skillPath).isFile()) continue;
        const text = readFileSync(skillPath, 'utf8');
        const { frontmatter, body, data } = parseSkillFrontmatter(text);
        // The standard requires frontmatter name to match the parent folder name.
        if (!data.name || data.name !== dirName) continue;
        if (!data.description) continue;
        if (byName.has(data.name)) continue; // workspace skills take precedence over user skills
        byName.set(data.name, {
          name: data.name,
          description: data.description,
          context: data.context === 'fork' ? 'fork' : 'inline',
          allowedTools: data.allowedTools ?? [],
          argumentHint: data.argumentHint ?? '',
          source: root.source,
          path: skillPath,
          dir: join(root.dir, dirName),
          body,
          frontmatter,
        });
      } catch {
        /* skip unreadable or invalid skills */
      }
    }
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function summaryOfSkill(skill: Skill): SkillSummary {
  return {
    name: skill.name, description: skill.description, context: skill.context,
    allowedTools: skill.allowedTools, argumentHint: skill.argumentHint, source: skill.source,
  };
}

/** Tiny deterministic catalog injected into the static prefix. */
export function buildSkillCatalog(skills: Skill[]): string {
  if (!skills.length) return '';
  const lines = skills.map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, ' ').slice(0, 160)}${s.context === 'fork' ? ' [fork]' : ''}`);
  return `Available skills (load full instructions with load_skill(name) or /name):\n${lines.join('\n')}`;
}

/** Load a skill body and any referenced files under references/ or scripts/ on demand. */
export function loadSkillContent(skill: Skill, maxChars = 24_000): string {
  const parts: string[] = [`# Skill: ${skill.name}\n\n${skill.body}`];
  const refs = new Set<string>();
  for (const m of skill.body.matchAll(/(?:references|scripts)\/[A-Za-z0-9._/-]+/g)) refs.add(m[0].replace(/[.,;:)]+$/, ''));
  let budget = maxChars - parts[0].length;
  for (const rel of Array.from(refs).sort()) {
    const abs = normalize(join(skill.dir, rel));
    if (!isInside(normalize(skill.dir), abs)) continue;
    if (!existsSync(abs)) continue;
    try {
      if (!statSync(abs).isFile()) continue;
      const content = readFileSync(abs, 'utf8').slice(0, 8000);
      const block = `\n\n--- ${rel} ---\n${content}`;
      if (budget - block.length < 0) break;
      parts.push(block);
      budget -= block.length;
    } catch {
      /* skip unreadable referenced file */
    }
  }
  return parts.join('');
}

/** Load repo-root AGENTS.md when present. */
export function loadAgentsMd(workspace: Pick<Workspace, 'path'> | null): string | null {
  if (!workspace) return null;
  const file = join(workspace.path, 'AGENTS.md');
  if (!existsSync(file)) return null;
  try {
    if (!statSync(file).isFile()) return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Parse a `/skill-name` trigger from a prompt. Returns the skill name or null. */
export function parseSkillTrigger(goal: string, skills: Pick<Skill, 'name'>[]): string | null {
  const m = /^\/([A-Za-z][A-Za-z0-9_-]*)\b/.exec(goal.trim());
  if (!m) return null;
  return skills.some((s) => s.name === m[1]) ? m[1] : null;
}
