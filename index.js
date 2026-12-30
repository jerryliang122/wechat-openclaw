import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { defineChannelPluginEntry } from 'openclaw/plugin-sdk/channel-core';
import { pollChannel } from './bridge.js';
import { loginTerminal } from './login.js';
import { state } from './state.js';
import manifest from './openclaw.plugin.json' with {type:'json'};

const id = 'wechat-openclaw';
const failure = '暂时无法获取最终结果，请先确认任务状态，避免重复执行。';
/** @type {import('openclaw/plugin-sdk/core').PluginRuntime} */
let runtime;

/** @param {typeof runtime.channel} channel */
export async function dispatch(channel, cfg, account, input, messageId, signal) {
  const sender = account.ilink_user_id;
  const route = channel.routing.resolveAgentRoute({
    cfg, channel:id, accountId:'default', peer:{kind:'direct', id:sender}
  });
  const ctx = channel.reply.finalizeInboundContext({
    Body:input, BodyForAgent:input, RawBody:input, CommandBody:input,
    From:id + ':' + sender, To:id + ':' + account.ilink_bot_id,
    SenderId:sender, AccountId:'default', SessionKey:route.sessionKey,
    ChatType:'direct', Provider:id, Surface:id, OriginatingChannel:id,
    OriginatingTo:id + ':' + sender, MessageSid:messageId || randomUUID(),
    CommandAuthorized:false
  });
  const parts = [];
  let failed = false;
  try {
    await channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx, cfg,
      replyOptions:{disableBlockStreaming:true, abortSignal:signal},
      dispatcherOptions:{
        async deliver(payload, info) {
          if (info.kind !== 'final' || payload.isReasoning) return;
          if (payload.isError) failed = true;
          else if (payload.text?.trim()) parts.push(payload.text.trim());
        },
        onError:() => { failed = true; }
      }
    });
  } catch {
    signal.throwIfAborted();
    failed = true;
  }
  return failed ? failure : parts.join('\n');
}

/** @type {import('openclaw/plugin-sdk/channel-core').ChannelPlugin<{accountId:string,enabled:boolean,stateDir:string}>} */
export const plugin = {
  id,
  meta:{id,label:'WeChat',selectionLabel:'WeChat (iLink)',docsPath:'/channels/wechat-openclaw',blurb:'本人私聊，仅最终文本'},
  capabilities:{
    chatTypes:['direct'], blockStreaming:false, media:false, reactions:false,
    edit:false, unsend:false, polls:false, threads:false, groupManagement:false,
    nativeCommands:false
  },
  configSchema:{schema:manifest.channelConfigs[id].schema},
  config:{
    listAccountIds:cfg => cfg.channels?.[id] ? ['default'] : [],
    resolveAccount(cfg, accountId) {
      const options = cfg.channels?.[id];
      return {accountId:accountId || 'default', enabled:options?.enabled === true,
        stateDir:options?.stateDir || ''};
    },
    isConfigured(account) {
      if (account.accountId !== 'default' || !isAbsolute(account.stateDir)) return false;
      try {
        const a = state(account.stateDir).load();
        return Boolean(a.bot_token && a.ilink_bot_id && a.ilink_user_id);
      } catch { return false; }
    }
  },
  auth:{
    async login({cfg,accountId}) {
      const account = plugin.config.resolveAccount(cfg,accountId);
      if (account.accountId !== 'default') throw Error('仅支持 default 账号');
      if (!isAbsolute(account.stateDir)) throw Error('请先设置 channels.wechat-openclaw.stateDir 绝对路径');
      await loginTerminal(account.stateDir, cfg.channels?.[id]?.verifyPin === true);
    }
  },
  gateway:{
    async startAccount(ctx) {
      const {account, cfg, abortSignal:signal} = ctx;
      if (!account.enabled || !plugin.config.isConfigured(account,cfg)) throw Error('请先配置微信绑定目录');
      const store = state(account.stateDir);
      const binding = store.load();
      const reply = (text, mid) => dispatch(runtime.channel,cfg,binding,text,mid,signal);
      try {
        while (!signal.aborted) {
          await pollChannel(binding,store.save,reply,signal);
          await sleep(500,undefined,{signal});
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }
};

export default defineChannelPluginEntry({
  id, name:'WeChat iLink', description:'Private iLink text replies', plugin,
  setRuntime(value) { runtime = value; }
});
