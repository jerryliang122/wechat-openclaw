import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { defineStableChannelIngressIdentity, identityEntryAuthenticationClassifier }
  from 'openclaw/plugin-sdk/channel-ingress-runtime';
import { defineChannelSetupContract } from 'openclaw/plugin-sdk/channel-setup';
import { pollChannel, sendText, sendWindowOpen, sessionPauseRemaining, notifyStart, notifyStop }
  from './bridge.js';
import { state } from './state.js';
import manifest from './openclaw.plugin.json' with {type:'json'};

export const id = 'wechat-openclaw';
const failure = '暂时无法获取最终结果，请先确认任务状态，避免重复执行。';
/** @type {import('openclaw/plugin-sdk/core').PluginRuntime} */
let runtime;

/** @param {typeof runtime} value */
export function setRuntime(value) { runtime = value; }

/** 读取绑定文件；目录未配置或文件不可用时返回 null，不抛错。 */
function readBinding(dir) {
  if (!dir || !isAbsolute(dir)) return null;
  try { return state(dir).load(); } catch { return null; }
}

function isBound(binding) {
  return Boolean(binding?.bot_token && binding?.ilink_bot_id && binding?.ilink_user_id);
}

const identity = defineStableChannelIngressIdentity({
  key: 'ilink-user-id',
  normalize: value => String(value).trim() || null,
  // iLink 在已鉴权的传输层返回 from_user_id；不声称由传输层逐条验证该标识。
  authentication: 'asserted',
  sensitivity: 'pii'
});
const classifyEntry = identityEntryAuthenticationClassifier(identity);

/** @typedef {'allowlist'|'open'|'disabled'} DmPolicy */

/** 只接受绑定者本人：裸 ID 或 `<channel>:<id>` 形式。 */
function resolveOwnerTarget(to, ownerId) {
  const raw = typeof to === 'string' ? to.trim() : '';
  const target = raw.startsWith(id + ':') ? raw.slice(id.length + 1) : raw;
  return target && target === ownerId ? target : null;
}

const setupContract = defineChannelSetupContract({
  fields:{
    stateDir:{
      kind:'string',
      cli:{flags:'--state-dir <path>', description:'绑定目录（绝对路径，内含 account.json）'}
    },
    verifyPin:{
      kind:'boolean',
      cli:{
        flags:'--verify-pin',
        negatedFlags:'--no-verify-pin',
        description:'扫码登录时主动请求微信出示 PIN'
      }
    }
  },
  adapter:{
    // 该渠道只有一个隐式账号。
    resolveAccountId:() => 'default',
    applyAccountConfig({cfg, input}) {
      const section = {...(cfg.channels?.[id] ?? {}), enabled:true};
      if (input.stateDir !== undefined) section.stateDir = input.stateDir;
      if (input.verifyPin !== undefined) section.verifyPin = input.verifyPin;
      return {...cfg, channels:{...cfg.channels, [id]:section}};
    }
  }
});

/**
 * 入站分发：ingress 决策 → buildContext → core 托管的 routed dispatch。
 * 只在 delivery.deliver 里收集 kind 为 final 的非推理文本，由轮询循环统一发送。
 *
 * @param {typeof runtime.channel} channel
 * @param {import('openclaw/plugin-sdk/channel-core').OpenClawConfig} cfg
 * @param {{stateDir:string, dmPolicy:DmPolicy, allowFrom:string[]}} account 已解析的渠道账号
 * @param {{ilink_user_id:string, ilink_bot_id:string, bot_token:string}} binding 绑定凭据
 * @param {string} input
 * @param {string|undefined} messageId
 * @param {AbortSignal} signal
 * @returns {Promise<string>}
 */
