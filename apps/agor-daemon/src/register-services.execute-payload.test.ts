import type { AgorConfig } from '@agor/core/config';
import { runWithTenantContext } from '@agor/core/db';
import type { PermissionMode, Session } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: undefined as unknown as Session,
  spawnExecutor: vi.fn(),
}));

vi.mock('./services/executor-startup.js', () => ({
  prepareSessionForExecutorStart: vi.fn(async () => mocks.session),
}));
vi.mock('./utils/spawn-executor.js', async (original) => ({
  ...(await original<typeof import('./utils/spawn-executor.js')>()),
  spawnExecutor: mocks.spawnExecutor,
}));
vi.mock('@agor/core/config', async (original) => ({
  ...(await original<typeof import('@agor/core/config')>()),
  createUserProcessEnvironment: vi.fn(async () => ({})),
}));
vi.mock('@agor/core/db', async (original) => ({
  ...(await original<typeof import('@agor/core/db')>()),
  BranchRepository: class {
    findById = async () => ({
      path: (
        await vi.importActual<typeof import('@agor/core/config')>('@agor/core/config')
      ).getBranchPath('org/repo', 'branch'),
      storage_mode: 'clone',
      sdk_home: null,
    });
  },
  getMCPEgressGatewayMode: vi.fn(async () => 'off'),
}));

import { createExecuteHandler, type RegisterServicesContext } from './register-services.js';

const baseSession = {
  session_id: 'session-1',
  branch_id: 'branch-1',
  created_by: 'user-1',
  agentic_tool: 'claude-code',
  sdk_home_scope: 'execution_home',
} as Session;

type LaunchOptions = {
  config?: AgorConfig;
  fsAccess?: 'none' | 'read' | 'write';
  permissionMode?: PermissionMode;
};

function createLaunch(
  session: Session,
  { config = {}, fsAccess = 'write', permissionMode }: LaunchOptions = {}
) {
  mocks.session = session;
  mocks.spawnExecutor.mockReset();
  const ctx = {
    db: { run: vi.fn() },
    app: { get: () => undefined },
    config,
    deployment: { mode: 'standalone' },
    daemonUrl: 'http://127.0.0.1',
  } as unknown as RegisterServicesContext;
  const tasksService = {
    bindExecutorLaunchAuthority: vi.fn(async () => ({
      session_id: 'session-1',
      branch_id: 'branch-1',
      principal_user_id: 'prompt-actor',
      fs_access: fsAccess,
    })),
  };
  const sessionTokenService = { generateToken: vi.fn(async () => 'session-token') };
  const execute = createExecuteHandler(
    ctx,
    {} as never,
    sessionTokenService as never,
    tasksService as never
  );
  const launch = () =>
    runWithTenantContext('tenant-1', () =>
      execute('session-1', { taskId: 'task-1', prompt: 'hello', permissionMode }, {})
    );
  return { launch, sessionTokenService };
}

async function executePrompt(session: Session, options: LaunchOptions) {
  await createLaunch(session, options).launch();
}

async function launchPrompt(session: Session, options: LaunchOptions = {}) {
  await executePrompt(session, options);
  expect(mocks.spawnExecutor).toHaveBeenCalledOnce();
  return mocks.spawnExecutor.mock.calls[0][0].params as Record<string, unknown>;
}

describe('execute handler prompt payload', () => {
  it('preserves explicit default instead of falling back to a broader Session mode', async () => {
    const payload = await launchPrompt(
      { ...baseSession, permission_config: { mode: 'bypassPermissions' } },
      { permissionMode: 'default' }
    );
    expect(payload.permissionMode).toBe('default');
  });

  it('carries the configured session model verbatim', async () => {
    const params = await launchPrompt({
      ...baseSession,
      model_config: { mode: 'exact', model: 'claude-opus-4-7[1m]' },
    } as Session);

    expect(params.model).toBe('claude-opus-4-7[1m]');
  });

  it('omits model when the session has no configured model', async () => {
    const withoutConfig = await launchPrompt(baseSession);
    const withoutModel = await launchPrompt({
      ...baseSession,
      model_config: { mode: 'alias' },
    } as Session);

    expect('model' in withoutConfig).toBe(false);
    expect('model' in withoutModel).toBe(false);
  });

  it('defers persisted exact IDs to provider resolution under the Task actor token', async () => {
    const { launch, sessionTokenService } = createLaunch({
      ...baseSession,
      agentic_tool: 'codex',
      model_config: { mode: 'exact', model: 'claude-opus-5-5' },
    } as Session);
    await launch();
    expect(sessionTokenService.generateToken).toHaveBeenCalledWith(
      'session-1',
      'prompt-actor',
      expect.anything()
    );
    expect(mocks.spawnExecutor).toHaveBeenCalledOnce();
  });

  it.each([
    ['codex', 'claude-opus-5-5', 'claude-code'],
    ['claude-code', 'gpt-6-astra', 'codex'],
  ] as const)(
    'refuses to launch a %s session persisted with another runtime model (%s)',
    async (tool, model, owner) => {
      const { launch, sessionTokenService } = createLaunch({
        ...baseSession,
        agentic_tool: tool,
        model_config: { mode: 'alias', model },
      } as Session);

      await expect(launch()).rejects.toThrow(
        `Model "${model}" is a ${owner} model and cannot run on a ${tool}`
      );
      expect(sessionTokenService.generateToken).not.toHaveBeenCalled();
      expect(mocks.spawnExecutor).not.toHaveBeenCalled();
    }
  );
});

describe('execute handler branch file access', () => {
  const delegated = { execution: { unix_user_mode: 'delegated' } } as AgorConfig;

  it('refuses a delegated prompt whose actor has no file access before launching', async () => {
    await expect(
      executePrompt(baseSession, { config: delegated, fsAccess: 'none' })
    ).rejects.toThrow(
      'The prompt actor has no filesystem access to branch branch-1. Grant at least Read file access'
    );
    expect(mocks.spawnExecutor).not.toHaveBeenCalled();
  });

  it('refuses a sandboxed prompt whose actor has no file access before launching', async () => {
    const sandboxed = { execution: { sandbox: { enabled: true } } } as AgorConfig;

    await expect(
      executePrompt(baseSession, { config: sandboxed, fsAccess: 'none' })
    ).rejects.toThrow('The prompt actor has no filesystem access to branch branch-1.');
    expect(mocks.spawnExecutor).not.toHaveBeenCalled();
  });

  it('forwards read access to a delegated launcher', async () => {
    await launchPrompt({ ...baseSession, unix_username: 'agor_u1' } as Session, {
      config: delegated,
      fsAccess: 'read',
    });

    expect(mocks.spawnExecutor.mock.calls[0][1].templateVariables.branch_fs_access).toBe('read');
  });

  it('still launches a no-access prompt in simple mode, which mounts nothing by access', async () => {
    await launchPrompt(baseSession, { fsAccess: 'none' });

    expect(mocks.spawnExecutor.mock.calls[0][1].templateVariables.branch_fs_access).toBe('none');
  });
});
