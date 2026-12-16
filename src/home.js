// A home per product: its own git repository with issues, written under the
// harness's own identity, on GitHub through either
//   - a GitHub App (GH_APP_ID, GH_APP_KEY_FILE, GH_ORG): repos in the org, as the app's bot, or
//   - a separate bot account (GH_BOT_TOKEN, optional GH_ORG): repos under the bot, as the bot.
//   - a plain git remote (SIMHOURS_GIT_REMOTE, the sandbox's): each product is pushed to
//     <remote>/<product>.git (or the remote with {product} replaced), issues kept in ISSUES.json.
// With none, the repo stays local in DATA/products/<id> with a local issue list.
// The harness never uses a person's credentials.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA, log } from './store.js';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const GH = { id: process.env.GH_APP_ID, keyFile: process.env.GH_APP_KEY_FILE, org: process.env.GH_ORG, botToken: process.env.GH_BOT_TOKEN, private: process.env.GH_REPO_PRIVATE === 'true' };
export const githubMode = GH.id && GH.keyFile && GH.org ? 'app' : GH.botToken ? 'bot' : null;
export const githubEnabled = !!githubMode;
const GIT_REMOTE = process.env.SIMHOURS_GIT_REMOTE || '';
const remoteFor = (pid) => (GIT_REMOTE.includes('{product}') ? GIT_REMOTE.replace('{product}', pid) : `${GIT_REMOTE.replace(/\/+$/, '')}/${pid}.git`);
const redact = (u) => String(u).replace(/\/\/[^@/]+@/, '//***@');
let OWNER = GH.org; // for a bot account without an org, set to the bot's login on first use

