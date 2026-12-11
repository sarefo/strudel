/**
 * Local browser auto-drafts (Option 3) + direct GitHub Contents API push (Option 1).
 *
 * Security model:
 * - Fine-grained PAT is stored strictly client-side in the user's own browser
 *   (`localStorage` if "Remember on this device" is checked, or `sessionStorage`
 *   for current tab only). Nothing is ever committed to the repository or sent
 *   anywhere except `https://api.github.com`.
 * - Visitors without a token only see normal local Save/Copy and cannot write.
 */

const DRAFT_PREFIX = 'strudel-live-draft:';
const TOKEN_KEY = 'strudel-live-gh-token';
const CONFIG_KEY = 'strudel-live-gh-config';

export const DEFAULT_GITHUB_CONFIG = {
  owner: 'sarefo',
  repo: 'strudel',
  branch: 'main',
  remember: true,
};

// ---------- Pure helpers (unit-testable in Node) ----------

/**
 * Fast deterministic FNV-1a 32-bit hash for comparing draft vs. repo code.
 */
export function hashString(str) {
  const s = String(str ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * UTF-8 safe Base64 encode (handles German umlauts, Cyrillic, emoji, etc.).
 */
export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/**
 * UTF-8 safe Base64 decode (strips GitHub API newlines automatically).
 */
export function base64ToUtf8(b64) {
  const clean = String(b64 ?? '').replace(/\s+/g, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function encodeRepoPath(path) {
  return String(path || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

// ---------- Local Drafts (Option 3) ----------

function safeStorage(kind = 'local') {
  try {
    return kind === 'session' ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

export function saveDraft(filePath, code, serverCode) {
  if (!filePath) return false;
  const store = safeStorage('local');
  if (!store) return false;
  const key = `${DRAFT_PREFIX}${filePath}`;
  if (code === serverCode) {
    store.removeItem(key);
    return false;
  }
  try {
    store.setItem(
      key,
      JSON.stringify({
        code,
        baseHash: hashString(serverCode),
        savedAt: Date.now(),
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function loadDraft(filePath, serverCode) {
  if (!filePath) return null;
  const store = safeStorage('local');
  if (!store) return null;
  const raw = store.getItem(`${DRAFT_PREFIX}${filePath}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.code !== 'string') return null;
    if (parsed.code === serverCode) {
      store.removeItem(`${DRAFT_PREFIX}${filePath}`);
      return null;
    }
    const serverHash = hashString(serverCode);
    return {
      code: parsed.code,
      savedAt: parsed.savedAt || Date.now(),
      stale: Boolean(parsed.baseHash && parsed.baseHash !== serverHash),
    };
  } catch {
    return null;
  }
}

export function clearDraft(filePath) {
  if (!filePath) return;
  const store = safeStorage('local');
  if (!store) return;
  store.removeItem(`${DRAFT_PREFIX}${filePath}`);
}

export function hasDraft(filePath) {
  if (!filePath) return false;
  const store = safeStorage('local');
  if (!store) return false;
  return store.getItem(`${DRAFT_PREFIX}${filePath}`) !== null;
}

export function formatRelativeTime(ts) {
  const sec = Math.max(0, Math.round((Date.now() - (ts || Date.now())) / 1000));
  if (sec < 60) return 'just now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

// ---------- GitHub PAT & Config Storage (Option 1) ----------

export function getGitHubConfig() {
  const local = safeStorage('local');
  const session = safeStorage('session');

  let cfg = { ...DEFAULT_GITHUB_CONFIG };
  try {
    const saved = JSON.parse(local?.getItem(CONFIG_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      cfg = {
        owner: saved.owner || DEFAULT_GITHUB_CONFIG.owner,
        repo: saved.repo || DEFAULT_GITHUB_CONFIG.repo,
        branch: saved.branch || DEFAULT_GITHUB_CONFIG.branch,
        remember: saved.remember !== false,
      };
    }
  } catch { /* ignore */ }

  const sessionToken = session?.getItem(TOKEN_KEY) || '';
  const localToken = local?.getItem(TOKEN_KEY) || '';
  const token = sessionToken || localToken;
  const storageMode = sessionToken ? 'session' : localToken ? 'local' : (cfg.remember ? 'local' : 'session');

  return { ...cfg, token, storageMode };
}

export function saveGitHubConfig({ token, owner, repo, branch, remember = true }) {
  const local = safeStorage('local');
  const session = safeStorage('session');
  const cleanToken = String(token || '').trim();
  const cfg = {
    owner: String(owner || DEFAULT_GITHUB_CONFIG.owner).trim(),
    repo: String(repo || DEFAULT_GITHUB_CONFIG.repo).trim(),
    branch: String(branch || DEFAULT_GITHUB_CONFIG.branch).trim(),
    remember: Boolean(remember),
  };

  try {
    local?.setItem(CONFIG_KEY, JSON.stringify(cfg));
    if (cleanToken) {
      if (cfg.remember) {
        local?.setItem(TOKEN_KEY, cleanToken);
        session?.removeItem(TOKEN_KEY);
      } else {
        session?.setItem(TOKEN_KEY, cleanToken);
        local?.removeItem(TOKEN_KEY);
      }
    }
  } catch { /* ignore */ }

  return getGitHubConfig();
}

export function clearGitHubToken() {
  safeStorage('local')?.removeItem(TOKEN_KEY);
  safeStorage('session')?.removeItem(TOKEN_KEY);
}

export function hasGitHubToken() {
  return Boolean(getGitHubConfig().token);
}

// ---------- GitHub REST API Calls ----------

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/**
 * Verify that the token can access the target repo and has push permissions.
 */
export async function verifyGitHubToken({ token, owner, repo }) {
  const clean = String(token || '').trim();
  if (!clean) return { ok: false, error: 'Token is empty.' };

  const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
    headers: ghHeaders(clean),
    cache: 'no-store',
  });

  if (res.status === 401) {
    return { ok: false, error: 'Invalid or expired token (401 Unauthorized).' };
  }
  if (res.status === 404) {
    return { ok: false, error: `Repo "${owner}/${repo}" not found or token lacks access (404).` };
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    return { ok: false, error: body.message || `GitHub API error (${res.status}).` };
  }

  const data = await res.json();
  const canPush = Boolean(data?.permissions?.push);
  if (!canPush) {
    return {
      ok: false,
      error: `Token can read ${owner}/${repo}, but does NOT have Contents: Read and write permission.`,
    };
  }

  // Optional: fetch authenticated login for a friendly confirmation badge
  let login = owner;
  try {
    const uRes = await fetch('https://api.github.com/user', { headers: ghHeaders(clean), cache: 'no-store' });
    if (uRes.ok) {
      const u = await uRes.json();
      if (u?.login) login = u.login;
    }
  } catch { /* fine-grained repo-only tokens may not have /user scope */ }

  return { ok: true, login, canPush: true, defaultBranch: data.default_branch || 'main' };
}

/**
 * Fetch the freshest version of a file directly from the GitHub Contents API
 * (bypasses GitHub Pages ~30-60s static deploy delay!).
 */
export async function fetchRemoteFileFromGitHub({ token, owner, repo, branch, path }) {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepoPath(path)}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: ghHeaders(token),
    cache: 'no-store',
  });
  if (res.status === 404) {
    return { ok: true, exists: false, sha: null, content: null };
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    return { ok: false, status: res.status, error: body.message || `GitHub fetch error (${res.status})` };
  }
  const data = await res.json();
  return {
    ok: true,
    exists: true,
    sha: data.sha,
    content: data.content ? base64ToUtf8(data.content) : '',
    htmlUrl: data.html_url || '',
  };
}

/**
 * Commit and push a file directly to GitHub via the Contents API.
 * Checks for remote conflicts unless `force: true`.
 */
export async function pushFileToGitHub({
  token,
  owner,
  repo,
  branch,
  path,
  content,
  message,
  expectedRemoteHash = null,
  force = false,
}) {
  if (!token) return { ok: false, error: 'Not connected to GitHub.' };

  // 1. Fetch latest remote SHA & content for conflict protection
  const remote = await fetchRemoteFileFromGitHub({ token, owner, repo, branch, path });
  if (!remote.ok) {
    return { ok: false, error: remote.error };
  }

  if (remote.exists && remote.content === content) {
    return { ok: true, unchanged: true, sha: remote.sha };
  }

  if (!force && expectedRemoteHash && remote.exists && hashString(remote.content) !== expectedRemoteHash) {
    return {
      ok: false,
      conflict: true,
      remoteSha: remote.sha,
      remoteContent: remote.content,
      error: 'This file was modified on GitHub after you loaded it.',
    };
  }

  // 2. PUT updated content
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepoPath(path)}`;
  const payload = {
    message: String(message || `Update ${path}`).trim(),
    content: utf8ToBase64(content),
    branch,
  };
  if (remote.exists && remote.sha) {
    payload.sha = remote.sha;
  }

  const putRes = await fetch(url, {
    method: 'PUT',
    headers: {
      ...ghHeaders(token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const body = await putRes.json().catch(() => ({}));
  if (!putRes.ok) {
    if (putRes.status === 409) {
      return { ok: false, conflict: true, error: 'GitHub conflict (409) — file changed remotely.' };
    }
    if (putRes.status === 401 || putRes.status === 403) {
      return { ok: false, authError: true, error: body.message || `Permission denied (${putRes.status}). Check your token.` };
    }
    return { ok: false, error: body.message || `GitHub push failed (${putRes.status}).` };
  }

  return {
    ok: true,
    unchanged: false,
    commitSha: body?.commit?.sha || '',
    shortSha: (body?.commit?.sha || '').slice(0, 7),
    commitUrl: body?.commit?.html_url || '',
    fileSha: body?.content?.sha || '',
  };
}
