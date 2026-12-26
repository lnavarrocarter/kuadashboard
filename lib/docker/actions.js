'use strict';
/**
 * lib/docker/actions.js
 * Actions on a Docker host (#198): start, stop, restart and remove one container, and a cleanup
 * that removes stopped containers, untagged images and unused volumes.
 *
 * Two ways in, one execution:
 *   - the person, from the Docker view of the desktop app, after a confirmation (routes/docker.js
 *     POST /actions/run). Removing a container needs its name typed;
 *   - an AI agent proposes the action through MCP (POST /actions). It is kept as a pending request
 *     until the person approves it in the desktop app (POST /actions/:id/approve) or rejects it.
 *     An agent never runs an action itself, whatever the host allows it to read.
 *
 * What runs is what the person saw:
 *   - a container action names the container by its id: a container recreated with the same name
 *     since the request is a different one, and the request fails;
 *   - a cleanup lists the items it removes. It never calls a prune endpoint (which removes whatever
 *     is unused when it runs): each listed item is checked again and removed by itself, without
 *     force, so the engine refuses a container that started, an image a container uses or a volume
 *     that was mounted meanwhile. Those are reported as skipped.
 *
 * Every action, proposal, approval and rejection is recorded in the audit log (category docker).
 */

const crypto = require('crypto');

const ACTIONS = ['start', 'stop', 'restart', 'remove', 'cleanup'];
const CLEANUP_KINDS = ['containers', 'images', 'volumes'];
const STOPPED = new Set(['exited', 'created', 'dead']);
const PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING = 20;
const MAX_ITEMS = 200;