// ---------- GitHub App auth ----------
const b64u = (b) => Buffer.from(b).toString('base64url');
function appJwt() {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iat: now - 60, exp: now + 540, iss: GH.id }))}`;
  return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), fs.readFileSync(GH.keyFile, 'utf8')).toString('base64url')}`;
}
async function gh(method, url, body, token) {
  const res = await fetch(url.startsWith('http') ? url : `https://api.github.com${url}`, {
    method, signal: AbortSignal.timeout(20000),
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'halden-delivery-harness', authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) { const e = new Error(`GitHub ${method} ${url}: ${res.status} ${json?.message || text.slice(0, 200)}`); e.status = res.status; throw e; }
  return json;
}
let tokenCache = null, botCache = null;
async function installationToken() {
  if (githubMode === 'bot') return GH.botToken;
  if (tokenCache && tokenCache.until > Date.now()) return tokenCache.token;
  const jwt = appJwt();
  const inst = await gh('GET', `/orgs/${GH.org}/installation`, null, jwt);
  const t = await gh('POST', `/app/installations/${inst.id}/access_tokens`, {}, jwt);
  tokenCache = { token: t.token, until: new Date(t.expires_at).getTime() - 5 * 60000 };
  return t.token;
}
async function botIdentity() {
  if (botCache) return botCache;
  if (githubMode === 'bot') {
    const me = await gh('GET', '/user', null, GH.botToken);
    OWNER = GH.org || me.login;
    return (botCache = { name: me.login, email: `${me.id}+${me.login}@users.noreply.github.com` });
  }
  const app = await gh('GET', '/app', null, appJwt());
  const user = await gh('GET', `/users/${encodeURIComponent(app.slug + '[bot]')}`, null, await installationToken());
  return (botCache = { name: `${app.slug}[bot]`, email: `${user.id}+${app.slug}[bot]@users.noreply.github.com` });
}

// ---------- the home ----------
function git(dir, args) { return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
const homes = new Map();

export async function openHome(product_id, describeText) {
  if (homes.has(product_id)) return homes.get(product_id);
  const dir = path.join(DATA, 'products', product_id);
  fs.mkdirSync(dir, { recursive: true });
  let ident = { name: 'delivery-harness', email: 'delivery-harness@users.noreply.invalid' }, repo_url = null;
  if (githubEnabled) {
    try {
      const token = await installationToken();
      ident = await botIdentity();
      let repo;
      try { repo = await gh('GET', `/repos/${OWNER}/${product_id}`, null, token); }
      catch (e) { if (e.status !== 404) throw e; repo = await gh('POST', githubMode === 'bot' && !GH.org ? '/user/repos' : `/orgs/${OWNER}/repos`, { name: product_id, private: GH.private, description: describeText?.slice(0, 300), has_issues: true, auto_init: false }, token); }
      repo_url = repo.html_url;
    } catch (e) { log('errors.jsonl', { where: 'github-home', product_id, error: e.message }); }
  }
  if (!fs.existsSync(path.join(dir, '.git'))) git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.name', ident.name]);
  git(dir, ['config', 'user.email', ident.email]);
  const plain = !repo_url && GIT_REMOTE ? remoteFor(product_id) : null;
  if (plain) repo_url = redact(plain).replace(/\.git$/, '');
  const home = { product_id, dir, repo_url, remote: !!repo_url && !plain, plain };
  homes.set(product_id, home);
  return home;
}

export async function openIssue(home, title, body) {
  if (home.remote) {
    try { const i = await gh('POST', `/repos/${OWNER}/${home.product_id}/issues`, { title, body }, await installationToken()); return i.number; }
    catch (e) { log('errors.jsonl', { where: 'github-issue', error: e.message }); }
  }
  const f = path.join(home.dir, 'ISSUES.json');
  const list = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : [];
  const number = list.length + 1;
  list.push({ number, title, body, state: 'open', opened_at: new Date().toISOString() });
  fs.writeFileSync(f, JSON.stringify(list, null, 2));
  return number;
}

export async function closeIssue(home, number, comment) {
  if (home.remote) {
    try {
      const token = await installationToken();
      if (comment) await gh('POST', `/repos/${OWNER}/${home.product_id}/issues/${number}/comments`, { body: comment }, token);
      await gh('PATCH', `/repos/${OWNER}/${home.product_id}/issues/${number}`, { state: 'closed' }, token);
      return;
    } catch (e) { log('errors.jsonl', { where: 'github-issue-close', error: e.message }); }
  }
  const f = path.join(home.dir, 'ISSUES.json');
  if (!fs.existsSync(f)) return;
  const list = JSON.parse(fs.readFileSync(f, 'utf8'));
  const it = list.find((x) => x.number === number);
  if (it) Object.assign(it, { state: 'closed', closed_at: new Date().toISOString(), comment });
  fs.writeFileSync(f, JSON.stringify(list, null, 2));
  // Local issue list lives in the repo, so the closed state is committed and pushed too.
  try { git(home.dir, ['add', 'ISSUES.json']); git(home.dir, ['commit', '-q', '-m', `Close #${number}`]); pushPlain(home, git(home.dir, ['rev-parse', 'HEAD'])); } catch { /* nothing to commit */ }
}

function pushPlain(home, sha) {
  if (!home.plain) return;
  const p = spawn('git', ['-c', 'credential.helper=', 'push', '-q', home.plain, 'HEAD:main'], { cwd: home.dir, stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  p.on('exit', (code) => log('ledger.jsonl', { stage: 'publish', product: home.product_id, commit: sha, remote: home.repo_url, outcome: code === 0 ? 'pushed' : `push failed (${code})` }));
  p.on('error', (e) => log('errors.jsonl', { where: 'git-push', error: e.message }));
}

// Writes files, snapshots the app code the version runs, commits with a message
// naming the issue and the run, and pushes as the app (in the background).
export function commitStage(home, { files = {}, message, issue, run_id }) {
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(home.dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  // The refund desk's code is snapshotted into its repo; model-built apps commit app/app.mjs themselves.
  if (home.product_id.endsWith('-refund-desk')) for (const name of ['policy.js', 'nlu.js', 'desk.js', 'store.js']) {
    fs.mkdirSync(path.join(home.dir, 'app'), { recursive: true });
    fs.copyFileSync(path.join(SRC, name), path.join(home.dir, 'app', name));
  }
  git(home.dir, ['add', '-A']);
  git(home.dir, ['commit', '-q', '--allow-empty', '-m', `${message}\n\nRefs #${issue} · run ${run_id || 'n/a'}`]);
  const sha = git(home.dir, ['rev-parse', 'HEAD']);
  pushPlain(home, sha);
  if (home.remote) {
    // Async push: a slow GitHub never blocks deliveries on the event loop.
    installationToken().then((token) => {
      const p = spawn('git', ['-c', 'credential.helper=', 'push', '-q', `https://x-access-token:${token}@github.com/${OWNER}/${home.product_id}.git`, 'HEAD:main'], { cwd: home.dir, stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      p.on('exit', (code) => log('ledger.jsonl', { stage: 'publish', product: home.product_id, commit: sha, outcome: code === 0 ? 'pushed' : `push failed (${code})` }));
      p.on('error', (e) => log('errors.jsonl', { where: 'github-push', error: e.message }));
    }).catch((e) => log('errors.jsonl', { where: 'github-push', error: e.message }));
  }
  return sha;
}
