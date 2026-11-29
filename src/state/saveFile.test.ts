import { afterEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { baseName, isDesktop, saveFile } from './saveFile';

afterEach(() => {
  vi.unstubAllGlobals();
  invoke.mockReset();
});

describe('save location', () => {
  it('knows the desktop shell by the bridge it injects', () => {
    vi.stubGlobal('window', {});
    expect(isDesktop()).toBe(false);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    expect(isDesktop()).toBe(true);
  });

  it('asks the desktop shell for a path, with the bytes as the raw body', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    invoke.mockResolvedValue('/home/me/Parts/hook beveled.stl');
    const bytes = Uint8Array.of(1, 2, 3).buffer;

    const outcome = await saveFile(bytes, 'my part (v2)-beveled.stl');

    expect(outcome).toEqual({ kind: 'saved', where: '/home/me/Parts/hook beveled.stl' });
    const [command, body, options] = invoke.mock.calls[0];
    expect(command).toBe('save_stl');
    expect(Array.from(body as Uint8Array)).toEqual([1, 2, 3]);
    expect(options).toEqual({ headers: { 'x-file-name': 'my%20part%20(v2)-beveled.stl' } });
  });

  it('is not an error when the dialog is cancelled', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    invoke.mockResolvedValue(null);
    expect(await saveFile(new ArrayBuffer(4), 'a.stl')).toEqual({ kind: 'cancelled' });
  });

  it('lets a failure to write reach the caller', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    invoke.mockRejectedValue('could not write /read-only/a.stl: permission denied');
    await expect(saveFile(new ArrayBuffer(4), 'a.stl')).rejects.toMatch(/permission denied/);
  });

  it('downloads through the browser on the web, and never loads the desktop bridge', async () => {
    const anchor = { href: '', download: '', click: vi.fn() };
    const revoke = vi.fn();
    vi.stubGlobal('window', { setTimeout: (fn: () => void) => fn() });
    vi.stubGlobal('document', { createElement: () => anchor });
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:abc', revokeObjectURL: revoke });

    const outcome = await saveFile(new ArrayBuffer(4), 'hook-beveled.stl');

    expect(outcome).toEqual({ kind: 'saved', where: 'hook-beveled.stl' });
    expect(anchor).toMatchObject({ href: 'blob:abc', download: 'hook-beveled.stl' });
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith('blob:abc');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('names a file by the last part of its path, on either platform', () => {
    expect(baseName('/home/me/Parts/hook.stl')).toBe('hook.stl');
    expect(baseName('C:\\Users\\me\\Parts\\hook.stl')).toBe('hook.stl');
    expect(baseName('hook.stl')).toBe('hook.stl');
  });
});
