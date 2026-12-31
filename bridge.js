import { randomInt, randomUUID, createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const home = 'https://ilinkai.weixin.qq.com';

/** 官方 monitor 的默认长轮询超时；服务端可用 longpolling_timeout_ms 覆盖。 */
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
let nextPollTimeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS;

/**
 * 官方 session-guard 语义：getUpdates 返回 errcode/ret -14 时暂停全部请求一小时后继续，
 * 而不是判定登录失效并停掉账号。
 */
export const SESSION_PAUSE_MS = 60 * 60 * 1000;
let pausedUntil = 0;

/** @param {number} [now] */
export function pauseSession(now = Date.now()) {
  pausedUntil = now + SESSION_PAUSE_MS;
}

/** 剩余暂停时间（ms）；未暂停返回 0。 @param {number} [now] */
export function sessionPauseRemaining(now = Date.now()) {
  const remaining = pausedUntil - now;
  if (remaining <= 0) {
    pausedUntil = 0;
    return 0;
  }
  return remaining;
}

/** 仅供测试复位模块级暂停状态。 */
export function resetSessionPause() {
  pausedUntil = 0;
  nextPollTimeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS;
}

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
  const text = await response.text();
  // HTTP 200 但响应体为空：官方插件在 issue #392 中记录过，JSON.parse 会给出无意义的报错。
  if (!text.trim()) throw Object.assign(Error('微信接口返回空响应体（HTTP 200）'), {emptyBody:true});
  return JSON.parse(text, (key, value, ctx) =>
    key === 'message_id' && typeof value === 'number' ? ctx.source : value);
}

async function weixin(account, path, body, timeout, signal) {
  const remaining = sessionPauseRemaining();
  if (remaining > 0)
    throw Object.assign(
      Error(`微信会话暂停中（errcode -14），剩余 ${Math.ceil(remaining / 60_000)} 分钟`),
      {paused:true, remainingMs:remaining});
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
    if ([result.ret, result.errcode].includes(-14)) {
      pauseSession();
      throw Object.assign(Error('微信返回 -14，会话暂停 1 小时后重试'), {paused:true});
    }
    throw Error('iLink 请求失败');
  }
  return result;
}

/** 渠道生命周期通知：官方在渠道启动/停止时调用，失败只告警、不阻断。 */
export const notifyStart = account => weixin(account, 'msg/notifystart', {}, 5000);
export const notifyStop = account => weixin(account, 'msg/notifystop', {}, 5000);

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
    if (error.paused) throw error;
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

/**
 * 微信硬限制：对方最后一条消息超过 24 小时后，机器人消息不再投递到用户微信。
 * 官方协议文档未记载该窗口，也没有对应错误码（sendmessage 仅在 ret 非零时报错），
 * 因此必须在发送前自行判断。
 */
export const SEND_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 提前拒绝：留出时钟偏差与投递延迟，避免“接口成功但用户收不到”。 */
const SEND_WINDOW_MARGIN_MS = 5 * 60 * 1000;

/** @param {number|undefined} lastInboundAt 对方最后一条消息的创建时间戳（ms） */
export function sendWindowOpen(lastInboundAt, now = Date.now()) {
  return Boolean(lastInboundAt) && now - lastInboundAt < SEND_WINDOW_MS - SEND_WINDOW_MARGIN_MS;
}

/** @param {number|undefined} lastInboundAt 对方最后一条消息的创建时间戳（ms） */
export function assertSendWindow(lastInboundAt, now = Date.now()) {
  if (!lastInboundAt) throw Error('无法确认微信 24 小时发送窗口，请先让对方在微信里发一条消息');
  if (!sendWindowOpen(lastInboundAt, now))
    throw Error('距对方最后一条消息已接近或超过 24 小时，微信不再投递，请先让对方发一条消息');
}

/**
 * 窗口起点取对方消息的创建时间（协议字段 create_time_ms，单位 ms）。
 * 字段缺失或明显不合理（早于 2001 年、晚于现在 1 分钟）时退回本机接收时间。
 */
function inboundTime(message) {
  const created = Number(message.create_time_ms);
  const now = Date.now();
  return Number.isFinite(created) && created > 1e12 && created <= now + 60_000 ? created : now;
}

