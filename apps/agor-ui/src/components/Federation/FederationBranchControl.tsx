import type { AgorClient } from '@agor-live/client';
import { CloudServerOutlined, ExportOutlined } from '@ant-design/icons';
import { Badge, Button, Flex, List, Popover, Tag, Typography } from 'antd';
import { useMemo, useState } from 'react';
import { useFederation } from '../../hooks/useFederation';
import { isActiveLinkStatus, linkStatusColor } from './federationPresentation';
import { RunOnPeerModal } from './RunOnPeerModal';

interface FederationBranchControlProps {
  client: AgorClient | null;
  branchId: string;
  branchName: string;
  /** False when the viewer is known not to be an admin: renders nothing and never polls. */
  enabled: boolean;
  disabled?: boolean;
}

/**
 * Branch-card affordance for LAN federation: a badge of Sessions this branch
 * handed to peers (each linking to the peer UI) and a "Run on peer" action.
 * Renders nothing until at least one peer is configured.
 */
export function FederationBranchControl({
  client,
  branchId,
  branchName,
  enabled,
  disabled,
}: FederationBranchControlProps) {
  const { available, peers, links } = useFederation(client, enabled);
  const [modalMounted, setModalMounted] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const branchLinks = useMemo(
    () => links.filter((link) => link.local_branch_id === branchId),
    [links, branchId]
  );
  const peerNames = useMemo(
    () => new Map(peers.map((peer) => [peer.peer_id, peer.name] as const)),
    [peers]
  );
  if (!client || !available || peers.length === 0) return null;
  const activeCount = branchLinks.filter((link) => isActiveLinkStatus(link.status)).length;

  const content = (
    <Flex vertical gap="small" style={{ maxWidth: 360 }}>
      {branchLinks.length === 0 ? (
        <Typography.Text type="secondary">No sessions handed to peers yet.</Typography.Text>
      ) : (
        <List
          size="small"
          dataSource={branchLinks.slice(0, 8)}
          renderItem={(link) => (
            <List.Item
              extra={
                <Typography.Link
                  href={link.remote_url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open remote session on ${peerNames.get(link.peer_id) ?? 'peer'}`}
                >
                  <ExportOutlined />
                </Typography.Link>
              }
            >
              <Flex vertical style={{ minWidth: 0 }}>
                <Typography.Text ellipsis={{ tooltip: link.title ?? undefined }}>
                  {link.title ?? `Session on ${peerNames.get(link.peer_id) ?? 'peer'}`}
                </Typography.Text>
                <Flex gap={4} align="center">
                  <Tag color={linkStatusColor(link.status)}>{link.status}</Tag>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {peerNames.get(link.peer_id) ?? 'removed peer'}
                  </Typography.Text>
                </Flex>
              </Flex>
            </List.Item>
          )}
        />
      )}
      <Button
        size="small"
        icon={<CloudServerOutlined />}
        disabled={disabled}
        onClick={() => {
          setModalMounted(true);
          setModalOpen(true);
        }}
      >
        Run on peer…
      </Button>
    </Flex>
  );

  return (
    <>
      {/* Stop clicks at this boundary (not on the button) so the Popover trigger still fires. */}
      <span
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <Popover title="Federation" content={content} trigger="click">
          <Badge count={activeCount} size="small" offset={[-2, 2]}>
            <Button
              type="text"
              size="small"
              icon={<CloudServerOutlined />}
              aria-label={
                activeCount > 0
                  ? `Federation: ${activeCount} active session${activeCount === 1 ? '' : 's'} on peers`
                  : 'Federation: run on a peer'
              }
              title="Federation"
            />
          </Badge>
        </Popover>
      </span>
      {modalMounted && (
        <RunOnPeerModal
          client={client}
          open={modalOpen}
          branchId={branchId}
          branchName={branchName}
          peers={peers}
          onClose={() => setModalOpen(false)}
          afterClose={() => setModalMounted(false)}
        />
      )}
    </>
  );
}
