import { randomInt, randomUUID, createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const home = 'https://ilinkai.weixin.qq.com';

function origin(base = home) {
  const u = new URL(base);
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.weixin.qq.com') || u.port)
    throw Error('拒绝未知微信地址');
  return u.origin;
}

async function request(url, headers, data, timeout = 45000, signal) {
  const response = await fetch(url, {
    method: data ? 'POST' : 'GET', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout), headers, body: JSON.stringify(data)
  });
  if (!response.ok) throw Error('HTTP ' + response.status);
  return JSON.parse(await response.text(), (key, value, ctx) =>
    key === 'message_id' && typeof value === 'number' ? ctx.source : value);
}

async function weixin(account, path, body, timeout, signal) {
  const headers = {'iLink-App-Id':'bot', 'iLink-App-ClientVersion':String(0x030000)};
  if (body) Object.assign(headers, {
    'Content-Type':'application/json', AuthorizationType:'ilink_bot_token',
    'X-WECHAT-UIN':Buffer.from(String(randomInt(2 ** 32))).toString('base64')
  });
  if (account.bot_token) {
    headers.Authorization = 'Bearer ' + account.bot_token;
    body.base_info = {channel_version:'3.0.0/wechat-openclaw-0.1', bot_agent:'WechatBridge/0.1'};
  }
  const result = await request(origin(account.baseurl) + '/ilink/bot/' + path, headers, body, timeout, signal);
  if (result.ret || result.errcode) {
    const expired = [result.ret, result.errcode].includes(-14);
    throw Object.assign(Error(expired ? '登录失效，请重新绑定' : 'iLink 请求失败'), {expired});
  }
  return result;
}

export async function login(show, prompt, verifyPin = false) {
  const body = {local_token_list:[]};
  if (verifyPin) body.bot_spam_business_data = Buffer.from('{"verify_pin":1}').toString('base64');
  for (let attempt = 0; attempt < 3; attempt++) {
    const qr = await weixin({}, 'get_bot_qrcode?bot_type=3', body);
    const account = await scan(qr, show, prompt);
    if (account) return account;
  }
  throw Error('二维码已过期或 PIN 校验被锁定，请稍后重新登录');
}

async function scan(qr, show, prompt) {
  if (!qr.qrcode || !qr.qrcode_img_content) throw Error('二维码无效');
  show(qr.qrcode_img_content);
  const query = new URLSearchParams({qrcode:qr.qrcode});
  let baseurl = home;
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    let result;
    try {
      result = await weixin({baseurl}, 'get_qrcode_status?' + query, undefined, 35000);
    } catch (e) {
      if (e.name === 'TimeoutError') continue;
      throw e;
    }
    const {status, bot_token, ilink_bot_id, ilink_user_id} = result;
    if (status === 'expired' || status === 'verify_code_blocked') return;
    if (status === 'binded_redirect') throw Error('该微信已绑定，本次未签发新凭据');
    if (status === 'confirmed') {
      if (!bot_token || !ilink_bot_id || !ilink_user_id) throw Error('缺少绑定信息');
      return {bot_token, ilink_bot_id, ilink_user_id, baseurl:origin(result.baseurl || baseurl), cursor:''};
    }
    if (status?.includes('need_verifycode')) {
      const pin = await prompt();
      if (!/^\d+$/.test(pin)) throw Error('需要输入数字');
      query.set('verify_code', pin);
    } else if (status === 'scaned') query.delete('verify_code');
    else if (status === 'scaned_but_redirect') {
      query.delete('verify_code');
      baseurl = origin('https://' + result.redirect_host);
    }
    else if (status !== 'wait') throw Error('绑定未完成，请重新登录');
    await sleep(1000);
  }
}

async function startTyping(account, context_token) {
  const ilink_user_id = account.ilink_user_id;
  try {
    const {typing_ticket} = await weixin(account, 'getconfig', {ilink_user_id, context_token}, 3000);
    if (typing_ticket) {
      const setStatus = status => weixin(account, 'sendtyping',
        {ilink_user_id, typing_ticket, status}, 3000);
      await setStatus(1).catch(() => console.warn('未能确认输入状态'));
      return () => setStatus(2).catch(() => console.warn('未能取消输入状态'));
    }
  } catch (error) {
    if (error.expired) throw error;
    console.warn('无法获取输入状态凭据');
  }
  return () => {};
}

async function finalReply(gateway, token, user, input) {
  try {
    const response = await request(new URL('/v1/responses', gateway), {
      Authorization:'Bearer ' + token, 'Content-Type':'application/json'
    }, {model:'openclaw', user, input, stream:false}, 180000);
    // Earlier assistant messages can describe intermediate work.
    const last = response.output?.findLast(item => item.type === 'message' &&
      (!item.role || item.role === 'assistant') &&
      (!item.phase || item.phase === 'final_answer'));
    if (response.status === 'completed' && (!last?.status || last.status === 'completed')) {
      const text = last?.content?.filter(c => c.type === 'output_text' && typeof c.text === 'string')
        .map(c => c.text).join('\n').trim();
      if (text) return text;
    }
  } catch (error) {
    console.warn('OpenClaw 请求异常', error.name);
  }
  return '暂时无法获取最终结果，请先确认任务状态，避免重复执行。';
}

export async function poll(account, token, gateway, save) {
  if (!token || !account.bot_token || !account.ilink_user_id || !account.ilink_bot_id)
    throw Error('缺少绑定信息或 Gateway 令牌');
  const user = 'wx-' + createHash('sha256').update(JSON.stringify([account.ilink_bot_id, account.ilink_user_id])).digest('hex');
  return pollChannel(account, save, input => finalReply(gateway, token, user, input));
}

export async function pollChannel(account, save, reply, signal) {
  let batch;
  try {
    batch = await weixin(account, 'getupdates', {get_updates_buf:account.cursor}, undefined, signal);
  } catch (e) {
    if (e.name === 'TimeoutError') return;
    throw e;
  }
  for (const m of batch.msgs ?? []) {
    signal?.throwIfAborted();
    if (m.group_id || m.message_type !== 1 || m.from_user_id !== account.ilink_user_id || !m.context_token) continue;
    const input = m.item_list?.filter(i => i.type === 1).map(i => i.text_item?.text).join('\n').trim();
    if (!input) continue;
    const id = m.client_id || m.message_id?.toString();
    if (id && account.seen?.includes(id)) continue;
    const stopTyping = await startTyping(account, m.context_token);
    try {
      const text = await reply(input, id);
      signal?.throwIfAborted();
      if (text) {
        await weixin(account, 'sendmessage', {msg:{
          from_user_id:'', to_user_id:m.from_user_id, context_token:m.context_token,
          client_id:randomUUID(), message_type:2, message_state:2,
          item_list:[{type:1,text_item:{text}}]
        }});
      }
    } finally {
      await stopTyping();
    }
    if (id) {
      account.seen = [...(account.seen ?? []), id].slice(-256);
      save(account);
    }
  }
  if (batch.get_updates_buf && batch.get_updates_buf !== account.cursor) {
    account.cursor = batch.get_updates_buf;
    save(account);
  }
}