/**
 * 微信静默丢弃：sendmessage 返回 ret=0，但响应没有可用的 message_id。
 * 社区实测（Tencent/openclaw-weixin #429、#427、#437、#524 等）表明：
 * 带 message_id 的发送手机能收到，ret=0 无 message_id 的发送手机永远收不到，
 * 且故障跟随微信号，换 bot、解绑重绑均无效。
 * 官方类型里 message_id 是可选的 uint64 字符串，官方客户端也只检查 ret，
 * 因此必须由我们自己把「缺少 message_id」判为未送达。
 */
export class DeliveryDroppedError extends Error {
  constructor() {
    super('微信静默丢弃：sendmessage 返回 ret=0 但无 message_id，手机收不到');
    this.name = 'DeliveryDroppedError';
    this.dropped = true;
  }
}

/**
 * @param {object} account
 * @param {string} text
 * @param {string} [contextToken]
 * @param {AbortSignal} [signal]
 * @param {string} [runId] 本轮生成/运行 ID，官方在回复中携带
 */
export async function sendText(account, text, contextToken = account.context_token, signal, runId) {
  if (!account.bot_token || !account.ilink_user_id || !account.ilink_bot_id)
    throw Error('缺少绑定信息');
  if (!contextToken) throw Error('缺少会话上下文令牌，请先在微信里发一条消息');
  assertSendWindow(account.last_inbound_at);
  const msg = {
    from_user_id:'', to_user_id:account.ilink_user_id, context_token:contextToken,
    client_id:randomUUID(), message_type:2, message_state:2,
    item_list:[{type:1,text_item:{text}}]
  };
  if (runId) msg.run_id = runId;
  let result;
  try {
    result = await weixin(account, 'sendmessage', {msg}, undefined, signal);
  } catch (error) {
    // HTTP 200 空响应体（issue #392）同样没有 message_id，按未送达处理。
    if (error?.emptyBody) throw new DeliveryDroppedError();
    throw error;
  }
  // ret=0 不等于送达：必须拿到服务端 message_id 才算投递成功。
  const messageId = result.message_id;
  if (!messageId || messageId === '-') throw new DeliveryDroppedError();
  return String(messageId);
}

export async function pollChannel(account, save, reply, signal) {
  let batch;
  try {
    batch = await weixin(account, 'getupdates', {get_updates_buf:account.cursor}, nextPollTimeoutMs, signal);
  } catch (e) {
    if (e.name === 'TimeoutError') return;
    throw e;
  }
  // 遵循服务端建议的下次长轮询超时（协议字段 longpolling_timeout_ms）。
  if (batch.longpolling_timeout_ms > 0) nextPollTimeoutMs = batch.longpolling_timeout_ms;
  for (const m of batch.msgs ?? []) {
    signal?.throwIfAborted();
    if (m.group_id || m.message_type !== 1 || m.from_user_id !== account.ilink_user_id || !m.context_token) continue;
    const input = m.item_list?.filter(i => i.type === 1).map(i => i.text_item?.text).join('\n').trim();
    if (!input) continue;
    const id = m.client_id || m.message_id?.toString();
    if (id && account.seen?.includes(id)) continue;
    // 主动推送（message 工具、heartbeat）复用最近一次会话上下文令牌与发送窗口起点。
    account.context_token = m.context_token;
    account.last_inbound_at = inboundTime(m);
    if (id) account.seen = [...(account.seen ?? []), id].slice(-256);
    if (!sendWindowOpen(account.last_inbound_at)) {
      // 窗口关闭时微信不会投递，跳过整轮：既不调用 Agent 产生副作用，也不发送。
      console.warn('对方消息已超过 24 小时发送窗口，跳过本条');
      save(account);
      continue;
    }
    const stopTyping = await startTyping(account, m.context_token);
    // 官方为每轮入站处理生成 run_id，并在回复中携带。
    const runId = randomUUID();
    try {
      const text = await reply(input, id);
      signal?.throwIfAborted();
      if (text) await sendText(account, text, m.context_token, signal, runId);
    } catch (error) {
      // 账号级下行静默丢弃：上行仍正常，继续轮询并明确告警，不因单条失败停掉账号。
      if (!error?.dropped) throw error;
      console.warn('微信下行被静默丢弃（ret=0 无 message_id），本条回复未送达');
    } finally {
      await stopTyping();
    }
    save(account);
  }
  if (batch.get_updates_buf && batch.get_updates_buf !== account.cursor) {
    account.cursor = batch.get_updates_buf;
    save(account);
  }
}
