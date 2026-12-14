/**
 * openchamber-omos-helper — service for the OpenChamber extension that edits
 * oh-my-opencode-slim presets (`~/.config/opencode/oh-my-opencode-slim.json[c]`).
 *
 * Runs as the host-spawned guest service on 127.0.0.1. Every request carries
 * `Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN`; the host polls /health
 * before proxying anything.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ------------------------------------------------------------------ *
 * Config locations
 * ------------------------------------------------------------------ */

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT || 0);
const TOKEN = String(process.env.OPENCHAMBER_SERVICE_TOKEN || '');
const DATA_DIR = process.env.OPENCHAMBER_DATA_DIR || path.join(os.homedir(), '.config', 'openchamber');

const BUILTIN_AGENTS = ['orchestrator', 'oracle', 'explorer', 'designer', 'fixer', 'council', 'observer'];
const COMMON_VARIANTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking'];

const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const opencodeConfigDir = path.join(xdgConfig, 'opencode');

function pickExisting(candidates) {
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function userConfigPath() {
  const base = path.join(opencodeConfigDir, 'oh-my-opencode-slim');
  return pickExisting([`${base}.jsonc`, `${base}.json`]);
}

function projectConfigPath(directory) {
  if (!directory || typeof directory !== 'string') return null;
  const base = path.join(directory, '.opencode', 'oh-my-opencode-slim');
  return pickExisting([`${base}.jsonc`, `${base}.json`]);
}

/* ------------------------------------------------------------------ *
 * JSONC parser with spans (so edits keep comments and formatting)
 * ------------------------------------------------------------------ */

function skipTrivia(s, i) {
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\uFEFF') {
      i += 1;
    } else if (c === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i += 1;
    } else if (c === '/' && s[i + 1] === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 2;
    } else {
      break;
    }
  }
  return i;
}

function parseString(s, i) {
  const start = i;
  i += 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '"') {
      i += 1;
      return { kind: 'scalar', start, end: i, value: JSON.parse(s.slice(start, i)) };
    }
    if (c === '\n') break;
    i += 1;
  }
  throw new Error(`Unterminated string at ${start}`);
}

function parseValue(s, i) {
  i = skipTrivia(s, i);
  const c = s[i];
  if (c === '{') return parseObject(s, i);
  if (c === '[') return parseArray(s, i);
  if (c === '"') return parseString(s, i);
  const start = i;
  if (c === '-' || (c >= '0' && c <= '9')) {
    while (i < s.length && /[0-9eE+\-.]/.test(s[i])) i += 1;
    return { kind: 'scalar', start, end: i, value: Number(s.slice(start, i)) };
  }
  for (const literal of ['true', 'false', 'null']) {
    if (s.startsWith(literal, i)) {
      return { kind: 'scalar', start, end: i + literal.length, value: JSON.parse(literal) };
    }
  }
  throw new Error(`Unexpected token at ${i}`);
}

function parseObject(s, i) {
  const start = i;
  const members = [];
  i += 1;
  for (;;) {
    i = skipTrivia(s, i);
    if (i >= s.length) throw new Error('Unterminated object');
    if (s[i] === '}') {
      i += 1;
      return { kind: 'object', start, end: i, members };
    }
    if (s[i] === ',') {
      i += 1;
      continue;
    }
    if (s[i] !== '"') throw new Error(`Expected a key at ${i}`);
    const keyNode = parseString(s, i);
    i = skipTrivia(s, keyNode.end);
    if (s[i] !== ':') throw new Error(`Expected ':' at ${i}`);
    i = skipTrivia(s, i + 1);
    const value = parseValue(s, i);
    members.push({ key: keyNode.value, keyStart: keyNode.start, keyEnd: keyNode.end, value });
    i = value.end;
  }
}

function parseArray(s, i) {
  const start = i;
  const items = [];
  i += 1;
  for (;;) {
    i = skipTrivia(s, i);
    if (i >= s.length) throw new Error('Unterminated array');
    if (s[i] === ']') {
      i += 1;
      return { kind: 'array', start, end: i, items };
    }
    if (s[i] === ',') {
      i += 1;
      continue;
    }
    const value = parseValue(s, i);
    items.push(value);
    i = value.end;
  }
}

function parseJsonc(text) {
  const node = parseValue(text, 0);
  const rest = skipTrivia(text, node.end);
  if (rest < text.length) throw new Error(`Trailing content at ${rest}`);
  return node;
}

