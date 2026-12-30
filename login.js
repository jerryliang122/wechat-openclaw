import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import qr from 'qrcode-terminal';
import { login } from './bridge.js';
import { state } from './state.js';

async function readPin() {
  const input = process.stdin;
  if (!input.isTTY) throw Error('请在交互终端中输入微信 PIN');
  const output = new Writable({write(_chunk, _encoding, done) { done(); }});
  const rl = createInterface({input, output, terminal:true, historySize:0});
  const controller = new AbortController();
  rl.once('SIGINT', () => controller.abort());
  rl.once('close', () => controller.abort());
  try {
    for (;;) {
      process.stdout.write('请输入微信手机端显示的 PIN（输入隐藏）：');
      const digits = await rl.question('', {signal:controller.signal});
      if (/^\d+$/.test(digits)) return digits;
      console.log('\nPIN 只能包含数字，请重新输入。');
    }
  } finally {
    rl.close();
    process.stdout.write('\n');
  }
}

export async function loginTerminal(dir, verifyPin = false) {
  const account = await login(value => {
    console.log('请使用本人微信扫描下方二维码并在手机上确认。');
    qr.generate(value, {small:true});
  }, readPin, verifyPin || process.env.WECHAT_VERIFY_PIN === '1');
  state(dir).save(account);
  console.log('微信绑定成功，请启动或重启对应的轮询服务。');
}
