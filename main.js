import { loginTerminal } from './login.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { poll } from './bridge.js';

import { state } from './state.js';
const dir = process.env.WECHAT_STATE_DIR || '.local';
const {save, load} = state(dir);

try {
  if (process.argv[2] === 'login') {
    await loginTerminal(dir);
  } else {
    const account = load();
    const token = process.env.OPENCLAW_GATEWAY_TOKEN;
    if (!token) throw Error('请设置 OPENCLAW_GATEWAY_TOKEN');
    const gateway = process.env.OPENCLAW_GATEWAY_URL || 'http://127.0.0.1:18789';
    const url = new URL(gateway);
    if (url.protocol !== 'https:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname))
      throw Error('远程 Gateway 需要 HTTPS');
    for (;;) {
      await poll(account, token, gateway, save);
      await sleep(500);
    }
  }
} catch (e) {
  console.error(e.code === 'ENOENT' ? '请先运行 npm run login' : e.message);
  process.exitCode = 1;
}