function valueOf(node) {
  if (node.kind === 'scalar') return node.value;
  if (node.kind === 'array') return node.items.map(valueOf);
  const out = {};
  for (const member of node.members) out[member.key] = valueOf(member.value);
  return out;
}

function findMember(node, key) {
  if (!node || node.kind !== 'object') return null;
  let found = null;
  for (const member of node.members) if (member.key === key) found = member;
  return found;
}

function resolveObject(root, keys) {
  let node = root;
  for (const key of keys) {
    const member = findMember(node, key);
    if (!member || member.value.kind !== 'object') return null;
    node = member.value;
  }
  return node;
}

function lineIndent(text, pos) {
  const lineStart = text.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
  const line = text.slice(lineStart, pos);
  const match = /^[ \t]*/.exec(line);
  return match ? match[0] : '';
}

function serialize(value, indent, inlineDepth = 0) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const pad = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    const simple = value.every((entry) => entry === null || typeof entry !== 'object');
    const inline = `[${value.map((entry) => serialize(entry, pad, inlineDepth + 1)).join(', ')}]`;
    if (simple && inline.length <= 88) return inline;
    return `[\n${value.map((entry) => pad + serialize(entry, pad, inlineDepth + 1)).join(',\n')}\n${indent}]`;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) return '{}';
  const body = keys.map((key) => pad + JSON.stringify(key) + ': ' + serialize(value[key], pad, inlineDepth + 1));
  return `{\n${body.join(',\n')}\n${indent}}`;
}

function insertIntoObject(text, node, key, value) {
  if (node.members.length === 0) {
    const indent = lineIndent(text, node.start);
    return text.slice(0, node.start) + serialize({ [key]: value }, indent) + text.slice(node.end);
  }
  const close = node.end - 1;
  let cursor = close - 1;
  while (cursor > node.start && /\s/.test(text[cursor])) cursor -= 1;
  const hasComma = text[cursor] === ',';
  const memberIndent = lineIndent(text, node.members[0].keyStart);
  const valueText = serialize(value, memberIndent);
  const insertion = (hasComma ? '' : ',') + '\n' + memberIndent + JSON.stringify(key) + ': ' + valueText;
  return text.slice(0, close) + insertion + text.slice(close);
}

function replaceValue(text, node, value) {
  const indent = lineIndent(text, node.start);
  return text.slice(0, node.start) + serialize(value, indent) + text.slice(node.end);
}

/** Create missing object levels; returns the new text and the final object node. */
function ensureObjectPath(text, keys) {
  let working = text;
  let root = parseJsonc(working);
  if (root.kind !== 'object') throw new Error('Config root is not an object');
  let node = root;
  const walked = [];
  for (const key of keys) {
    let member = findMember(node, key);
    if (!member) {
      working = insertIntoObject(working, node, key, {});
      root = parseJsonc(working);
      node = resolveObject(root, walked);
      member = findMember(node, key);
    }
    if (!member || member.value.kind !== 'object') {
      throw new Error(`Config path ${walked.concat(key).join('.')} is not an object`);
    }
    node = member.value;
    walked.push(key);
  }
  return { text: working, node, root };
}

function setMember(text, parentKeys, key, value) {
  const ensured = ensureObjectPath(text, parentKeys);
  const member = findMember(ensured.node, key);
  if (member) return replaceValue(ensured.text, member.value, value);
  return insertIntoObject(ensured.text, ensured.node, key, value);
}

function removeMember(text, node, key) {
  const index = node.members.findIndex((member) => member.key === key);
  if (index < 0) return text;
  if (node.members.length === 1) return text.slice(0, node.start) + '{}' + text.slice(node.end);
  if (index > 0) {
    const previous = node.members[index - 1];
    const member = node.members[index];
    return text.slice(0, previous.value.end) + text.slice(member.value.end);
  }
  const member = node.members[0];
  const next = node.members[1];
  return text.slice(0, member.keyStart) + text.slice(next.keyStart);
}

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */

