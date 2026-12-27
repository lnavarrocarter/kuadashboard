'use strict';
/**
 * lib/architecture/hostMatch.js
 * A Docker host running in a Proxmox guest (#197): `docker-host runs_on proxmox-qemu|proxmox-lxc`
 * when they coincide. Two signals, both suggested for a person to review:
 *   - address: the address KUA reaches the engine on (its SSH or TCP host) is one of the guest's
 *     addresses (QEMU agent or LXC interfaces, #463);
 *   - hostname: the engine's hostname is the guest's name (Proxmox names an LXC by its hostname,
 *     and a VM is usually named like its hostname); only the first DNS label is compared.
 * An address shared by several guests (a Docker bridge such as 172.17.0.1 is on many) or a name
 * that repeats is ambiguous: no relationship rather than a wrong one. Used by both readers, so the
 * link appears whichever of the two is added to the map last.
 */

const GUEST_TYPES = new Set(['proxmox-qemu', 'proxmox-lxc']);
const LOOPBACK = /^(127\.|::1$|localhost$)/i;

/** A bare host from an endpoint: no brackets, no port, lowercase. */
function bareHost(value) {
  let text = String(value || '').trim().toLowerCase();
  if (!text) return '';
  const bracketed = text.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) return bracketed[1];
  if ((text.match(/:/g) || []).length === 1) text = text.replace(/:\d+$/, '');
  return text;
}

const isIp = value => /^\d{1,3}(\.\d{1,3}){3}$/.test(value) || value.includes(':');
/** The first DNS label of a name, lowercase; an IP has none. */
const shortName = value => {
  const text = bareHost(value);
  return !text || isIp(text) ? '' : text.split('.')[0];
};

function addressesOf(node) {
  return [...new Set([node.privateAddress, ...(node.endpoints || [])].map(bareHost).filter(host => host && !LOOPBACK.test(host)))];
}

/** Relationships from each Docker host to the one guest it runs in, when that guest is unambiguous. */
function matchDockerHostsToGuests(dockerHosts = [], guests = []) {
  const candidates = guests.filter(node => GUEST_TYPES.has(node.resourceType));
  const relationships = [];
  for (const host of dockerHosts.filter(node => node.resourceType === 'docker-host')) {
    const addresses = new Set(addressesOf(host).filter(isIp));
    const names = new Set([shortName(host.name), ...addressesOf(host).map(shortName)].filter(Boolean));
    const byAddress = candidates.filter(guest => addressesOf(guest).some(address => addresses.has(address)));
    const byName = candidates.filter(guest => names.has(shortName(guest.name)));
    let guest = null;
    if (byAddress.length === 1) guest = byAddress[0];
    else if (byAddress.length > 1) {
      const both = byAddress.filter(item => byName.includes(item));
      if (both.length === 1) guest = both[0];
    } else if (byName.length === 1) guest = byName[0];
    if (!guest) continue;
    const address = addressesOf(guest).find(item => addresses.has(item));
    const named = byName.includes(guest);
    const evidence = [
      ...(address ? [{ type: 'docker_guest_address', values: [host.discoveryKey, guest.discoveryKey, address] }] : []),
      ...(named ? [{ type: 'docker_guest_hostname', values: [host.discoveryKey, guest.discoveryKey, guest.name] }] : []),
    ];
    relationships.push({
      id: `host-match:${host.id}:runs_on:${guest.id}`,
      sourceNodeId: host.id,
      targetNodeId: guest.id,
      relationType: 'runs_on',
      status: 'suggested',
      confidence: address && named ? 0.97 : address ? 0.9 : 0.75,
      evidence,
    });
  }
  return relationships;
}

module.exports = { GUEST_TYPES, bareHost, matchDockerHostsToGuests, shortName };
