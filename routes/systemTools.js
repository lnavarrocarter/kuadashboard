'use strict';
/**
 * routes/systemTools.js
 * Detects whether required CLI tools are installed on the host machine.
 *
 * GET /api/system/tools
 * Returns an array of tool descriptors:
 * [
 *   {
 *     id:          string   – internal identifier
 *     name:        string   – display name
 *     installed:   boolean
 *     version:     string | null   – parsed version string if installed
 *     downloadUrl: string   – official download page
 *     docsUrl:     string   – installation docs
 *     description: string   – one-liner about why it's needed
 *   }
 * ]
 *
 * The check is intentionally lightweight (just `which`/`where` + `--version`).
 * All tools are optional — only the features that need them will be affected.
 */

const express        = require('express');
const { exec }       = require('child_process');
const { promisify }  = require('util');
const isWin          = process.platform === 'win32';

const router    = express.Router();
const execAsync = promisify(exec);

/**
 * Run a command through the native shell so it inherits the user's PATH
 * (including tools installed via winget, scoop, chocolatey, brew, etc.).
 * On Windows: cmd /c <command>
 * On Unix:    sh -c <command>
 */
async function shellExec(cmd, timeout = 6000) {
  const opts = { timeout, windowsHide: true };
  if (isWin) {
    // Refresh PATH from the Windows registry so tools installed after the app
    // started (or added via the user's PowerShell profile) are still found.
    // Use -EncodedCommand to avoid quoting issues with cmd.exe shell escaping.
    const psScript = "$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'); " + cmd;
    const encoded  = Buffer.from(psScript, 'utf16le').toString('base64');
    return execAsync(
      `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
      opts
    );
  }
  // Use single quotes to avoid word-splitting / variable expansion on the cmd.
  // process.env.PATH was already expanded by expandMacPath() in electron/main.js
  // before the backend was forked, so Homebrew-installed tools are on the PATH.
  return execAsync(`sh -c '${cmd.replace(/'/g, "'\\''")}'`, opts);
}

// ─── Tool registry ────────────────────────────────────────────────────────────

