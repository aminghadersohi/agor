/** PostgreSQL non-owner RLS proof for LAN federation peers and session links. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateId } from '../lib/ids';
import type { FederationPeerID, UserID } from '../types';
import { createDatabase, type Database } from './client';
import { select } from './database-wrapper';
import { initializeDatabase } from './migrate';
import { FederationPeerRepository, FederationSessionLinkRepository } from './repositories';
import { federationPeers } from './schema';
import { runWithSystemDatabaseScope, runWithTenantDatabaseScope } from './tenant-scope';

const postgresUrl = process.env.AGOR_TEST_POSTGRES_URL;
const enabled = process.env.AGOR_DB_DIALECT === 'postgresql';
const KEY = 'agor_sk_federation_rls_probe_key';

async function seed(db: Database, tenantId: string, linkDueAt: Date) {
  return runWithTenantDatabaseScope(db, tenantId, async (scoped) => {
    const peer = await new FederationPeerRepository(scoped).create({
      name: 'peer',
      base_url: 'http://peer.invalid:3030',
      alternate_base_urls: [`http://${tenantId}.invalid:3030`],
      api_key: KEY,
      created_by: generateId() as UserID,
    });
    const links = new FederationSessionLinkRepository(scoped);
    const link = await links.create(
      {
        peer_id: peer.peer_id as FederationPeerID,
        local_branch_id: null,
        local_board_id: null,
        remote_repo_id: 'remote-repo',
        remote_branch_id: 'remote-branch',
        remote_session_id: generateId(),
        remote_task_id: generateId(),
        remote_url: 'http://peer.invalid/ui/s/x/',
        title: `private-${tenantId}`,
        created_by: generateId() as UserID,
      },
      linkDueAt
    );
    return { peer, link };
  });
}

describe.skipIf(!postgresUrl || !enabled)('Federation RLS (PostgreSQL)', () => {
  let db: Database;

  beforeAll(async () => {
    db = createDatabase({ dialect: 'postgresql', url: postgresUrl! });
    await initializeDatabase(db);
  });

  afterAll(async () => {
    await (db as Database & { $client: { end: () => Promise<void> } }).$client.end();
  });

  it('never reveals another tenant peer, key or link', async () => {
    const tenantA = `fed-a-${generateId()}`;
    const tenantB = `fed-b-${generateId()}`;
    const a = await seed(db, tenantA, new Date());
    const b = await seed(db, tenantB, new Date());
    await runWithTenantDatabaseScope(db, tenantA, async (scoped) => {
      const peers = new FederationPeerRepository(scoped);
      expect((await peers.findAll()).map((peer) => peer.peer_id)).toEqual([a.peer.peer_id]);
      expect(await peers.findById(b.peer.peer_id)).toBeNull();
      expect(await peers.getApiKey(b.peer.peer_id)).toBeNull();
      // Same peer name in two tenants is allowed: uniqueness is per tenant.
      expect(await peers.findByName('peer')).toMatchObject({ peer_id: a.peer.peer_id });
      const links = new FederationSessionLinkRepository(scoped);
      expect(await links.findById(b.link.link_id)).toBeNull();
      expect((await links.find()).map((link) => link.link_id)).toEqual([a.link.link_id]);
      // Cross-tenant writes are invisible no-ops, never edits of the other tenant.
      await links.recordPoll(b.link.link_id, {
        status: 'failed',
        last_error: 'probe',
        next_poll_at: null,
      });
      expect((await peers.findById(a.peer.peer_id))?.alternate_base_urls).toEqual([
        `http://${tenantA}.invalid:3030`,
      ]);
      expect(
        await peers.update(b.peer.peer_id, { alternate_base_urls: ['http://probe.invalid'] })
      ).toBeNull();
      expect(await new FederationPeerRepository(scoped).remove(b.peer.peer_id)).toBe(false);
    });
    await runWithTenantDatabaseScope(db, tenantB, async (scoped) => {
      expect(
        await new FederationSessionLinkRepository(scoped).findById(b.link.link_id)
      ).toMatchObject({ status: 'dispatched' });
      const peers = new FederationPeerRepository(scoped);
      expect(await peers.getApiKey(b.peer.peer_id)).toBe(KEY);
      expect((await peers.findById(b.peer.peer_id))?.alternate_base_urls).toEqual([
        `http://${tenantB}.invalid:3030`,
      ]);
    });
  });

  it('system discovery sees only due link routing refs and never peers', async () => {
    const tenantId = `fed-disc-${generateId()}`;
    const due = await seed(db, tenantId, new Date(Date.now() - 1_000));
    const later = await runWithTenantDatabaseScope(db, tenantId, (scoped) =>
      new FederationSessionLinkRepository(scoped).create(
        {
          peer_id: due.peer.peer_id as FederationPeerID,
          local_branch_id: null,
          local_board_id: null,
          remote_repo_id: 'r',
          remote_branch_id: 'b',
          remote_session_id: generateId(),
          remote_task_id: generateId(),
          remote_url: 'http://peer.invalid/ui/s/y/',
          title: null,
          created_by: generateId() as UserID,
        },
        new Date(Date.now() + 60 * 60_000)
      )
    );
    const discovered = await runWithSystemDatabaseScope(
      db,
      'Federation discovery test',
      async (systemDb) => ({
        refs: await new FederationSessionLinkRepository(systemDb).findDueRefs(new Date()),
        peers: await select(systemDb).from(federationPeers).all(),
      }),
      { capability: 'federation_link_discovery' }
    );
    expect(discovered.refs).toContainEqual({ link_id: due.link.link_id, tenant_id: tenantId });
    expect(discovered.refs.map((ref) => ref.link_id)).not.toContain(later.link_id);
    expect(JSON.stringify(discovered.refs)).not.toContain(`private-${tenantId}`);
    expect(discovered.peers).toEqual([]);

    const otherCapability = await runWithSystemDatabaseScope(
      db,
      'Federation discovery wrong capability',
      (systemDb) => new FederationSessionLinkRepository(systemDb).findDueRefs(new Date()),
      { capability: 'scheduler_discovery' }
    );
    expect(otherCapability).toEqual([]);
  });
});