export async function dispatch(channel, cfg, account, binding, input, messageId, signal) {
  const sender = binding.ilink_user_id;
  const mid = messageId || randomUUID();
  const route = channel.routing.resolveAgentRoute({
    cfg, channel:id, accountId:'default', peer:{kind:'direct', id:sender}
  });

  // 非官方插件拿不到宿主身份绑定，buildContext 不会替我们拦截，必须自己校验 admission。
  const ingress = await channel.inbound.ingress.resolve({
    channelId:id,
    accountId:'default',
    identity,
    subject:{stableId:sender},
    conversation:{kind:'direct', id:sender},
    contextBinding:{
      agentId:route.agentId, sessionKey:route.sessionKey, messageId:mid, inboundEventKind:'user_request'
    },
    event:{kind:'message', authMode:'inbound', mayPair:false},
    policy:{dmPolicy:account.dmPolicy, groupPolicy:'disabled'},
    allowFrom:account.allowFrom
  });
  if (ingress.ingress.admission !== 'dispatch') {
    console.warn('微信入站被策略拦截', ingress.ingress.reasonCode);
    return '';
  }

  const ctx = await channel.inbound.buildContext({
    channel:id,
    accountId:'default',
    provider:id,
    surface:id,
    messageId:mid,
    messageIdFull:mid,
    from:id + ':' + sender,
    sender:{id:sender},
    conversation:{kind:'direct', id:sender, routePeer:{kind:'direct', id:sender}},
    route:{agentId:route.agentId, accountId:'default', routeSessionKey:route.sessionKey,
      dispatchSessionKey:route.sessionKey},
    reply:{to:id + ':' + binding.ilink_bot_id, originatingTo:id + ':' + sender},
    message:{rawBody:input, body:input, bodyForAgent:input, commandBody:input,
      inboundEventKind:'user_request'},
    access:{commands:{authorized:ingress.commandAccess.authorized}},
    channelIngress:ingress
  });

  const parts = [];
  let failed = false;
  try {
    await channel.inbound.dispatch({
      cfg,
      channel:id,
      accountId:'default',
      route:{agentId:route.agentId, sessionKey:route.sessionKey},
      ctxPayload:ctx,
      messageId:mid,
      // 记录与分发前由 core 反复调用；绑定或对端身份变化即拒绝。
      assertAuthority() {
        const current = readBinding(account.stateDir);
        if (!isBound(current) || current.ilink_user_id !== sender ||
            current.ilink_bot_id !== binding.ilink_bot_id)
          throw Error('微信绑定已变更，请重新登录');
      },
      record:{onRecordError(){ failed = true; }},
      replyOptions:{disableBlockStreaming:true, abortSignal:signal},
      delivery:{
        async deliver(payload, info) {
          if (info.kind !== 'final' || payload.isReasoning) return {visibleReplySent:false};
          if (payload.isError) failed = true;
          else if (payload.text?.trim()) parts.push(payload.text.trim());
          // 真正发送发生在 dispatch 之后，这里如实报告“尚未对外可见”。
          return {visibleReplySent:false};
        },
        onError(){ failed = true; }
      }
    });
  } catch {
    signal.throwIfAborted();
    failed = true;
  }
  return failed ? failure : parts.join('\n');
}

