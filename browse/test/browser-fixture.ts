import { afterAll, beforeAll } from 'bun:test';
import { BrowserManager } from '../src/browser-manager';
import { handleReadCommand as read } from '../src/read-commands';
import { handleWriteCommand as write } from '../src/write-commands';
import { startTestServer } from './test-server';

type Site = ReturnType<typeof startTestServer>;

/** One browser and local server per suite. Bun owns the process exit status. */
export function useBrowserFixture(start: () => Site = startTestServer) {
  const bm = new BrowserManager();
  let site: Site;

  beforeAll(async () => {
    site = start();
    await bm.launch();
  });

  // BrowserManager.close() allows Chromium five seconds before returning.
  afterAll(async () => {
    try {
      await bm.close();
    } finally {
      await site?.server.stop(true);
    }
  }, 10_000);

  return {
    bm,
    get url() { return site.url; },
  };
}

// Resolve the session on each call because commands can switch the active tab.
export function handleReadCommand(cmd: string, args: string[], bm: BrowserManager) {
  return read(cmd, args, bm.getActiveSession(), bm);
}

export function handleWriteCommand(cmd: string, args: string[], bm: BrowserManager) {
  return write(cmd, args, bm.getActiveSession(), bm);
}