const TOOLS = [
  {
    id:          'kubectl',
    name:        'kubectl',
    binary:      'kubectl',
    versionArgs: ['version', '--client', '-o', 'json'],
    // version output (JSON): {"clientVersion":{"gitVersion":"v1.31.0",...}}
    versionRegex: /v(\d+\.\d+\.\d+)/,
    description: 'Required for Kubernetes cluster management, exec shells and log streaming.',
    downloadUrl: 'https://kubernetes.io/docs/tasks/tools/#kubectl',
    docsUrl:     'https://kubernetes.io/docs/tasks/tools/',
  },
  {
    id:          'aws',
    name:        'AWS CLI v2',
    binary:      'aws',
    versionArgs: ['--version'],
    // version output: "aws-cli/2.15.4 Python/3.11.6 ..."
    versionRegex: /aws-cli\/(\S+)/,
    description: 'Required for advanced AWS operations and EKS authentication.',
    downloadUrl: 'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html',
    docsUrl:     'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html',
  },
  {
    id:          'gcloud',
    name:        'Google Cloud CLI (gcloud)',
    binary:      'gcloud',
    versionArgs: ['version', '--format=json'],
    // version output (JSON): { "Google Cloud SDK": "461.0.0" }
    versionRegex: /"Google Cloud SDK"\s*:\s*"([^"]+)"/,
    description: 'Required for GKE authentication and advanced GCP operations.',
    downloadUrl: 'https://cloud.google.com/sdk/docs/install',
    docsUrl:     'https://cloud.google.com/sdk/docs/install',
  },
  {
    id:          'helm',
    name:        'Helm',
    binary:      'helm',
    versionArgs: ['version'],
    // "version.BuildInfo{Version:"v3.14.4", ...}" or "v3.14.0+g3fc9f4b" (--short, older)
    versionRegex: /[Vv]ersion[.:{" ]*v?(\d+\.\d+\.\d+)/,
    description: 'Optional: enables Helm chart management from the dashboard.',
    downloadUrl: 'https://helm.sh/docs/intro/install/',
    docsUrl:     'https://helm.sh/docs/intro/install/',
  },
  {
    id:          'session-manager-plugin',
    name:        'AWS Session Manager Plugin',
    binary:      'session-manager-plugin',
    versionArgs: ['--version'],
    // version output is a bare version string, e.g. "1.2.463.0"
    versionRegex: /(\d+\.\d+\.\d+\.\d+)/,
    description: 'Required for AWS SSM Session Manager console sessions.',
    downloadUrl: 'https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html',
    docsUrl:     'https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html',
  },
  {
    id:          'cloud-sql-proxy',
    name:        'Cloud SQL Auth Proxy',
    binary:      'cloud-sql-proxy',
    versionArgs: ['--version'],
    // "cloud-sql-proxy version 2.14.1+linux.amd64"
    versionRegex: /version (\d+\.\d+\.\d+)/,
    description: 'Optional: reaches Cloud SQL instances from the Databases tab through the Auth Proxy (#551).',
    downloadUrl: 'https://cloud.google.com/sql/docs/mysql/connect-auth-proxy#install',
    docsUrl:     'https://cloud.google.com/sql/docs/mysql/sql-proxy',
  },
];

// ─── Detection helpers ────────────────────────────────────────────────────────

/**
 * Run `binary versionArgs` through the native shell and parse the version.
 * Returns null on any failure (binary not found, error, timeout).
 */
async function detectVersion(binary, versionArgs, regex) {
  const cmd = [binary, ...versionArgs].join(' ');
  try {
    const { stdout, stderr } = await shellExec(cmd);
    const combined = (stdout + stderr).trim();
    const match    = combined.match(regex);
    return match ? match[1] : combined.split('\n')[0].trim() || 'installed';
  } catch (e) {
    // Some CLIs write version to stderr; check there too
    const errOut = (e.stderr || e.stdout || '').trim();
    if (!errOut) return null;
    const match = errOut.match(regex);
    return match ? match[1] : null;
  }
}

// ─── Route ────────────────────────────────────────────────────────────────────

router.get('/tools', async (_req, res) => {
  try {
    const results = await Promise.all(
      TOOLS.map(async tool => {
        // Try version detection directly — if it works, the tool is installed.
        // This is more reliable than `which`/`where` when PATH differs between
        // the shell and the Node.js subprocess environment (common on Windows).
        const version = await detectVersion(tool.binary, tool.versionArgs, tool.versionRegex);
        const installed = version !== null;

        return {
          id:          tool.id,
          name:        tool.name,
          installed,
          version,
          description: tool.description,
          downloadUrl: tool.downloadUrl,
          docsUrl:     tool.docsUrl,
        };
      })
    );
    res.json(results);
  } catch (err) {
    console.error('[systemTools]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /storage ─────────────────────────────────────────────────────────────
// Disk used by KUA's local data (SQLite databases, caches, audit log). Read-only.

router.get('/storage', (_req, res) => {
  try {
    res.json(require('../lib/dataStorage').inspectDataStorage());
  } catch (err) {
    console.error('[systemTools] storage', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /mcp ─────────────────────────────────────────────────────────────────
// How MCP clients (Claude Code, Codex…) start the KUA MCP server here.

function mcpLaunchHere() {
  const { mcpLaunch } = require('../lib/mcp/launch');
  return mcpLaunch({
    execPath: process.execPath,
    electron: process.versions.electron,
    rootDir: require('path').join(__dirname, '..'),
  });
}

router.get('/mcp', (_req, res) => {
  res.json(mcpLaunchHere());
});

// POST /mcp/verify: starts the MCP server like a client would and reports what it reached.
router.post('/mcp/verify', async (_req, res) => {
  const result = await require('../lib/mcp/clientSetup').verifyMcp({ launch: mcpLaunchHere() });
  const port = Number(process.env.PORT || 7190);
  // The server found another KUA (two running): say which one it will read.
  res.json({ ...result, thisKua: `http://localhost:${port}` });
});

// POST /mcp/install { client: 'claude' | 'codex' }: adds the server to the client's config (user scope).
router.post('/mcp/install', async (req, res) => {
  // JSON only: another site cannot send it to this loopback API without a CORS preflight, which KUA never allows.
  if (!req.is('application/json')) return res.status(415).json({ error: 'Send the client as JSON.' });
  try {
    // Gemini CLI, Cursor, Windsurf, Kiro: KUA's entry in their MCP file, the rest of it kept (#307, #213).
    const { FILE_CLIENTS, installInConfig } = require('../lib/mcp/clientConfig');
    if (Object.hasOwn(FILE_CLIENTS, req.body?.client)) return res.json(installInConfig({ client: req.body.client, launch: mcpLaunchHere() }));
    // Claude Desktop: open kua.mcpb, the extension that ships with KUA, and Claude Desktop installs it (#306).
    if (req.body?.client === 'claudeDesktop') return res.json(await require('../lib/mcp/claudeDesktop').openMcpb({ rootDir: require('path').join(__dirname, '..') }));
    // Claude Code: the KUA plugin from a local marketplace copied next to KUA's data (#305).
    let pluginDir = null;
    if (req.body?.client === 'claude') {
      try {
        const { pluginSourceDir, syncClaudePlugin } = require('../lib/mcp/claudePlugin');
        pluginDir = syncClaudePlugin({ sourceDir: pluginSourceDir(require('path').join(__dirname, '..')) });
      } catch (err) { console.warn('[mcp] Claude Code plugin unavailable, installing the MCP server only:', err.message); }
    }
    res.json(await require('../lib/mcp/clientSetup').installMcp({ client: req.body?.client, launch: mcpLaunchHere(), pluginDir }));
  } catch (err) {
    res.status(err.code === 'UNKNOWN_CLIENT' || err.code === 'UNSAFE_ARGUMENT' ? 400 : err.code === 'CLI_NOT_FOUND' || err.code === 'MCPB_MISSING' ? 404 : err.code === 'INVALID_CONFIG' ? 409 : 500).json({ error: err.message, code: err.code });
  }
});

// GET /mcp/clients: for Gemini CLI, Cursor, Windsurf and Kiro, their file and whether KUA is in it (#307).
router.get('/mcp/clients', (_req, res) => {
  res.json({ clients: require('../lib/mcp/clientConfig').configStatus() });
});

// POST /mcp/uninstall { client }: removes only KUA's entry from that agent's file (#307).
router.post('/mcp/uninstall', (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({ error: 'Send the client as JSON.' });
  try {
    res.json(require('../lib/mcp/clientConfig').uninstallFromConfig({ client: req.body?.client }));
  } catch (err) {
    res.status(err.code === 'UNKNOWN_CLIENT' ? 400 : err.code === 'INVALID_CONFIG' ? 409 : 500).json({ error: err.message, code: err.code });
  }
});

// GET /mcp/mcpb: kua.mcpb to save and open by hand (web mode, or another computer's Claude Desktop).
router.get('/mcp/mcpb', (_req, res) => {
  const file = require('../lib/mcp/claudeDesktop').mcpbPath(require('path').join(__dirname, '..'));
  if (!require('fs').existsSync(file)) return res.status(404).json({ error: 'This KUA does not include the Claude Desktop extension. Build it with npm run build:mcpb.', code: 'MCPB_MISSING' });
  res.download(file, 'kua.mcpb');
});

// ─── GET /usage ───────────────────────────────────────────────────────────────
// What KUA itself spent on cloud APIs (lib/usage): totals, the calculation per
// operation and the latest priced calls. ?days= (1–400), ?profile=, ?service=.

router.get('/usage', (req, res) => {
  try {
    const ledger = require('../lib/usage/ledger').getUsageLedger();
    // Optional (Help & Options → Account): when off, the panels hide.
    if (!ledger.isEnabled()) return res.json({ enabled: false });
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 400);
    const { PRICES } = require('../lib/usage/awsPricing');
    res.json({
      enabled: true,
      ...ledger.summary({ days, profileId: req.query.profile || null, service: req.query.service || null }),
      prices: Object.values(PRICES),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /usage/enable · POST /usage/disable { clear?: true } (clear deletes the history)
router.post('/usage/:action', (req, res, next) => {
  if (!['enable', 'disable'].includes(req.params.action)) return next();
  try {
    const ledger = require('../lib/usage/ledger').getUsageLedger();
    res.json(ledger.setEnabled(req.params.action === 'enable', { clear: req.params.action === 'disable' && req.body?.clear === true }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Local ML (lib/ml/localModel.js) ──────────────────────────────────────────
// Opt-in local embeddings. Enabling downloads the model once from Hugging Face
// (free, ~130 MB) into the KUA data directory; disabling can delete it.

router.get('/ml', (_req, res) => {
  res.json(require('../lib/ml/localModel').getLocalModel().status());
});

router.post('/ml/enable', (_req, res) => {
  try {
    res.json(require('../lib/ml/localModel').getLocalModel().enable());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/ml/disable', (req, res) => {
  try {
    res.json(require('../lib/ml/localModel').getLocalModel().disable({ remove: req.body?.remove === true }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Plan and log cache budget (lib/plans.js, lib/logCacheBudget.js) ──────────

router.get('/plan', (_req, res) => {
  const { getPlan, PLANS, REFRESH_CHOICES } = require('../lib/plans');
  res.json({ ...getPlan(), plans: PLANS, refreshChoices: REFRESH_CHOICES });
});

router.get('/log-cache-budget', (_req, res) => {
  try {
    const store = require('../lib/logCacheBudget').getBudgetStore();
    res.json({ ...store.current(), choices: store.choices(), usage: require('../lib/awsLogCache').getLogCache().usage() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Saves the budget (capped by the plan) and applies it right away.
router.put('/log-cache-budget', async (req, res) => {
  try {
    const store = require('../lib/logCacheBudget').getBudgetStore();
    const budget = store.save(req.body?.mb);
    const usage = await require('../lib/awsLogCache').getLogCache().setBudget(budget.bytes);
    res.json({ ...budget, choices: store.choices(), usage });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message, code: err.code, required: err.required });
  }
});

module.exports = router;
