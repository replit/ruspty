import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { getSandboxBinaryPath, type SandboxRule } from '../wrapper';

const IS_LINUX_X64 = process.platform === 'linux' && process.arch === 'x64';

describe.runIf(IS_LINUX_X64)('ruspty-sandbox binary', () => {
  let dir: string;
  let rules: Array<SandboxRule>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ruspty-sandbox-'));
    await mkdir(join(dir, 'protected', 'allowed'), { recursive: true });
    rules = [
      {
        operation: 'Modify' as SandboxRule['operation'],
        prefixes: [join(dir, 'protected') + '/'],
        excludePrefixes: [join(dir, 'protected', 'allowed') + '/'],
        message: 'Modifying protected files is not allowed.',
      },
      {
        operation: 'Delete' as SandboxRule['operation'],
        prefixes: [join(dir, 'protected') + '/'],
        message: 'Deleting protected files is not allowed.',
      },
    ];
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function run(script: string, args: Array<string> = []) {
    return spawnSync(
      getSandboxBinaryPath(),
      ['--rules', JSON.stringify(rules), ...args, '--', 'sh', '-c', script],
      { cwd: dir, encoding: 'utf8', input: 'from stdin' },
    );
  }

  test('blocks a write under a protected prefix', () => {
    const result = run('echo nope > protected/file');

    expect(result.status).toBe(254);
    expect(result.stderr).toContain(
      'Modifying protected files is not allowed.',
    );
    expect(existsSync(join(dir, 'protected', 'file'))).toBe(false);
  });

  test('blocks a delete under a protected prefix, including in a grandchild', () => {
    spawnSync('touch', [join(dir, 'protected', 'allowed', 'keep')]);
    const result = run('sh -c "rm protected/allowed/keep"');

    expect(result.status).toBe(254);
    expect(result.stderr).toContain('Deleting protected files is not allowed.');
    expect(existsSync(join(dir, 'protected', 'allowed', 'keep'))).toBe(true);
  });

  test('enforces the rules through a seccomp filter under no_new_privs', () => {
    const result = spawnSync(
      'setpriv',
      [
        '--no-new-privs',
        getSandboxBinaryPath(),
        '--rules',
        JSON.stringify(rules),
        '--',
        'sh',
        '-c',
        'echo ok > protected/allowed/file; sh -c "echo nope > protected/file"',
      ],
      { cwd: dir, encoding: 'utf8' },
    );

    expect(result.status).toBe(254);
    expect(existsSync(join(dir, 'protected', 'allowed', 'file'))).toBe(true);
    expect(existsSync(join(dir, 'protected', 'file'))).toBe(false);
  });

  test('lets read-only opens through and blocks read-write opens under no_new_privs', () => {
    spawnSync('sh', ['-c', 'echo content > protected/file'], { cwd: dir });
    const result = spawnSync(
      'setpriv',
      [
        '--no-new-privs',
        getSandboxBinaryPath(),
        '--rules',
        JSON.stringify(rules),
        '--',
        'sh',
        '-c',
        'cat protected/file; sh -c "exec 3<>protected/file"',
      ],
      { cwd: dir, encoding: 'utf8' },
    );

    expect(result.status).toBe(254);
    expect(result.stdout).toBe('content\n');
    expect(result.stderr).toContain(
      'Modifying protected files is not allowed.',
    );
  });

  test('allows other writes, inherits stdio and passes the exit code through', () => {
    const result = run(
      'cat > out && echo ok > protected/allowed/file && cat out && exit 7',
    );

    expect(result.status).toBe(7);
    expect(result.stdout).toBe('from stdin');
    expect(existsSync(join(dir, 'protected', 'allowed', 'file'))).toBe(true);
  });

  test('passes real-time signals through to the command', () => {
    const result = run(
      'trap "echo got" RTMIN; sleep 5 & kill -RTMIN $$; kill $! && echo after; exit 7',
    );

    expect(result.status).toBe(7);
    expect(result.stdout).toBe('got\nafter\n');
  });

  test('reports death by a real-time signal', () => {
    const result = run('kill -RTMIN $$; echo unreachable');

    expect(result.status).toBe(128 + 34);
    expect(result.stdout).toBe('');
  });

  test('accepts an AppArmor profile', () => {
    const result = run('exit 0', ['--apparmor-profile', 'unconfined']);

    expect(result.status).toBe(0);
  });

  test('exits with 127 when the command does not exist', () => {
    const result = spawnSync(
      getSandboxBinaryPath(),
      ['--rules', JSON.stringify(rules), '--', 'ruspty-no-such-command'],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(127);
  });

  test('exits with 2 on invalid arguments', () => {
    for (const args of [
      ['--', 'true'],
      ['--rules', '{}', '--', 'true'],
      ['--rules', '[]', 'true'],
      [
        '--rules',
        '[{"operation":"Rename","prefixes":[],"message":""}]',
        '--',
        'true',
      ],
    ]) {
      const result = spawnSync(getSandboxBinaryPath(), args, {
        encoding: 'utf8',
      });
      expect(result.status, args.join(' ')).toBe(2);
    }
  });
});
