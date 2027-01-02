import type { AgorClient, FederationPeer, FederationPeerCreate, User } from '@agor-live/client';
import { hasMinimumRole, MAX_FEDERATION_ALTERNATE_URLS, ROLES, shortId } from '@agor-live/client';
import {
  DeleteOutlined,
  EditOutlined,
  ExportOutlined,
  MinusCircleOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { refreshFederation, useFederation } from '../../hooks/useFederation';
import { useThemedMessage } from '../../utils/message';
import {
  cleanupStateColor,
  cleanupStateLabel,
  formatPeerCapacity,
  linkStatusColor,
} from '../Federation/federationPresentation';
import { FIELD_WIDTHS } from './panelPrimitives';

interface FederationTabProps {
  client: AgorClient | null;
  currentUser?: User | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function PeerStatus({ peer }: { peer: FederationPeer }) {
  const status = peer.last_status;
  if (!status) return <Tag>Not tested</Tag>;
  if (!status.ok) {
    return (
      <Space direction="vertical" size={0}>
        <Tag color="error">{status.error_code ?? 'error'}</Tag>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {status.error}
        </Typography.Text>
      </Space>
    );
  }
  return (
    <Space direction="vertical" size={0}>
      <Tag color="success">Reachable</Tag>
      {status.capacity && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {status.capacity.hostname}: {formatPeerCapacity(status.capacity)}
        </Typography.Text>
      )}
    </Space>
  );
}

/** Every configured address, which one is in use, and how each did in the last test. */
function PeerAddresses({ peer }: { peer: FederationPeer }) {
  const tested = new Map(
    (peer.last_status?.addresses ?? []).map((result) => [result.base_url, result] as const)
  );
  return (
    <>
      {[peer.base_url, ...peer.alternate_base_urls].map((address) => {
        const result = tested.get(address);
        return (
          <Flex key={address} gap={4} align="center" wrap>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {address}
            </Typography.Text>
            {address === peer.active_base_url && <Tag color="processing">In use</Tag>}
            {result && (
              <Tag color={result.ok ? 'success' : 'error'} title={result.error}>
                {result.ok ? 'OK' : (result.error ?? result.error_code ?? 'Failed')}
              </Tag>
            )}
          </Flex>
        );
      })}
    </>
  );
}

/** Adds a peer, or edits `peer` when given. A blank key keeps the stored one. */
function PeerModal({
  client,
  peer,
  onClose,
}: {
  client: AgorClient;
  peer: FederationPeer | null;
  onClose: () => void;
}) {
  const [form] = Form.useForm<FederationPeerCreate>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { showSuccess } = useThemedMessage();
  const save = async () => {
    const values = await form.validateFields();
    setSaving(true);
    setError(null);
    const { api_key, ...rest } = values;
    const fields = {
      ...rest,
      alternate_base_urls: (values.alternate_base_urls ?? []).filter(Boolean),
      ui_url: values.ui_url || null,
      remote_board_id: values.remote_board_id || null,
    };
    try {
      const saved = peer
        ? await client
            .service('federation-peers')
            .patch(peer.peer_id, { ...fields, ...(api_key ? { api_key } : {}) })
        : await client.service('federation-peers').create({ ...fields, api_key });
      showSuccess(peer ? `Saved peer ${saved.name}` : `Added peer ${saved.name}`);
      // Probe straight away so the table shows reachability and capacity.
      if (saved.enabled) await client.service(`federation-peers/${saved.peer_id}/test`).create({});
      await refreshFederation(client);
      onClose();
    } catch (saveError) {
      setError(errorMessage(saveError));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      title={peer ? `Edit ${peer.name}` : 'Add federation peer'}
      open
      onOk={() => void save()}
      onCancel={onClose}
      okText={peer ? 'Save and test' : 'Add and test'}
      okButtonProps={{ loading: saving }}
    >
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
      <Form
        form={form}
        layout="vertical"
        initialValues={
          peer
            ? {
                name: peer.name,
                base_url: peer.base_url,
                alternate_base_urls: peer.alternate_base_urls,
                ui_url: peer.ui_url,
                remote_board_id: peer.remote_board_id,
              }
            : undefined
        }
      >
        <Form.Item name="name" label="Name" rules={[{ required: true, message: 'Name the peer' }]}>
          <Input placeholder="macbook" style={FIELD_WIDTHS.short} />
        </Form.Item>
        <Form.Item
          name="base_url"
          label="Daemon URL"
          extra="The peer daemon as reachable from this host, e.g. http://macbook.local:3030"
          rules={[{ required: true, message: 'Enter the peer daemon URL' }]}
        >
          <Input placeholder="http://macbook.local:3030" />
        </Form.Item>
        <Form.Item
          label="Alternate daemon URLs (optional)"
          extra="Other addresses of the same daemon, such as its VPN address. Tried in order when the daemon URL does not answer. The API key is sent to whichever one is in use."
        >
          <Form.List name="alternate_base_urls">
            {(fields, { add, remove }) => (
              <Flex vertical gap="small">
                {fields.map((field, index) => (
                  <Flex key={field.key} gap="small">
                    <Form.Item name={field.name} noStyle>
                      <Input
                        placeholder="http://macbook.vpn.example:3030"
                        aria-label={`Alternate URL ${index + 1}`}
                      />
                    </Form.Item>
                    <Button
                      type="text"
                      icon={<MinusCircleOutlined />}
                      aria-label={`Remove alternate URL ${index + 1}`}
                      onClick={() => remove(field.name)}
                    />
                  </Flex>
                ))}
                {fields.length < MAX_FEDERATION_ALTERNATE_URLS && (
                  <Button
                    type="dashed"
                    icon={<PlusOutlined />}
                    onClick={() => add('')}
                    style={FIELD_WIDTHS.short}
                  >
                    Add address
                  </Button>
                )}
              </Flex>
            )}
          </Form.List>
        </Form.Item>
        <Form.Item
          name="api_key"
          label="API key"
          extra={
            peer
              ? 'Leave blank to keep the stored key.'
              : "An admin's personal API key (agor_sk_…) created on the peer. Stored encrypted; never shown again."
          }
          rules={[{ required: !peer, message: 'Paste an agor_sk_ key from the peer' }]}
        >
          <Input.Password autoComplete="off" style={FIELD_WIDTHS.short} />
        </Form.Item>
        <Form.Item
          name="ui_url"
          label="UI URL (optional)"
          extra="Where remote session links should open, if it differs from the daemon URL. Alternate addresses reuse its scheme and port."
        >
          <Input placeholder="http://macbook.local:5173" />
        </Form.Item>
        <Form.Item
          name="remote_board_id"
          label="Board on the peer (optional)"
          extra="Board ID that dispatched branches land on. Defaults to the peer's first board."
        >
          <Input style={FIELD_WIDTHS.short} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

/** Admin pane: register peer daemons, test them, and see sessions handed to them. */
export function FederationTab({ client, currentUser }: FederationTabProps) {
  const isAdmin = hasMinimumRole(currentUser?.role, ROLES.ADMIN);
  const { available, peers, links } = useFederation(client, isAdmin);
  const [editor, setEditor] = useState<{ peer: FederationPeer | null } | null>(null);
  const [busyPeer, setBusyPeer] = useState<string | null>(null);
  const { showError, showSuccess } = useThemedMessage();
  const peerNames = useMemo(
    () => new Map(peers.map((peer) => [peer.peer_id, peer.name] as const)),
    [peers]
  );

  useEffect(() => {
    if (client && isAdmin) void refreshFederation(client);
  }, [client, isAdmin]);

  const run = useCallback(
    async (peerId: string, action: () => Promise<unknown>, success?: string) => {
      if (!client) return;
      setBusyPeer(peerId);
      try {
        await action();
        if (success) showSuccess(success);
      } catch (error) {
        showError(errorMessage(error));
      } finally {
        await refreshFederation(client);
        setBusyPeer(null);
      }
    },
    [client, showError, showSuccess]
  );

  if (!client || !isAdmin) return null;

  return (
    <Flex vertical gap="middle">
      <Typography.Title level={3}>Federation</Typography.Title>
      <Typography.Paragraph type="secondary">
        Hand work to another Agor daemon on your network when this host is busy. Each peer needs the
        same repository registered; this host polls peers for session status (no inbound connections
        required).
      </Typography.Paragraph>
      <Card
        title="Peers"
        extra={
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setEditor({ peer: null })}>
            Add peer
          </Button>
        }
      >
        <Table
          rowKey="peer_id"
          size="small"
          pagination={false}
          loading={!available}
          dataSource={peers}
          locale={{ emptyText: 'No peers yet' }}
          columns={[
            {
              title: 'Peer',
              key: 'peer',
              render: (_, peer) => (
                <Space direction="vertical" size={0}>
                  <Typography.Text strong>{peer.name}</Typography.Text>
                  <PeerAddresses peer={peer} />
                  {peer.api_key_hint && (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      key …{peer.api_key_hint}
                    </Typography.Text>
                  )}
                </Space>
              ),
            },
            { title: 'Status', key: 'status', render: (_, peer) => <PeerStatus peer={peer} /> },
            {
              title: 'Enabled',
              key: 'enabled',
              render: (_, peer) => (
                <Switch
                  checked={peer.enabled}
                  loading={busyPeer === peer.peer_id}
                  aria-label={`Enable ${peer.name}`}
                  onChange={(enabled) =>
                    void run(peer.peer_id, () =>
                      client.service('federation-peers').patch(peer.peer_id, { enabled })
                    )
                  }
                />
              ),
            },
            {
              title: '',
              key: 'actions',
              align: 'right',
              render: (_, peer) => (
                <Space>
                  <Button
                    size="small"
                    icon={<ThunderboltOutlined />}
                    disabled={!peer.enabled || busyPeer === peer.peer_id}
                    onClick={() =>
                      void run(
                        peer.peer_id,
                        async () => {
                          const status = await client
                            .service(`federation-peers/${peer.peer_id}/test`)
                            .create({});
                          if (!status.ok) throw new Error(status.error ?? 'Peer test failed');
                        },
                        `${peer.name} is reachable`
                      )
                    }
                  >
                    Test
                  </Button>
                  <Button
                    size="small"
                    icon={<EditOutlined />}
                    aria-label={`Edit ${peer.name}`}
                    onClick={() => setEditor({ peer })}
                  />
                  <Popconfirm
                    title={`Remove ${peer.name}?`}
                    description="Remote sessions keep running on the peer; local links are removed."
                    okText="Remove"
                    okButtonProps={{ danger: true }}
                    onConfirm={() =>
                      run(
                        peer.peer_id,
                        () => client.service('federation-peers').remove(peer.peer_id),
                        `Removed ${peer.name}`
                      )
                    }
                  >
                    <Button
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      aria-label={`Remove ${peer.name}`}
                    />
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </Card>
      <Card title="Sessions on peers">
        <Table
          rowKey="link_id"
          size="small"
          pagination={{ pageSize: 10, hideOnSinglePage: true }}
          dataSource={links}
          locale={{ emptyText: 'Nothing handed to a peer yet' }}
          columns={[
            {
              title: 'Session',
              key: 'title',
              render: (_, link) => link.title ?? shortId(link.remote_session_id),
            },
            {
              title: 'Peer',
              key: 'peer',
              render: (_, link) => peerNames.get(link.peer_id) ?? 'removed peer',
            },
            {
              title: 'Status',
              key: 'status',
              render: (_, link) => (
                <Space direction="vertical" size={0}>
                  <Tag color={linkStatusColor(link.status)}>{link.status}</Tag>
                  {link.last_error && (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {link.last_error}
                    </Typography.Text>
                  )}
                </Space>
              ),
            },
            {
              title: 'Peer branch',
              key: 'cleanup',
              render: (_, link) =>
                link.cleanup_state ? (
                  <Space direction="vertical" size={0}>
                    <Tag color={cleanupStateColor(link.cleanup_state)}>
                      {cleanupStateLabel(link.cleanup_state)}
                    </Tag>
                    {link.cleanup_reason && (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {link.cleanup_reason}
                      </Typography.Text>
                    )}
                  </Space>
                ) : (
                  <Typography.Text type="secondary">—</Typography.Text>
                ),
            },
            {
              title: '',
              key: 'open',
              align: 'right',
              render: (_, link) => (
                <Typography.Link href={link.remote_url} target="_blank" rel="noreferrer">
                  Open <ExportOutlined />
                </Typography.Link>
              ),
            },
          ]}
        />
      </Card>
      {editor && <PeerModal client={client} peer={editor.peer} onClose={() => setEditor(null)} />}
    </Flex>
  );
}
