import type { PickedElement } from './contracts';

/** Only loopback preview origins may use the element picker. */
export function isAllowedPreviewPickerUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

const MAX_HTML_CHARS = 1024;

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function finite(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

/** Validate and clamp a raw element-pick payload from the preview page. */
export function sanitizePickedElement(raw: unknown): PickedElement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const selector = cleanText(obj.selector, 400);
  const tag = cleanText(obj.tag, 40).toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!selector || !tag) return null;
  const rectRaw = obj.rect && typeof obj.rect === 'object' && !Array.isArray(obj.rect) ? (obj.rect as Record<string, unknown>) : {};
  const component = cleanText(obj.component, 80) || null;
  const sourceFile = cleanText(obj.sourceFile, 200) || null;
  const lineRaw = Number(obj.line);
  const outerHtml = cleanText(obj.outerHTML ?? obj.outerHtml, MAX_HTML_CHARS);
  return {
    selector,
    tag,
    component,
    sourceFile,
    line: Number.isFinite(lineRaw) && lineRaw > 0 ? Math.round(lineRaw) : null,
    rect: {
      x: finite(rectRaw.x),
      y: finite(rectRaw.y),
      width: Math.max(0, finite(rectRaw.width)),
      height: Math.max(0, finite(rectRaw.height)),
    },
    outerHtml: outerHtml.slice(0, MAX_HTML_CHARS),
  };
}

/** Compact prompt grounding for a picked element. */
export function formatPickedElementContext(pick: PickedElement): string {
  const lines = [
    '<picked-element>',
    `Tag: <${pick.tag}>`,
    `Selector: ${pick.selector}`,
  ];
  if (pick.component) lines.push(`Component: ${pick.component}${pick.sourceFile ? ` (${pick.sourceFile}${pick.line ? `:${pick.line}` : ''})` : ''}`);
  else if (pick.sourceFile) lines.push(`Source: ${pick.sourceFile}${pick.line ? `:${pick.line}` : ''}`);
  lines.push(`Box: ${pick.rect.width}x${pick.rect.height} at (${pick.rect.x}, ${pick.rect.y})`);
  if (pick.outerHtml) lines.push(`HTML: ${pick.outerHtml}`);
  lines.push('</picked-element>');
  return lines.join('\n');
}

/** Self-cleaning inspection script injected into a loopback preview webview. */
export function buildPickerScript(): string {
  return `(() => {
  if (window.__sfPickerActive) window.__sfPickerCleanup && window.__sfPickerCleanup();
  window.__sfPickerActive = true;
  const overlay = document.createElement('div');
  overlay.setAttribute('data-sf-picker', 'overlay');
  overlay.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #60a5fa;background:rgba(96,165,250,0.12);box-sizing:border-box;transition:all 40ms linear;';
  const tip = document.createElement('div');
  tip.setAttribute('data-sf-picker', 'tip');
  tip.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;background:#0b1220;color:#e6eefc;font:12px ui-monospace,monospace;padding:2px 6px;border-radius:4px;white-space:nowrap;box-shadow:0 2px 10px rgba(0,0,0,.35);';
  let hovered = null;
  const cleanup = () => {
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKey, true);
    overlay.remove(); tip.remove();
    window.__sfPickerActive = false;
    window.__sfPickerCleanup = null;
  };
  window.__sfPickerCleanup = cleanup;
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; };
  const selectorFor = (el) => {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement && parts.length < 8) {
      let part = node.tagName.toLowerCase();
      if (node.id) { part = '#' + CSS.escape(node.id); parts.unshift(part); break; }
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      const cls = typeof node.className === 'string' ? node.className.split(/\\s+/).filter(Boolean).slice(0, 2) : [];
      if (cls.length) part += '.' + cls.map((c) => CSS.escape(c)).join('.');
      parts.unshift(part);
      if (parts.length >= 2 && node !== el) break;
      node = parent;
    }
    return parts.join(' > ');
  };
  const componentFor = (el) => {
    try {
      const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
      if (key) {
        let fiber = el[key];
        for (let depth = 0; fiber && depth < 40; depth += 1) {
          const type = fiber.type || fiber.elementType;
          const name = typeof type === 'function' ? (type.displayName || type.name) : (type && typeof type === 'object' ? (type.displayName || type.name) : null);
          const src = fiber._debugSource || (fiber.memoizedProps && fiber.memoizedProps.__source);
          if (name && /^[A-Z]/.test(name)) return { component: name, sourceFile: src && src.fileName ? String(src.fileName) : null, line: src && src.lineNumber ? Number(src.lineNumber) : null };
          fiber = fiber.return;
        }
      }
      const vue = el.__vueParentComponent;
      if (vue && vue.type) return { component: vue.type.__name || vue.type.name || null, sourceFile: vue.type.__file || null, line: null };
    } catch (_) {}
    return { component: null, sourceFile: null, line: null };
  };
  const describe = (el) => {
    const r = rectOf(el);
    const comp = componentFor(el);
    return {
      selector: selectorFor(el),
      tag: el.tagName.toLowerCase(),
      component: comp.component,
      sourceFile: comp.sourceFile,
      line: comp.line,
      rect: r,
      outerHTML: String(el.outerHTML || '').slice(0, 1024),
    };
  };
  const onMove = (e) => {
    const el = e.target;
    if (!(el instanceof Element) || el === overlay || el === tip || el.hasAttribute('data-sf-picker')) return;
    hovered = el;
    const r = el.getBoundingClientRect();
    overlay.style.left = r.left + 'px'; overlay.style.top = r.top + 'px';
    overlay.style.width = r.width + 'px'; overlay.style.height = r.height + 'px';
    tip.style.left = Math.max(4, Math.min(window.innerWidth - 180, r.left)) + 'px';
    tip.style.top = Math.max(4, r.top - 24) + 'px';
    tip.textContent = el.tagName.toLowerCase() + ' ' + Math.round(r.width) + 'x' + Math.round(r.height);
  };
  const onKey = (e) => { if (e.key === 'Escape') { cleanup(); window.__sfPickerResult && window.__sfPickerResult(null); } };
  const onClick = (e) => {
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    const targetEl = e.target instanceof Element && !e.target.hasAttribute('data-sf-picker') ? e.target : null;
    const el = targetEl || hovered;
    const payload = el ? describe(el) : null;
    cleanup();
    window.__sfPickerResult && window.__sfPickerResult(payload);
  };
  document.documentElement.appendChild(overlay);
  document.documentElement.appendChild(tip);
  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKey, true);
})();`;
}
