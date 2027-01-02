import type { AgorClient, User } from '@agor-live/client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { describe, expect, it, vi } from 'vitest';
import { FederationTab } from './FederationTab';

const PRIMARY = 'http://home.example:3030';
const ALTERNATE = 'http://vpn.example:3030';

const peer = {
  peer_id: 'peer-1',
  name: 'laptop',
  base_url: PRIMARY,
  alternate_base_urls: [ALTERNATE],
  active_base_url: ALTERNATE,
  ui_url: null,
  remote_board_id: null,
  enabled: true,
  api_key_hint: 'abcd',
  created_by: 'u',
  created_at: '',
  updated_at: '',
  last_seen_at: null,
  last_status: {
    ok: true,
    checked_at: '',
    addresses: [
      { base_url: PRIMARY, ok: false, in_use: false, error: 'Peer is unreachable' },
      { base_url: ALTERNATE, ok: true, in_use: true },
    ],
  },
};

function setup() {
  const patch = vi.fn(async () => peer);
  const test = vi.fn(async () => peer.last_status);
  const client = {
    service: (path: string) => {
      if (path === 'federation-peers') return { find: async () => [peer], patch };
      if (path === 'federation-session-links') return { find: async () => [] };
      if (path === 'federation-peers/peer-1/test') return { create: test };
      throw new Error(`unexpected ${path}`);
    },
  } as unknown as AgorClient;
  render(
    <AntApp>
      <FederationTab client={client} currentUser={{ role: 'admin' } as User} />
    </AntApp>
  );
  return { patch, test };
}

describe('FederationTab peer addresses', () => {
  it('shows every address, its last test result, and the one in use', async () => {
    setup();
    const primary = (await screen.findByText(PRIMARY)).parentElement;
    const alternate = screen.getByText(ALTERNATE).parentElement;
    expect(primary).toHaveTextContent('Peer is unreachable');
    expect(primary).not.toHaveTextContent('In use');
    expect(alternate).toHaveTextContent('In use');
    expect(alternate).toHaveTextContent('OK');
  });

  it('edits alternates without resending the stored key, then tests the peer', async () => {
    const { patch, test } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit laptop' }));
    expect(await screen.findByLabelText('Alternate URL 1')).toHaveValue(ALTERNATE);
    fireEvent.click(screen.getByRole('button', { name: /add address/i }));
    fireEvent.change(await screen.findByLabelText('Alternate URL 2'), {
      target: { value: 'http://lan2.example:3030' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save and test/i }));
    await waitFor(() => expect(test).toHaveBeenCalled());
    expect(patch).toHaveBeenCalledWith('peer-1', {
      name: 'laptop',
      base_url: PRIMARY,
      alternate_base_urls: [ALTERNATE, 'http://lan2.example:3030'],
      ui_url: null,
      remote_board_id: null,
    });
  });
});
