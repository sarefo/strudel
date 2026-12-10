#!/usr/bin/env node
/**
 * Extracts official Strudel JSDoc documentation (@name, @param, @synonyms, @alias, @example)
 * from installed node_modules/@strudel/* packages into data/strudel-docs.json
 * for Live Studio's autocomplete & hover help popups.
 */
import { readdirSync, readFileSync, writeFileSync, statSync } from 'fs';
import { join } from 'path';

const roots = [
  'node_modules/@strudel/core',
  'node_modules/@strudel/mini',
  'node_modules/@strudel/tonal',
  'node_modules/@strudel/draw',
];

const docs = {};
const aliases = {};

function cleanLine(line) {
  return line.replace(/^\s*\*?\s?/, '').trimEnd();
}

function parseJSDoc(raw) {
  const lines = raw.split(/\r?\n/).map(cleanLine);
  let name = null;
  const descLines = [];
  const params = [];
  const syns = [];
  const examples = [];

  let mode = 'desc';
  let curExample = [];

  const flushExample = () => {
    const txt = curExample.join('\n').trim();
    if (txt) examples.push(txt);
    curExample = [];
  };

  for (const line of lines) {
    if (line.startsWith('@')) {
      if (mode === 'example') flushExample();
      const tagMatch = line.match(/^@(\w+)\s*(.*)$/);
      if (!tagMatch) continue;
      const [, tag, rest] = tagMatch;
      if (tag === 'name') {
        name = rest.trim().split(/\s+/)[0];
        mode = 'tag';
      } else if (tag === 'alias' || tag === 'synonyms' || tag === 'synonym') {
        for (const s of rest.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean)) {
          syns.push(s);
        }
        mode = 'tag';
      } else if (tag === 'param') {
        // @param {type} name description
        const pm = rest.match(/^(?:\{([^}]+)\}\s*)?(\[?[\w$.=]+\]?)\s*(?:-\s*)?(.*)$/);
        if (pm) {
          const [, pType, pName, pDesc] = pm;
          if (pName !== 'pat' && pName !== 'pattern' || !params.length) {
            params.push({
              name: pName,
              type: pType ? pType.replace(/\s+/g, ' ').trim() : '',
              desc: pDesc.trim(),
            });
          }
        }
        mode = 'tag';
      } else if (tag === 'example') {
        mode = 'example';
        if (rest.trim()) curExample.push(rest.trim());
      } else {
        mode = 'tag';
      }
      continue;
    }

    if (mode === 'desc') {
      descLines.push(line);
    } else if (mode === 'example') {
      curExample.push(line);
    }
  }
  if (mode === 'example') flushExample();

  if (!name || !/^[a-zA-Z_$][\w$]*$/.test(name)) return null;

  // Clean description (trim leading/trailing blank lines, collapse fenced code snippets if any)
  let desc = descLines.join('\n').trim();
  // Limit overly long prose to keep popup crisp
  if (desc.length > 420) desc = desc.slice(0, 417).trimEnd() + '…';

  // Pick shortest readable example (strip ``` fences if present)
  let example = '';
  for (const ex of examples) {
    const cleaned = ex.replace(/^```(?:js|javascript)?\n?/, '').replace(/\n?```$/, '').trim();
    if (cleaned && (!example || cleaned.length < example.length)) {
      example = cleaned;
    }
  }
  if (example.length > 260) {
    example = example.split('\n').slice(0, 5).join('\n');
  }

  return { name, desc, params, syns, example };
}

for (const dir of roots) {
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    continue;
  }
  for (const file of entries) {
    if (!file.endsWith('.mjs')) continue;
    const full = join(dir, file);
    if (!statSync(full).isFile()) continue;
    const src = readFileSync(full, 'utf8');
    const blockRe = /\/\*\*([\s\S]*?)\*\//g;
    let m;
    while ((m = blockRe.exec(src)) !== null) {
      let parsed = parseJSDoc(m[1]);
      if (!parsed) {
        // Fallback: infer function name from the declaration immediately following the JSDoc block
        const after = src.slice(m.index + m[0].length, m.index + m[0].length + 220).trimStart();
        const inf =
          after.match(/^Pattern\.prototype\.([a-zA-Z_$][\w$]*)\s*=/) ||
          after.match(/^export\s+(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)\b/) ||
          after.match(/^export\s+const\s+([a-zA-Z_$][\w$]*)\s*=/) ||
          after.match(/^register\s*\(\s*['"`]([a-zA-Z_$][\w$]*)['"`]/) ||
          after.match(/^([a-zA-Z_$][\w$]*)\s*\([^)]*\)\s*\{/);
        if (inf && !inf[1].startsWith('_') && !['if', 'for', 'while', 'switch', 'catch', 'constructor'].includes(inf[1])) {
          parsed = parseJSDoc(m[1] + `\n@name ${inf[1]}`);
        }
      }
      if (!parsed) continue;
      // Skip internal/noisy entries with no description and no example
      if (!parsed.desc && !parsed.example) continue;
      const entry = {};
      if (parsed.desc) entry.desc = parsed.desc;
      if (parsed.params.length) entry.params = parsed.params;
      if (parsed.syns.length) entry.syns = [...new Set(parsed.syns.filter((s) => s !== parsed.name))];
      if (parsed.example) entry.example = parsed.example;

      // Prefer entry with richer info if name appears twice
      const prev = docs[parsed.name];
      if (!prev || JSON.stringify(entry).length > JSON.stringify(prev).length) {
        docs[parsed.name] = entry;
      }
      for (const s of entry.syns || []) {
        if (!aliases[s]) aliases[s] = parsed.name;
      }
    }
  }
}

// Remove aliases that already have their own primary doc entry
for (const k of Object.keys(aliases)) {
  if (docs[k]) delete aliases[k];
}

const out = { docs, aliases };
writeFileSync('data/strudel-docs.json', JSON.stringify(out));
console.log(
  `✅ Extracted ${Object.keys(docs).length} Strudel docs + ${Object.keys(aliases).length} aliases -> data/strudel-docs.json (${Math.round(JSON.stringify(out).length / 1024)} KB)`,
);
