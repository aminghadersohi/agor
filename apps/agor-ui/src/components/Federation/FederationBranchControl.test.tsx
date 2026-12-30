import type { AgorClient } from '@agor-live/client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { describe, expect, it, vi } from 'vitest';
import { FederationBranchControl } from './FederationBranchControl';

const peer = {
  peer_id: 'peer-1',
  name: 'macbook',
  base_url: 'http://macbook.local:3030',
  ui_url: null,
  remote_board_id: null,
  enabled: true,
  api_key_hint: 'abcd',
  created_by: 'u',
  created_at: '',
  updated_at: '',
  last_seen_at: null,
  last_status: null,
};

function link(overrides: Record<string, unknown>) {
  return {
    link_id: 'l',
    peer_id: 'peer-1',
    local_branch_id: 'branch-1',
    local_board_id: null,
    remote_repo_id: 'r',
    remote_branch_id: 'b',
    remote_session_id: 's',
    remote_task_id: 't',
    remote_url: 'http://macbook.local:3030/ui/s/abc/',
    title: null,
    status: 'running',
    last_error: null,
    created_by: 'u',
    created_at: '',
    updated_at: '',
    last_polled_at: null,
    next_poll_at: null,
    ...overrides,
  };
}

function makeClient(peers: unknown[], links: unknown[]) {
  const findPeers = vi.fn(async () => peers);
  const findLinks = vi.fn(async () => links);
  const client = {
    service: (path: string) => {
      if (path === 'federation-peers') return { find: findPeers };
      if (path === 'federation-session-links') return { find: findLinks };
      throw new Error(`unexpected ${path}`);
    },
  } as unknown as AgorClient;
  return { client, findPeers, findLinks };
}

describe('FederationBranchControl', () => {
  it('never polls for a viewer known not to be an admin', () => {
    const { client, findPeers } = makeClient([peer], []);
    render(
      <AntApp>
        <FederationBranchControl
          client={client}
          branchId="branch-1"
          branchName="x"
          enabled={false}
        />
      </AntApp>
    );
    expect(screen.queryByRole('button', { name: /federation/i })).not.toBeInTheDocument();
    expect(findPeers).not.toHaveBeenCalled();
  });

  it('renders nothing until a peer exists', async () => {
    const { client, findPeers } = makeClient([], []);
    render(
      <AntApp>
        <FederationBranchControl client={client} branchId="branch-1" branchName="x" enabled />
      </AntApp>
    );
    await waitFor(() => expect(findPeers).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /federation/i })).not.toBeInTheDocument();
  });

  it("counts this branch's active remote sessions and links to the peer UI", async () => {
    const { client } = makeClient(
      [peer],
      [
        link({ link_id: 'a', title: 'Run the suite' }),
        link({ link_id: 'b', status: 'completed' }),
        link({ link_id: 'c', local_branch_id: 'other-branch' }),
      ]
    );
    render(
      <AntApp>
        <FederationBranchControl client={client} branchId="branch-1" branchName="x" enabled />
      </AntApp>
    );
    const button = await screen.findByRole('button', { name: /1 active session on peers/i });
    fireEvent.click(button);
    expect(await screen.findByText('Run the suite')).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: /open remote session on macbook/i });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('href', 'http://macbook.local:3030/ui/s/abc/');
    expect(screen.getByRole('button', { name: /run on peer/i })).toBeInTheDocument();
  });
});
