'use strict';
/** First-party plugins that ship with KUA (#193). */

const { GITHUB_CICD_MANIFEST } = require('../kua/githubCicd');

function githubCicdPlugin(github) {
  return {
    manifest: {
      manifestVersion: 1,
      id: GITHUB_CICD_MANIFEST.id,
      name: 'GitHub CI/CD',
      description: 'Explains what changed and when in a KUA Application: the workflow or deploy that probably replaced a resource that no longer exists, with its commit and author. Shows its deploys, workflows, pull requests, code scanning alerts and coverage.',
      version: '1.0.0',
      contractVersion: 1,
      category: 'ci-cd',
      capabilities: { ...GITHUB_CICD_MANIFEST.capabilities },
      resourceTypes: [],
      credentialFields: [],
      reads: ['GitHub Actions runs', 'GitHub deployments', 'Pull requests, reviews and checks', 'Code scanning alerts', 'Repositories of the logged-in gh account'],
      cost: { level: 'free', summary: 'Read-only requests with the GitHub CLI already logged in on this computer. No token is stored and nothing is written to GitHub.' },
    },
    adapter: github.adapter,
    // Applications that already synced with GitHub before the registry existed keep the plugin on.
    defaultActive: () => github.hasEnabledApplications(),
    async status() {
      const connection = await github.connection();
      return connection.authenticated
        ? { state: 'connected', detail: connection.login || '' }
        : { state: 'unavailable', detail: connection.available ? 'gh not logged in' : 'gh not installed' };
    },
  };
}

const VERCEL_PLUGIN_ID = 'vercel';

/**
 * Vercel (#194): the Vercel tab, its Advisor, build and runtime logs, Observability, discovery for
 * Architecture and the vercel_advisor MCP tool. On by default only where a Vercel profile already
 * exists, so nothing changes for those who use it; without one, nothing of Vercel is mounted or read.
 */
function vercelPlugin({ listProfiles }) {
  return {
    manifest: {
      manifestVersion: 1,
      id: VERCEL_PLUGIN_ID,
      name: 'Vercel',
      description: 'Projects, deployments, domains and environment variables of a Vercel account or team, with its Advisor, build and runtime logs, Observability and the projects in Architecture and KUApps.',
      version: '1.0.0',
      contractVersion: 1,
      category: 'provider',
      capabilities: { discovery: true, enrichment: false, relationshipEvidence: false, telemetry: true, historicalSearch: false, findings: true },
      resourceTypes: ['vercel-project'],
      credentialFields: [{ name: 'VERCEL_API_TOKEN', secret: true }, { name: 'VERCEL_TEAM_ID', secret: false }],
      reads: ['Projects, deployments and domains', 'Environment variable names and targets', 'Build and runtime logs', 'Team settings for the Advisor'],
      cost: { level: 'free', summary: 'Vercel REST API reads with the token of each profile, at no charge from Vercel. Redeploy, promote and cancel ask first.' },
    },
    defaultActive: async () => (await listProfiles()).some(profile => profile.provider === 'vercel'),
    // Until the profiles are read at startup it stays on, so an existing Vercel setup never blinks.
    activeWhilePending: true,
    async status() {
      const count = (await listProfiles()).filter(profile => profile.provider === 'vercel').length;
      return count ? { state: 'connected', detail: `${count} profile${count === 1 ? '' : 's'}` } : { state: 'unavailable', detail: 'no Vercel profile' };
    },
  };
}

const PROXMOX_PLUGIN_ID = 'proxmox';

/**
 * Proxmox VE (#195): the inventory of a cluster or a single node (quorum, nodes, VMs, LXC, storage,
 * backup jobs, recent tasks), read-only. Off until the person turns it on.
 */
function proxmoxPlugin({ listProfiles }) {
  return {
    manifest: {
      manifestVersion: 1,
      id: PROXMOX_PLUGIN_ID,
      name: 'Proxmox VE',
      description: 'Clusters and single nodes of Proxmox VE: quorum, nodes, QEMU VMs and LXC containers, storage, backup jobs and recent tasks, with its nodes, guests and storage in Architecture and KUApps. Read-only, with an API token and a pinned TLS certificate.',
      version: '1.0.0',
      contractVersion: 1,
      category: 'provider',
      capabilities: { discovery: true, enrichment: false, relationshipEvidence: false, telemetry: true, historicalSearch: false, findings: false },
      resourceTypes: ['proxmox-node', 'proxmox-qemu', 'proxmox-lxc', 'proxmox-storage'],
      credentialFields: [
        { name: 'PROXMOX_URL', secret: false },
        { name: 'PROXMOX_TOKEN_ID', secret: false },
        { name: 'PROXMOX_TOKEN_SECRET', secret: true },
        { name: 'PROXMOX_TLS_FINGERPRINT', secret: false },
        { name: 'PROXMOX_CA_PEM', secret: false },
      ],
      reads: ['Cluster status and quorum', 'Nodes, VMs and containers', 'Storage usage', 'Backup jobs and recent tasks'],
      cost: { level: 'free', summary: 'Reads of the Proxmox API on your network; no cloud cost. Use a token of a user with the PVEAuditor role and privilege separation on.' },
    },
    async status() {
      const count = (await listProfiles()).filter(profile => profile.provider === 'proxmox').length;
      return count ? { state: 'connected', detail: `${count} profile${count === 1 ? '' : 's'}` } : { state: 'unavailable', detail: 'no Proxmox profile' };
    },
  };
}

const DOCKER_PLUGIN_ID = 'docker';

