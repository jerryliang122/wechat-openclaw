import { loginTerminal } from './login.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { poll, notifyStart, notifyStop, sessionPauseRemaining } from './bridge.js';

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
    // 生命周期通知失败只告警，不阻断启动（与官方一致）。
    await notifyStart(account).catch(error => console.warn('notifyStart 失败（忽略）', error.message));
    const stop = () => notifyStop(account).catch(() => {}).finally(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      for (;;) {
        try {
          await poll(account, token, gateway, save);
        } catch (error) {
          // errcode -14：暂停一小时后继续轮询，不退出。
          if (!error?.paused) throw error;
          console.warn(error.message);
          await sleep(sessionPauseRemaining() + 1000);
          continue;
        }
        await sleep(500);
      }
    } finally {
      await notifyStop(account).catch(error => console.warn('notifyStop 失败（忽略）', error.message));
    }
  }
} catch (e) {
  console.error(e.code === 'ENOENT' ? '请先运行 npm run login' : e.message);
  process.exitCode = 1;
}