const fail = (kind, message, extra = {}) => Object.assign(new Error(message), { kind, ...extra });
const nameOf = raw => String(raw?.Name || raw?.Names?.[0] || raw?.Id || '').replace(/^\//, '');
const guarded = async fn => { try { return await fn(); } catch { return null; } };

/** One container as an action sees it: by id, with its state. */
async function inspectContainer(read, ref) {
  const raw = await read('container', { id: String(ref || '') });
  return {
    id: raw.Id,
    name: nameOf(raw),
    image: raw.Config?.Image || null,
    state: raw.State?.Status || null,
    running: Boolean(raw.State?.Running),
    compose: raw.Config?.Labels?.['com.docker.compose.project'] || null,
  };
}

/** Refuses an action the container's state does not allow, with what to do instead. */
function checkState(action, target) {
  if (action === 'start' && target.running) throw fail('conflict', `${target.name} is already running`);
  if (action === 'stop' && !target.running) throw fail('conflict', `${target.name} is not running (${target.state})`);
  if (action === 'remove' && target.running) throw fail('conflict', `${target.name} is running: stop it before removing it`);
}

/**
 * What a cleanup of these kinds would remove now: stopped containers, untagged images no container
 * uses (stopped ones count) and volumes no container mounts. Sizes from /system/df when it answers.
 */
async function cleanupCandidates(read, kinds = CLEANUP_KINDS) {
  const wanted = new Set(kinds.filter(kind => CLEANUP_KINDS.includes(kind)));
  if (!wanted.size) throw fail('invalid_request', `Choose what to clean up: ${CLEANUP_KINDS.join(', ')}`);
  const containers = await read('containers');
  const [images, volumes, df] = await Promise.all([
    wanted.has('images') ? read('images') : [],
    wanted.has('volumes') ? read('volumes') : { Volumes: [] },
    guarded(() => read('df')),
  ]);
  // Older engines answer Containers and Volumes; newer ones (Docker API 1.52, Podman 6) ContainerUsage.Items and VolumeUsage.Items.
  const containerSize = new Map((df?.Containers || df?.ContainerUsage?.Items || []).map(item => [item.Id, item.SizeRw ?? null]));
  const volumeUsage = new Map((df?.Volumes || df?.VolumeUsage?.Items || []).map(item => [item.Name, item.UsageData || null]));
  const usedImages = new Set(containers.map(container => container.ImageID));
  const mounted = new Set(containers.flatMap(container => (container.Mounts || []).filter(mount => mount.Type === 'volume').map(mount => mount.Name)));

  const result = { containers: [], images: [], volumes: [] };
  if (wanted.has('containers')) {
    result.containers = containers.filter(container => STOPPED.has(container.State)).slice(0, MAX_ITEMS).map(container => ({
      id: container.Id, name: nameOf(container), image: container.Image || null, status: container.Status || container.State, sizeBytes: containerSize.get(container.Id) ?? null,
    }));
  }
  if (wanted.has('images')) {
    result.images = images.filter(image => !(image.RepoTags || []).some(tag => tag && tag !== '<none>:<none>') && !usedImages.has(image.Id))
      .slice(0, MAX_ITEMS).map(image => ({ id: image.Id, shortId: String(image.Id).replace(/^sha256:/, '').slice(0, 12), sizeBytes: image.Size ?? null, created: image.Created ? new Date(image.Created * 1000).toISOString() : null }));
  }
  if (wanted.has('volumes')) {
    result.volumes = (volumes.Volumes || []).filter(volume => !mounted.has(volume.Name) && !(volumeUsage.get(volume.Name)?.RefCount > 0))
      .slice(0, MAX_ITEMS).map(volume => ({ name: volume.Name, driver: volume.Driver || null, compose: volume.Labels?.['com.docker.compose.project'] || null, sizeBytes: volumeUsage.get(volume.Name)?.Size ?? null }));
  }
  return { ...result, bytes: bytesOf(result) };
}

const bytesOf = items => [...items.containers, ...items.images, ...items.volumes].reduce((sum, item) => sum + (item.sizeBytes > 0 ? item.sizeBytes : 0), 0);

/** Keeps only the items of `chosen` that are also candidates now. */
function pick(candidates, chosen) {
  const has = list => new Set((list || []).map(String));
  const ids = { containers: has(chosen.containers), images: has(chosen.images), volumes: has(chosen.volumes) };
  const items = {
    containers: candidates.containers.filter(item => ids.containers.has(item.id) || ids.containers.has(item.name)),
    images: candidates.images.filter(item => ids.images.has(item.id) || ids.images.has(item.shortId)),
    volumes: candidates.volumes.filter(item => ids.volumes.has(item.name)),
  };
  return { ...items, bytes: bytesOf(items) };
}

/** Runs a container action, or removes the listed items one by one. */
async function execute(read, write, plan) {
  if (plan.action !== 'cleanup') {
    let current;
    try { current = await inspectContainer(read, plan.target.id); } catch (error) {
      if (error.kind === 'not_found') throw fail('not_found', `${plan.target.name} no longer exists on this host`);
      throw error;
    }
    if (current.id !== plan.target.id) throw fail('changed', `${plan.target.name} was recreated since the request: it is another container now`);
    checkState(plan.action, current);
    await write(plan.action === 'remove' ? 'removeContainer' : plan.action, { id: current.id });
    const after = plan.action === 'remove' ? null : await guarded(() => inspectContainer(read, current.id));
    return { status: 'applied', state: after?.state ?? (plan.action === 'remove' ? 'removed' : null) };
  }
  // Checked again now: an item that is no longer a candidate is skipped, never forced.
  const now = await cleanupCandidates(read, CLEANUP_KINDS.filter(kind => plan.items[kind]?.length));
  const done = [];
  const skipped = [];
  const remove = async (kind, item, call, input, label, still) => {
    if (!still) { skipped.push({ kind, name: label, reason: 'not unused any more' }); return; }
    try {
      await write(call, input);
      done.push({ kind, name: label, sizeBytes: item.sizeBytes ?? null });
    } catch (error) {
      skipped.push({ kind, name: label, reason: String(error.message || 'failed').slice(0, 200) });
    }
  };
  const live = { containers: new Set(now.containers.map(item => item.id)), images: new Set(now.images.map(item => item.id)), volumes: new Set(now.volumes.map(item => item.name)) };
  for (const item of plan.items.containers || []) await remove('containers', item, 'removeContainer', { id: item.id }, item.name, live.containers.has(item.id));
  for (const item of plan.items.images || []) await remove('images', item, 'removeImage', { id: item.id }, item.shortId, live.images.has(item.id));
  for (const item of plan.items.volumes || []) await remove('volumes', item, 'removeVolume', { name: item.name }, item.name, live.volumes.has(item.name));
  const freedBytes = done.reduce((sum, item) => sum + (item.sizeBytes > 0 ? item.sizeBytes : 0), 0);
  return { status: skipped.length ? (done.length ? 'partial' : 'failed') : 'applied', removed: done, skipped, freedBytes };
}

function memoryStore() {
  const plans = new Map();
  return { list: () => [...plans.values()], get: id => plans.get(id) || null, save: plan => (plans.set(plan.id, plan), plan) };
}

/**
 * @param open   profileId → { client, hostName }: the host's client (routes/docker.js)
 * @param store  plan store (lib/mysql/changes.js createFileStore, its own file)
 * @param audit  { log } (lib/auditLog.js)
 */
function createDockerActions({ open, store = memoryStore(), audit = null, now = () => Date.now() }) {
  const record = (action, details, level = 'info') => {
    try { audit?.log({ category: 'docker', action, resource: details.profileId || '', context: 'docker', level, details }); } catch { /* the audit log never blocks an action */ }
  };
  const summary = plan => ({ profileId: plan.profileId, host: plan.hostName, action: plan.action, ...(plan.id ? { requestId: plan.id } : {}),
    ...(plan.target ? { container: plan.target.name, containerId: plan.target.id } : {}),
    ...(plan.items ? { containers: plan.items.containers.length, images: plan.items.images.length, volumes: plan.items.volumes.length, bytes: plan.items.bytes } : {}) });

  function expire(plan) {
    if (plan.status === 'pending' && now() > Date.parse(plan.expiresAt)) {
      plan.status = 'expired';
      store.save(plan);
    }
    return plan;
  }

  const checkAction = action => {
    if (!ACTIONS.includes(action)) throw fail('invalid_request', `The action is one of ${ACTIONS.join(', ')}`);
  };

  /** What an action would do now, without doing it. */
  async function preview({ profileId, action, container, kinds }) {
    checkAction(action);
    const { client, hostName } = await open(profileId);
    return client.session(async read => {
      if (action === 'cleanup') return { profileId, hostName, action, items: await cleanupCandidates(read, kinds?.length ? kinds : CLEANUP_KINDS) };
      const target = await inspectContainer(read, container);
      checkState(action, target);
      return { profileId, hostName, action, target };
    });
  }

  /** The person's action, confirmed in the desktop app: runs now. */
  async function run({ profileId, action, container, items, confirm }) {
    checkAction(action);
    const { client, hostName } = await open(profileId);
    const plan = await client.session(async (read, write) => {
      let draft;
      if (action === 'cleanup') {
        const chosen = pick(await cleanupCandidates(read, CLEANUP_KINDS.filter(kind => items?.[kind]?.length)), items || {});
        if (!chosen.containers.length && !chosen.images.length && !chosen.volumes.length) throw fail('invalid_request', 'None of the chosen items can be cleaned up now');
        draft = { profileId, hostName, action, items: chosen };
      } else {
        const target = await inspectContainer(read, container);
        if (action === 'remove' && confirm !== target.name) throw fail('confirm_required', `Type the container's name (${target.name}) to remove it`);
        draft = { profileId, hostName, action, target };
      }
      try {
        draft.outcome = await execute(read, write, draft);
      } catch (error) {
        record(`docker.${action}`, { ...summary(draft), by: 'ui', error: error.message }, 'error');
        throw error;
      }
      return draft;
    });
    record(`docker.${action}`, { ...summary(plan), by: 'ui', outcome: plan.outcome.status, ...(plan.outcome.freedBytes !== undefined ? { freedBytes: plan.outcome.freedBytes, skipped: plan.outcome.skipped.length } : {}) }, plan.outcome.status === 'applied' ? 'warning' : 'error');
    return plan;
  }

  /** An agent's request: checked and kept for the person to approve. Changes nothing. */
  async function propose({ profileId, action, container, kinds, reason, actor = 'mcp' }) {
    checkAction(action);
    const waiting = store.list().map(expire).filter(plan => plan.profileId === profileId && plan.status === 'pending').length;
    if (waiting >= MAX_PENDING) throw fail('too_many', `This host already has ${waiting} requests waiting for the user: wait until they approve or reject them`);
    const seen = await preview({ profileId, action, container, kinds });
    if (action === 'cleanup' && !seen.items.containers.length && !seen.items.images.length && !seen.items.volumes.length) throw fail('nothing_to_do', 'There is nothing to clean up on this host now');
    const plan = {
      id: crypto.randomUUID(),
      profileId,
      hostName: seen.hostName,
      action,
      ...(seen.target ? { target: seen.target } : {}),
      ...(seen.items ? { items: seen.items } : {}),
      reason: String(reason || '').slice(0, 1000),
      requestedBy: actor,
      status: 'pending',
      createdAt: new Date(now()).toISOString(),
      expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
    };
    store.save(plan);
    record('docker.request', { ...summary(plan), reason: plan.reason });
    return plan;
  }

  function get(id) {
    const plan = store.get(String(id || ''));
    if (!plan) throw fail('not_found', 'There is no Docker request with that id');
    return expire(plan);
  }

  const list = ({ status, profileId } = {}) => store.list().map(expire)
    .filter(plan => (!status || plan.status === status) && (!profileId || plan.profileId === profileId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  /** The person approved the request in the desktop app: it runs now, once. */
  async function approve(id, { by = 'desktop' } = {}) {
    const plan = get(id);
    // Approving again returns what happened the first time.
    if (plan.status !== 'pending') return plan;
    plan.status = 'applying';
    plan.decidedAt = new Date(now()).toISOString();
    plan.decidedBy = by;
    store.save(plan);
    try {
      const { client } = await open(plan.profileId);
      plan.outcome = await client.session((read, write) => execute(read, write, plan));
      plan.status = plan.outcome.status;
    } catch (error) {
      plan.status = 'failed';
      plan.outcome = { status: 'failed', error: String(error.message || 'failed').slice(0, 300), code: error.kind || 'failed' };
    }
    store.save(plan);
    record('docker.approve', { ...summary(plan), by, outcome: plan.status, ...(plan.outcome.error ? { error: plan.outcome.error } : {}) }, plan.status === 'applied' ? 'warning' : 'error');
    return plan;
  }

  function reject(id, { by = 'ui' } = {}) {
    const plan = get(id);
    if (plan.status !== 'pending') throw fail('conflict', `This request is ${plan.status}: only a pending request can be rejected`);
    Object.assign(plan, { status: 'rejected', decidedAt: new Date(now()).toISOString(), decidedBy: by });
    store.save(plan);
    record('docker.reject', { ...summary(plan), by });
    return plan;
  }

  /** A deleted host cannot approve anything: its pending requests are cancelled. */
  function forgetHost(profileId) {
    let cancelled = 0;
    for (const plan of store.list()) {
      if (plan.profileId === profileId && plan.status === 'pending') {
        Object.assign(plan, { status: 'cancelled', decidedAt: new Date(now()).toISOString(), decidedBy: 'host_deleted' });
        store.save(plan);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  return { preview, run, propose, approve, reject, get, list, forgetHost };
}

module.exports = { ACTIONS, CLEANUP_KINDS, MAX_PENDING, PLAN_TTL_MS, cleanupCandidates, checkState, createDockerActions, execute, inspectContainer, pick };