/**
 * Docker hosts (#197): this computer's Docker or Podman, and remote hosts over SSH or TCP with
 * mutual TLS. Containers, images, volumes, networks and Compose projects, with logs and stats of a
 * container. Read-only. Off until the person turns it on.
 */
function dockerPlugin({ listProfiles }) {
  return {
    manifest: {
      manifestVersion: 1,
      id: DOCKER_PLUGIN_ID,
      name: 'Docker',
      description: 'Docker and Podman hosts: this computer\'s socket, or remote hosts over SSH (to their socket, no port opened) or TCP with mutual TLS. Containers, images, volumes, networks and Compose projects, with a container\'s logs, stats, log intelligence and shell, actions a person approves, and its containers in Architecture and KUApps.',
      version: '1.0.0',
      contractVersion: 1,
      category: 'provider',
      capabilities: { discovery: true, enrichment: false, relationshipEvidence: false, telemetry: false, historicalSearch: false, findings: false },
      resourceTypes: [],
      credentialFields: [
        { name: 'DOCKER_TRANSPORT', secret: false },
        { name: 'DOCKER_SOCKET', secret: false },
        { name: 'DOCKER_SSH_HOST', secret: false },
        { name: 'DOCKER_SSH_PORT', secret: false },
        { name: 'DOCKER_SSH_USER', secret: false },
        { name: 'DOCKER_SSH_PASSWORD', secret: true },
        { name: 'DOCKER_SSH_PRIVATE_KEY', secret: true },
        { name: 'DOCKER_SSH_PASSPHRASE', secret: true },
        { name: 'DOCKER_SSH_HOST_KEY', secret: false },
        { name: 'DOCKER_SSH_SOCKET', secret: false },
        { name: 'DOCKER_HOST_URL', secret: false },
        { name: 'DOCKER_TLS_CA', secret: false },
        { name: 'DOCKER_TLS_CERT', secret: false },
        { name: 'DOCKER_TLS_KEY', secret: true },
      ],
      reads: ['Engine version and host information', 'Containers, images, volumes and networks', 'A container\'s configuration (sensitive environment values masked), logs and one stats sample'],
      cost: { level: 'free', summary: 'Reads of the Docker Engine API on this computer or your network; no cloud cost. Access to a Docker socket is root on that host: KUA only reads.' },
    },
    async status() {
      const count = (await listProfiles()).filter(profile => profile.provider === 'docker').length;
      return count ? { state: 'connected', detail: `${count} host${count === 1 ? '' : 's'}` } : { state: 'unavailable', detail: 'no Docker host' };
    },
  };
}

const MYSQL_PLUGIN_ID = 'mysql';

/**
 * Databases (#531, epics #535 and #552): MySQL, MariaDB, PostgreSQL, Redis, MongoDB, SQLite,
 * DynamoDB and Firestore connections. Its id stays "mysql", as stored settings and profiles name it. What an AI
 * agent may do is a level per connection (lib/mysql/policy.js), off until the person raises it.
 * Off until the person turns the plugin on.
 */
function mysqlPlugin({ listProfiles }) {
  return {
    manifest: {
      manifestVersion: 1,
      id: MYSQL_PLUGIN_ID,
      name: 'Databases',
      description: 'MySQL, MariaDB, PostgreSQL, Redis and Valkey, MongoDB, SQLite, DynamoDB and Firestore connections, also imported from RDS, Cloud SQL, ElastiCache, MemoryDB and Memorystore: structure, health, the advisor and a workspace with an SQL editor and a data viewer, with its connections in Architecture and KUApps. Read-only by default; what AI agents may do (structure, reads, changes you approve) is set per connection.',
      version: '1.0.0',
      contractVersion: 1,
      category: 'provider',
      capabilities: { discovery: true, enrichment: false, relationshipEvidence: false, telemetry: false, historicalSearch: false, findings: false },
      resourceTypes: [],
      credentialFields: [
        { name: 'MYSQL_HOST', secret: false },
        { name: 'MYSQL_PORT', secret: false },
        { name: 'MYSQL_USER', secret: false },
        { name: 'MYSQL_PASSWORD', secret: true },
        { name: 'MYSQL_TLS', secret: false },
        { name: 'MYSQL_CA_PEM', secret: false },
        { name: 'MYSQL_AI_LEVEL', secret: false },
        { name: 'MYSQL_ENVIRONMENT', secret: false },
      ],
      reads: ['Schemas, tables, collections, keys, columns and indexes', 'Server status, variables and metrics', 'Processes and operations without their statement text', 'Lock waits and slow queries, normalized', 'DynamoDB tables from calls AWS does not bill', 'Firestore indexes and TTL policies, and its root collections (one billed read)'],
      cost: { level: 'free', summary: 'Short sessions from this computer to your servers; no cloud cost. Use a read-only user for each connection, never root. DynamoDB item reads and Firestore document reads at agent level 2 are billed by AWS and Google, with their cost shown in each answer.' },
    },
    async status() {
      const count = (await listProfiles()).filter(profile => profile.provider === 'mysql').length;
      return count ? { state: 'connected', detail: `${count} connection${count === 1 ? '' : 's'}` } : { state: 'unavailable', detail: 'no database connection' };
    },
  };
}

module.exports = { DOCKER_PLUGIN_ID, MYSQL_PLUGIN_ID, PROXMOX_PLUGIN_ID, VERCEL_PLUGIN_ID, dockerPlugin, githubCicdPlugin, mysqlPlugin, proxmoxPlugin, vercelPlugin };
