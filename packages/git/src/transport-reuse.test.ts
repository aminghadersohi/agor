import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createBranch, createGit } from './index';

it('downloads only new objects for a linked worktree and falls back for indirect stores', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agor-transfer-'));
  const source = join(root, 'source');
  const objects = join(source, '.git');
  // Dumb HTTP serves real loose objects and makes the network cost observable.
  const transfers: number[] = [];
  const server = createServer(async (req, res) => {
    const path = req.url?.split('?')[0].replace(/^\/repo/, '') ?? '';
    const object = /^\/objects\/[a-f0-9]{2}\/[a-f0-9]{38}$/.test(path);
    if (object || path === '/info/refs' || path === '/HEAD') {
      const data = await readFile(join(objects, path)).catch(() => null);
      if (data) {
        if (object) transfers.push(data.length);
        res.end(data);
        return;
      }
    }
    res.writeHead(404).end();
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test address');
    const url = `http://127.0.0.1:${address.port}/repo`;
    await mkdir(source);
    const git = createGit(source).git;
    await git.init();
    await git.addConfig('user.name', 'Test');
    await git.addConfig('user.email', 'test@example.invalid');
    await writeFile(join(source, 'base'), randomBytes(256 * 1024));
    await git.add('base');
    await git.commit('base');
    await git.branch(['-M', 'main']);
    const bases = ['indirect', 'symlink', 'missing', 'warm: "quoted"'];
    for (const base of bases) {
      await createGit(root).git.clone(source, join(root, base));
    }
    await writeFile(join(source, 'new'), 'next\n');
    await git.add('new');
    await git.commit('next');
    await git.branch(['other']);
    await git.raw(['update-server-info']);
    const tip = await git.revparse(['HEAD']);
    const sizes: number[] = [];
    for (const [index, base] of bases.entries()) {
      const dest = join(root, base);
      const local = createGit(dest).git;
      const linked = join(root, `linked-${index}`);
      await local.raw(['worktree', 'add', '--detach', linked]);
      if (base !== 'missing') await local.raw(['gc']);
      const meta = join(dest, '.git');
      const marker = join(root, 'executed');
      const hook = join(meta, 'hooks', 'reference-transaction');
      await writeFile(hook, `#!/bin/sh\ntouch "${marker}"\n`);
      await chmod(hook, 0o755);
      const command = join(root, 'alternate-command');
      await writeFile(
        command,
        `#!/bin/sh\nif test -n "$HTTPS_PROXY"; then touch "${marker}"; fi\n`
      );
      await chmod(command, 0o755);
      await appendFile(
        join(meta, 'config'),
        `\n[core]\n alternateRefsCommand = ${command}\n[url "file:///invalid/"]\n insteadOf = ${url}\n`
      );
      if (base === 'indirect') {
        const unrelated = join(root, 'unrelated');
        await mkdir(unrelated);
        await writeFile(join(meta, 'objects/info/alternates'), `${unrelated}\n`);
      } else if (base === 'symlink') {
        const store = join(root, 'store');
        await rename(join(meta, 'objects'), store);
        await symlink(store, join(meta, 'objects'));
      } else if (base === 'missing') {
        const blob = await local.revparse(['HEAD:base']);
        await rm(join(meta, 'objects', blob.slice(0, 2), blob.slice(2)));
      }
      transfers.length = 0;
      await createBranch(
        linked,
        join(root, `out-${index}`),
        'topic',
        true,
        true,
        'main',
        { HTTPS_PROXY: 'https://dummy.invalid' },
        'branch',
        undefined,
        url
      );
      expect(await local.revparse(['refs/remotes/origin/main'])).toBe(tip);
      expect(await local.revparse(['refs/remotes/origin/other'])).toBe(tip);
      expect(existsSync(marker)).toBe(false);
      expect(await local.raw(['fsck', '--full', '--no-dangling'])).toBe('');
      expect(transfers).toHaveLength(base.startsWith('warm') ? 3 : 6);
      sizes.push(transfers.reduce((a, b) => a + b, 0));
    }
    expect(sizes[0]).toBeGreaterThan(256 * 1024);
    expect(sizes.at(-1)).toBeLessThan(1024);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