/** @type {import('openclaw/plugin-sdk/channel-core').ChannelPlugin<{accountId:string,enabled:boolean,stateDir:string,dmPolicy:DmPolicy,allowFrom:string[],ownerId:string|null}>} */
export const plugin = {
  id,
  meta:{id, label:'WeChat', selectionLabel:'WeChat (iLink)', docsPath:'/channels/wechat-openclaw',
    blurb:'本人私聊，仅最终文本'},
  capabilities:{
    chatTypes:['direct'], blockStreaming:false, media:false, reactions:false,
    edit:false, unsend:false, polls:false, threads:false, groupManagement:false,
    nativeCommands:false
  },
  configSchema:{schema:manifest.channelConfigs[id].schema},
  setupContract,
  config:{
    listAccountIds:cfg => cfg.channels?.[id] ? ['default'] : [],
    resolveAccount(cfg, accountId) {
      const options = cfg.channels?.[id] ?? {};
      const stateDir = options.stateDir || '';
      const ownerId = readBinding(stateDir)?.ilink_user_id ?? null;
      return {
        accountId:accountId || 'default',
        enabled:options.enabled === true,
        stateDir,
        dmPolicy:/** @type {DmPolicy} */ (options.dmPolicy || 'allowlist'),
        // 传输层只投递绑定者消息，绑定者始终在允许列表内。
        allowFrom:[...(options.allowFrom ?? []), ...(ownerId ? [ownerId] : [])],
        ownerId
      };
    },
    isConfigured(account, cfg) {
      return account.accountId === 'default' && isAbsolute(account.stateDir) &&
        isBound(readBinding(account.stateDir));
    },
    inspectAccount(cfg, accountId) {
      const account = plugin.config.resolveAccount(cfg, accountId);
      const binding = readBinding(account.stateDir);
      return {
        enabled:account.enabled,
        configured:isBound(binding),
        tokenStatus:binding?.bot_token ? 'available' : 'missing'
      };
    }
  },
  outbound:{
    deliveryMode:'direct',
    // 主动推送（message 工具、heartbeat、announce）复用最近一次会话上下文令牌。
    async sendText({cfg, to, text, signal}) {
      const account = plugin.config.resolveAccount(cfg);
      const binding = readBinding(account.stateDir);
      if (!isBound(binding)) throw Error('请先完成微信绑定');
      if (!resolveOwnerTarget(to, binding.ilink_user_id))
        throw Error('该渠道只能向已绑定的微信用户发送消息');
      if (!binding.context_token) throw Error('缺少会话上下文令牌，请先在微信里发一条消息');
      // 24 小时窗口关闭或起点未知：确定发不出去，按“未发送”返回，避免心跳反复报错。
      if (!sendWindowOpen(binding.last_inbound_at)) {
        return {
          channel:id,
          messageId:'',
          outcome:'not_sent',
          meta:{reason:binding.last_inbound_at ? 'wechat_24h_window_closed' : 'wechat_24h_window_unknown'}
        };
      }
      const messageId = await sendText(binding, text, binding.context_token, signal);
      return {channel:id, messageId};
    }
  },
  status:{
    defaultRuntime:{accountId:'default', running:false, connected:false},
    buildAccountSnapshot({account, cfg, runtime:live}) {
      const binding = readBinding(account.stateDir);
      return {
        accountId:account.accountId,
        enabled:account.enabled,
        configured:isBound(binding),
        running:live?.running ?? false,
        connected:live?.connected ?? false,
        lifecycle:live?.lifecycle,
        lastConnectedAt:live?.lastConnectedAt ?? null,
        lastError:live?.lastError ?? null,
        identity:binding?.ilink_bot_id,
        tokenStatus:binding?.bot_token ? 'available' : 'missing',
        lastInboundAt:binding?.last_inbound_at ?? null,
        dmPolicy:account.dmPolicy,
        allowFrom:account.allowFrom
      };
    },
    resolveAccountState({configured, enabled}) {
      return !enabled ? 'disabled' : configured ? 'configured' : 'not configured';
    },
    buildChannelSummary({snapshot}) {
      return {bot:snapshot.identity ?? null};
    }
  },
  security:{
    // 该渠道无法向陌生联系人发消息，因此不支持 pairing 策略。
    resolveDmPolicy({account}) {
      return {
        policy:account.dmPolicy,
        allowFrom:account.allowFrom,
        policyPath:`channels.${id}.dmPolicy`,
        allowFromPath:`channels.${id}.allowFrom`,
        approveHint:'把对方的 iLink 用户 ID 加入 channels.wechat-openclaw.allowFrom',
        classifyEntryAuthentication:classifyEntry
      };
    }
  },
  auth:{
    async login({cfg, accountId}) {
      const account = plugin.config.resolveAccount(cfg, accountId);
      if (account.accountId !== 'default') throw Error('仅支持 default 账号');
      if (!isAbsolute(account.stateDir)) throw Error('请先设置 channels.wechat-openclaw.stateDir 绝对路径');
      // 扫码登录依赖终端二维码，setup 入口不应加载它。
      const {loginTerminal} = await import('./login.js');
      await loginTerminal(account.stateDir, cfg.channels?.[id]?.verifyPin === true);
    }
  },
  gateway:{
    async startAccount(ctx) {
      const {account, cfg, abortSignal:signal} = ctx;
      if (!account.enabled || !plugin.config.isConfigured(account, cfg)) throw Error('请先配置微信绑定目录');
      const store = state(account.stateDir);
      const binding = store.load();
      const reply = (text, mid) => dispatch(runtime.channel, cfg, account, binding, text, mid, signal);
      // 生命周期通知失败只告警，不阻断启动（与官方一致）。
      await notifyStart(binding).catch(error => console.warn('notifyStart 失败（忽略）', error.message));
      try {
        while (!signal.aborted) {
          try {
            await pollChannel(binding, store.save, reply, signal);
          } catch (error) {
            // errcode -14：暂停一小时后继续轮询，不停掉账号。
            if (!error?.paused) throw error;
            console.warn(error.message);
            await sleep(sessionPauseRemaining() + 1000, undefined, {signal});
            continue;
          }
          await sleep(500, undefined, {signal});
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        await notifyStop(binding).catch(error => console.warn('notifyStop 失败（忽略）', error.message));
      }
    }
  }
};
