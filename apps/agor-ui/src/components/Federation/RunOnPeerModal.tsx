import type { AgorClient, FederationPeer } from '@agor-live/client';
import { Alert, Form, Input, Modal, Select, Typography } from 'antd';
import { useState } from 'react';
import { refreshFederation } from '../../hooks/useFederation';
import { useThemedMessage } from '../../utils/message';
import { formatPeerCapacity } from './federationPresentation';

interface RunOnPeerModalProps {
  client: AgorClient;
  open: boolean;
  branchId: string;
  branchName: string;
  peers: FederationPeer[];
  onClose: () => void;
  afterClose?: () => void;
}

interface RunOnPeerValues {
  peer_id: string;
  prompt: string;
  title?: string;
  source_branch?: string;
}

/** Hands one prompt to a federation peer: same repo (by remote URL), same git ref. */
export function RunOnPeerModal({
  client,
  open,
  branchId,
  branchName,
  peers,
  onClose,
  afterClose,
}: RunOnPeerModalProps) {
  const [form] = Form.useForm<RunOnPeerValues>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { showSuccess } = useThemedMessage();
  const enabledPeers = peers.filter((peer) => peer.enabled);

  const submit = async () => {
    const values = await form.validateFields();
    setSubmitting(true);
    setError(null);
    try {
      const link = await client.service('federation/dispatch').create({
        peer_id: values.peer_id as FederationPeer['peer_id'],
        branch_id: branchId as never,
        prompt: values.prompt,
        ...(values.title ? { title: values.title } : {}),
        ...(values.source_branch ? { source_branch: values.source_branch } : {}),
      });
      void refreshFederation(client);
      const peerName = peers.find((peer) => peer.peer_id === values.peer_id)?.name ?? 'peer';
      showSuccess(
        <span>
          Started on {peerName}.{' '}
          <Typography.Link href={link.remote_url} target="_blank" rel="noreferrer">
            Open remote session
          </Typography.Link>
        </span>
      );
      form.resetFields();
      onClose();
    } catch (dispatchError) {
      setError(dispatchError instanceof Error ? dispatchError.message : String(dispatchError));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={`Run "${branchName}" on a peer`}
      open={open}
      onOk={() => void submit()}
      onCancel={onClose}
      afterClose={afterClose}
      okText="Run on peer"
      okButtonProps={{ loading: submitting, disabled: enabledPeers.length === 0 }}
      destroyOnHidden
    >
      <Typography.Paragraph type="secondary">
        The peer must already have this repository. It creates a branch from the same git ref
        (pushed to the remote) and starts a session with your prompt.
      </Typography.Paragraph>
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
      <Form form={form} layout="vertical" initialValues={{ peer_id: enabledPeers[0]?.peer_id }}>
        <Form.Item
          name="peer_id"
          label="Peer"
          rules={[{ required: true, message: 'Choose a peer' }]}
        >
          <Select
            options={enabledPeers.map((peer) => ({
              value: peer.peer_id,
              label: `${peer.name}${peer.last_status?.capacity ? ` — ${formatPeerCapacity(peer.last_status.capacity)}` : ''}`,
            }))}
            placeholder="No enabled peers"
          />
        </Form.Item>
        <Form.Item
          name="prompt"
          label="Prompt"
          rules={[{ required: true, whitespace: true, message: 'Enter a prompt' }]}
        >
          <Input.TextArea autoSize={{ minRows: 4, maxRows: 12 }} />
        </Form.Item>
        <Form.Item name="title" label="Session title (optional)">
          <Input />
        </Form.Item>
        <Form.Item
          name="source_branch"
          label="Base ref on the peer (optional)"
          extra="Defaults to this branch's git ref."
        >
          <Input placeholder="origin/main" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