function readConfig(file) {
  const text = fs.readFileSync(file, 'utf8');
  return { text, data: valueOf(parseJsonc(text)) };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePreset(entry) {
  const out = {};
  if (!isObject(entry)) return out;
  for (const [agent, config] of Object.entries(entry)) {
    if (!isObject(config)) continue;
    out[agent] = {
      model: typeof config.model === 'string' ? config.model : '',
      variant: typeof config.variant === 'string' ? config.variant : '',
      skills: Array.isArray(config.skills) ? config.skills.filter((s) => typeof s === 'string') : [],
    };
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * OpenChamber API (models + effective agent models)
 * ------------------------------------------------------------------ */

let modelsCache = { at: 0, value: null };
let agentsCache = { at: 0, key: '', value: null };

async function serverCredentials() {
  try {
    const raw = fs.readFileSync(path.join(DATA_DIR, 'settings.json'), 'utf8');
    const settings = JSON.parse(raw);
    const port = Number(settings.desktopLocalPort);
    if (!port) return null;
    // The stored desktop token is optional: the local server answers
    // unauthenticated loopback requests, and a stale/expired stored token
    // is rejected with 401 where no token at all would have worked.
    const token = typeof settings.desktopLocalClientToken === 'string' ? settings.desktopLocalClientToken.trim() : '';
    return { port, token };
  } catch {
    return null;
  }
}

async function serverGet(apiPath, query) {
  const credentials = await serverCredentials();
  if (!credentials) return null;
  const url = new URL(`http://127.0.0.1:${credentials.port}${apiPath}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value) url.searchParams.set(key, value);
  }
  try {
    const fetchOnce = (withToken) =>
      fetch(url, {
        headers: {
          ...(withToken ? { Authorization: `Bearer ${credentials.token}` } : {}),
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(6000),
      });
    let response = await fetchOnce(Boolean(credentials.token));
    if ((response.status === 401 || response.status === 403) && credentials.token) {
      await response.body?.cancel().catch(() => {});
      response = await fetchOnce(false);
    }
    if (!response.ok) return null;
    const body = await response.json();
    return body && typeof body === 'object' && 'data' in body ? body.data : body;
  } catch {
    return null;
  }
}

async function loadModels(directory) {
  if (modelsCache.value && Date.now() - modelsCache.at < 60_000) return modelsCache.value;
  const data = await serverGet('/api/model', { directory });
  if (!Array.isArray(data)) return { models: [], error: 'OpenChamber API unavailable' };
  const models = data
    .filter((m) => m && typeof m.providerID === 'string' && (typeof m.modelID === 'string' || typeof m.id === 'string'))
    .map((m) => ({
      providerID: m.providerID,
      id: m.modelID || m.id,
      name: typeof m.name === 'string' ? m.name : m.modelID || m.id,
    }))
    .sort((a, b) => (a.providerID === b.providerID ? a.name.localeCompare(b.name) : a.providerID.localeCompare(b.providerID)));
  const value = { models, error: null };
  modelsCache = { at: Date.now(), value };
  return value;
}

async function loadEffectiveAgents(directory) {
  const key = directory || '';
  if (agentsCache.value && agentsCache.key === key && Date.now() - agentsCache.at < 15_000) return agentsCache.value;
  const data = await serverGet('/api/agent', { directory });
  const available = Array.isArray(data);
  const agents = {};
  if (available) {
    for (const agent of data) {
      if (!agent || typeof agent.id !== 'string') continue;
      const model = agent.model;
      agents[agent.id] = isObject(model)
        ? {
            model: typeof model.providerID === 'string' && typeof model.id === 'string' ? `${model.providerID}/${model.id}` : '',
            variant: typeof model.variant === 'string' ? model.variant : '',
          }
        : { model: '', variant: '' };
    }
  }
  const value = { available, agents };
  agentsCache = { at: Date.now(), key, value };
  return value;
}

/* ------------------------------------------------------------------ *
 * /state
 * ------------------------------------------------------------------ */

async function buildState(directory) {
  const userPath = userConfigPath();
  if (!userPath) {
    return {
      ok: false,
      error: 'oh-my-opencode-slim.json not found in ~/.config/opencode',
      userConfigPath: null,
      directory: directory || null,
    };
  }
  const user = readConfig(userPath);
  const projectPath = projectConfigPath(directory);
  const project = projectPath ? readConfig(projectPath) : null;

  const mergedPresets = {
    ...(isObject(user.data.presets) ? user.data.presets : {}),
    ...(project && isObject(project.data.presets) ? project.data.presets : {}),
  };
  const userPresets = isObject(user.data.presets) ? user.data.presets : {};
  const presetNames = Object.keys(userPresets);
  const shadowed = project && isObject(project.data.presets) ? Object.keys(project.data.presets) : [];

  const presets = {};
  for (const name of presetNames) presets[name] = normalizePreset(userPresets[name]);

  const customAgents = isObject(user.data.agents) ? Object.keys(user.data.agents) : [];
  const agentNames = Array.from(
    new Set([
      ...BUILTIN_AGENTS,
      ...customAgents,
      ...Object.values(presets).flatMap((preset) => Object.keys(preset)),
      ...Object.values(mergedPresets).flatMap((preset) => (isObject(preset) ? Object.keys(preset) : [])),
    ]),
  ).sort();

  const variants = Array.from(
    new Set([...COMMON_VARIANTS, ...Object.values(presets).flatMap((p) => Object.values(p).map((a) => a.variant)).filter(Boolean)]),
  );

  const modelsResult = await loadModels(directory);
  const running = await loadEffectiveAgents(directory);

  return {
    ok: true,
    userConfigPath: userPath,
    projectConfigPath: projectPath,
    directory: directory || null,
    activePreset: typeof user.data.preset === 'string' ? user.data.preset : null,
    effectivePreset: typeof (project?.data.preset ?? user.data.preset) === 'string' ? project?.data.preset ?? user.data.preset : null,
    presets,
    presetNames,
    shadowedPresets: shadowed,
    agentNames,
    builtinAgents: BUILTIN_AGENTS,
    variants,
    models: modelsResult.models,
    modelsError: modelsResult.error,
    effective: running.agents,
  };
}

/* ------------------------------------------------------------------ *
 * /status (compact readout for the Work Status section)
 * ------------------------------------------------------------------ */

async function buildStatus(directory) {
  const userPath = userConfigPath();
  const projectPath = projectConfigPath(directory);
  if (!userPath) {
    return {
      ok: false,
      error: 'oh-my-opencode-slim.json not found in ~/.config/opencode',
      userConfigPath: null,
      projectConfigPath: projectPath,
      directory: directory || null,
      presetName: null,
      presetSource: null,
      presetFound: false,
      presetCount: 0,
      agents: [],
      driftCount: 0,
      missingCount: 0,
      runningAvailable: false,
    };
  }

  const user = readConfig(userPath);
  const project = projectPath ? readConfig(projectPath) : null;
  const userPresets = isObject(user.data.presets) ? user.data.presets : {};
  const projectPresets = project && isObject(project.data.presets) ? project.data.presets : {};
  const mergedPresets = { ...userPresets, ...projectPresets };

  const presetName =
    typeof project?.data.preset === 'string'
      ? project.data.preset
      : typeof user.data.preset === 'string'
        ? user.data.preset
        : null;
  const presetSource = presetName === null ? null : typeof project?.data.preset === 'string' ? 'project' : 'user';
  const presetFound = presetName !== null && isObject(mergedPresets[presetName]);
  const preset = presetFound ? normalizePreset(mergedPresets[presetName]) : {};

  const running = await loadEffectiveAgents(directory);
  const agents = Object.keys(preset)
    .sort()
    .map((name) => {
      const configured = preset[name];
      const live = running.available ? running.agents[name] : null;
      const modelDrift = configured.model && live ? live.model !== configured.model : false;
      const variantDrift = configured.variant && live ? (live.variant || '') !== configured.variant : false;
      const status = !running.available
        ? 'unknown'
        : !live || !live.model
          ? 'missing'
          : modelDrift || variantDrift
            ? 'drift'
            : !configured.model
              ? 'inherited'
              : 'match';
      return {
        name,
        model: configured.model,
        variant: configured.variant,
        runningModel: live?.model || '',
        runningVariant: live?.variant || '',
        status,
      };
    });

  return {
    ok: true,
    userConfigPath: userPath,
    projectConfigPath: projectPath,
    directory: directory || null,
    presetName,
    presetSource,
    presetFound,
    presetCount: Object.keys(mergedPresets).length,
    agents,
    driftCount: agents.filter((agent) => agent.status === 'drift').length,
    missingCount: agents.filter((agent) => agent.status === 'missing').length,
    runningAvailable: running.available,
  };
}

/* ------------------------------------------------------------------ *
 * /save
 * ------------------------------------------------------------------ */

function savePreset(body) {
  const file = userConfigPath();
  if (!file) return { ok: false, error: 'No user config file found' };
  const presetName = typeof body?.presetName === 'string' ? body.presetName.trim() : '';
  if (!presetName || presetName.length > 120) return { ok: false, error: 'Invalid preset name' };
  const agents = isObject(body?.agents) ? body.agents : null;
  if (!agents) return { ok: false, error: 'No agents supplied' };

  let text = fs.readFileSync(file, 'utf8');
  let changed = 0;

  for (const [agent, config] of Object.entries(agents)) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(agent)) return { ok: false, error: `Invalid agent name: ${agent}` };
    if (!isObject(config)) continue;
    const model = typeof config.model === 'string' ? config.model.trim() : '';
    const variant = typeof config.variant === 'string' ? config.variant.trim() : '';
    const skills = Array.isArray(config.skills) ? config.skills.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()) : [];
    text = setMember(text, ['presets', presetName, agent], 'model', model);
    text = setMember(text, ['presets', presetName, agent], 'variant', variant);
    text = setMember(text, ['presets', presetName, agent], 'skills', skills);
    changed += 3;
  }

  if (body?.setDefault === true) {
    text = setMember(text, [], 'preset', presetName);
    changed += 1;
  }

  if (Array.isArray(body?.remove)) {
    for (const agent of body.remove) {
      if (typeof agent !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(agent)) continue;
      const parent = resolveObject(parseJsonc(text), ['presets', presetName]);
      if (!parent) continue;
      text = removeMember(text, parent, agent);
      changed += 1;
    }
  }

  // Re-parse before writing: a patch that breaks the file must never land.
  const parsed = valueOf(parseJsonc(text));
  if (!isObject(parsed.presets) || !isObject(parsed.presets[presetName])) {
    return { ok: false, error: 'Patched config failed validation' };
  }

  const backup = `${file}.openchamber-omos-helper-backup`;
  try {
    fs.writeFileSync(backup, fs.readFileSync(file), 'utf8');
  } catch {
    /* backup is best effort */
  }
  fs.writeFileSync(file, text, 'utf8');
  modelsCache = { at: 0, value: null };
  agentsCache = { at: 0, key: '', value: null };
  return { ok: true, path: file, backup, changed };
}

/* ------------------------------------------------------------------ *
 * /activity (fallback subagent readout for chats)
 *
 * The guest workspace API only resolves registered projects/worktrees, so
 * a no-project chat (its own per-session directory under the chats root)
 * can never resolve and the status section reports activity unavailable.
 * For that case the section polls this endpoint, which reads the same
 * sessions through the local server API: /api/session for the directory
 * (records carry parentID) and /api/session/active for running/retry.
 * Waiting-permission/question detail is not available here and degrades
 * to running, matching the guest watcher's behaviour elsewhere.
 * ------------------------------------------------------------------ */

function fallbackRunState(record, active) {
  const live = active && isObject(active[record.id]) ? active[record.id] : null;
  if (live) return live.type === 'retry' ? 'retrying' : 'running';
  if (record.outcome === 'succeeded') return 'done';
  if (record.outcome === 'failed' || record.outcome === 'error') return 'failed';
  return 'idle';
}

function sessionRecord(entry) {
  if (!entry || typeof entry.id !== 'string') return null;
  return {
    id: entry.id,
    title: typeof entry.title === 'string' && entry.title ? entry.title : entry.id,
    agent: typeof entry.agent === 'string' ? entry.agent : null,
    parentId: typeof entry.parentID === 'string' ? entry.parentID : null,
    outcome: typeof entry.outcome === 'string' ? entry.outcome : null,
    archivedAt:
      isObject(entry.time) && typeof entry.time.archived === 'number' ? entry.time.archived : null,
  };
}

/*
 * Fallback for roots the directory listing cannot see (its first page is
 * capped, so in a directory with many sessions the root or its descendants
 * may fall outside it). The session index carries every parent link; walk
 * it from the root and fetch only the descendant records by id.
 */
async function buildActivityById(sessionId) {
  const index = await serverGet('/api/openchamber/session-index/children', {});
  if (!index || !isObject(index.children)) return { ok: false, error: 'Session not found in directory' };

  const root = await serverGet(`/api/session/${sessionId}`, {});
  if (!sessionRecord(root)) return { ok: false, error: 'Session not found in directory' };
  const rootDirectory =
    isObject(root.location) && typeof root.location.directory === 'string' ? root.location.directory : null;
  const activeRaw = rootDirectory ? await serverGet('/api/session/active', { directory: rootDirectory }) : null;
  const active = isObject(activeRaw) ? activeRaw : {};

  const children = new Map();
  for (const [id, meta] of Object.entries(index.children)) {
    if (!/^ses_[A-Za-z0-9_-]+$/.test(id) || !isObject(meta) || typeof meta.parentID !== 'string') continue;
    const siblings = children.get(meta.parentID) ?? [];
    siblings.push({ id, archived: meta.archived === true });
    children.set(meta.parentID, siblings);
  }

  const seen = new Set([sessionId]);
  const descendantIds = [];
  let frontier = [sessionId];
  for (let depth = 1; depth <= 8 && frontier.length > 0; depth++) {
    const next = [];
    for (const parent of frontier) {
      for (const child of children.get(parent) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        next.push(child.id);
        descendantIds.push(child);
      }
    }
    frontier = next;
  }

  // Nearest descendants first; bound the per-poll fan-out.
  const toFetch = descendantIds.slice(0, 100);
  const fetched = await Promise.all(toFetch.map((child) => serverGet(`/api/session/${child.id}`, {})));
  const runs = [];
  for (let i = 0; i < toFetch.length; i++) {
    const record = sessionRecord(fetched[i]);
    if (!record || record.archivedAt !== null || toFetch[i].archived) continue;
    runs.push({
      id: record.id,
      title: record.title,
      agent: record.agent,
      status: fallbackRunState(record, active),
    });
  }
  runs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ok: true, runs };
}

async function buildActivity(directory, sessionId) {
  if (
    typeof directory !== 'string' ||
    !directory ||
    typeof sessionId !== 'string' ||
    !/^ses_[A-Za-z0-9_-]+$/.test(sessionId)
  ) {
    return { ok: false, error: 'directory and a valid sessionId are required' };
  }
  const [data, activeRaw] = await Promise.all([
    serverGet('/api/session', { directory, limit: '200' }),
    serverGet('/api/session/active', { directory }),
  ]);
  if (!Array.isArray(data)) return { ok: false, error: 'OpenChamber API unavailable' };
  const active = isObject(activeRaw) ? activeRaw : {};

  const records = new Map();
  for (const entry of data) {
    const record = sessionRecord(entry);
    if (record) records.set(record.id, record);
  }
  if (!records.has(sessionId)) return buildActivityById(sessionId);

  const children = new Map();
  for (const record of records.values()) {
    if (record.parentId === null) continue;
    const siblings = children.get(record.parentId) ?? [];
    siblings.push(record);
    children.set(record.parentId, siblings);
  }

  const seen = new Set([sessionId]);
  const runs = [];
  let frontier = [sessionId];
  for (let depth = 1; depth <= 8 && frontier.length > 0; depth++) {
    const next = [];
    for (const parent of frontier) {
      for (const record of children.get(parent) ?? []) {
        if (seen.has(record.id)) continue;
        seen.add(record.id);
        next.push(record.id);
        if (record.archivedAt === null) {
          runs.push({
            id: record.id,
            title: record.title,
            agent: record.agent,
            status: fallbackRunState(record, active),
          });
        }
      }
    }
    frontier = next;
  }
  runs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ok: true, runs };
}

/* ------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------ */

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (!TOKEN || req.headers.authorization !== `Bearer ${TOKEN}`) {
    send(res, 401, { ok: false, error: 'Unauthorized' });
    return;
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/state') {
      send(res, 200, await buildState(url.searchParams.get('directory') || undefined));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      send(res, 200, await buildStatus(url.searchParams.get('directory') || undefined));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/activity') {
      send(
        res,
        200,
        await buildActivity(url.searchParams.get('directory') || '', url.searchParams.get('sessionId') || ''),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/save') {
      const body = await readBody(req);
      const result = savePreset(body);
      if (!result.ok) {
        send(res, 400, result);
        return;
      }
      const state = await buildState(typeof body?.directory === 'string' ? body.directory : undefined);
      send(res, 200, { ...result, state });
      return;
    }
    send(res, 404, { ok: false, error: 'Not found' });
  } catch (error) {
    send(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  process.stderr.write(`[openchamber-omos-helper] listening on 127.0.0.1:${PORT}\n`);
});
