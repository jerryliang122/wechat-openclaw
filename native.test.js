import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import entry, {dispatch} from './index.js';
import {id, plugin, setRuntime} from './channel.js';
import {state} from './state.js';

const binding = {ilink_user_id:'owner', ilink_bot_id:'bot', bot_token:'test', cursor:''};

/** 假的 runtime.channel：记录 ingress / buildContext / dispatch 入参。 */
function runtime(overrides = {}) {
  const calls = {ingress:null, facts:null, plan:null};
  const channel = {
    calls,
    routing:{resolveAgentRoute:({peer}) => ({agentId:'main', sessionKey:'agent:main:' + peer.id})},
    inbound:{
      ingress:{
        async resolve(params) {
          calls.ingress = params;
          return {ingress:{admission:'dispatch', reasonCode:'allowed'},
            commandAccess:{authorized:false}, ...overrides.ingress};
        }
      },
      buildContext(facts) {
        calls.facts = facts;
        return {...facts, SessionKey:facts.route.routeSessionKey};
      },
      async dispatch(plan) {
        calls.plan = plan;
        if (overrides.onDispatch) return overrides.onDispatch(plan);
        for (const kind of ['tool','block','final','final'])
          await plan.delivery.deliver({text:kind},{kind});
        await plan.delivery.deliver({text:'内部',isReasoning:true},{kind:'final'});
        return {dispatched:true};
      }
    }
  };
  return channel;
}

function account(overrides = {}) {
  return {stateDir:'/tmp', dmPolicy:'allowlist', allowFrom:['owner'], ...overrides};
}

test('SDK 注册并启动私聊渠道：ingress 决策、仅回传合并后的 final、停止时保留游标与上下文令牌',
  {timeout:5000}, async t => {
    const dir = mkdtempSync(join(tmpdir(),'wx-test-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    state(dir).save(binding);
    const controller = new AbortController();
    let plugin;
    const channel = runtime();
    entry.register({registrationMode:'full',registerChannel:reg=>plugin=reg.plugin,runtime:{channel}});
    assert.equal(plugin.id,'wechat-openclaw');
    assert.deepEqual(plugin.capabilities.chatTypes,['direct']);
    assert.equal(plugin.capabilities.blockStreaming,false);

    const cfg = {channels:{[plugin.id]:{enabled:true,stateDir:dir}}};
    const resolved = plugin.config.resolveAccount(cfg);
    assert.equal(plugin.config.isConfigured(resolved,cfg),true);
    assert.deepEqual(plugin.config.inspectAccount(cfg),{
      enabled:true, configured:true, tokenStatus:'available'
    });
    assert.equal(resolved.dmPolicy,'allowlist');
    assert.deepEqual(resolved.allowFrom,['owner']);

    const sent = [];
    const createdAt = Date.now();
    t.mock.method(globalThis,'fetch',async (url,opts)=>{
      if (url.endsWith('/notifystart') || url.endsWith('/notifystop')) return Response.json({ret:0});
      if (url.endsWith('/getupdates')) return Response.json({get_updates_buf:'next',msgs:[{
        from_user_id:'owner',message_type:1,message_id:1,context_token:'ctx',
        create_time_ms:createdAt,
        item_list:[{type:1,text_item:{text:'测试'}}]
      }]});
      if (url.endsWith('/getconfig')) return Response.json({});
      sent.push(JSON.parse(opts.body).msg);
      controller.abort();
      return Response.json({ret:0,message_id:'m1'});
    });
    await plugin.gateway.startAccount({account:resolved,cfg,abortSignal:controller.signal});

    assert.equal(channel.calls.ingress.dmPolicy ?? channel.calls.ingress.policy.dmPolicy,'allowlist');
    assert.deepEqual(channel.calls.ingress.allowFrom,['owner']);
    assert.equal(channel.calls.ingress.contextBinding.sessionKey,'agent:main:owner');
    assert.equal(channel.calls.facts.message.rawBody,'测试');
    assert.equal(channel.calls.facts.route.routeSessionKey,'agent:main:owner');
    assert.equal(channel.calls.plan.replyOptions.disableBlockStreaming,true);
    assert.equal(channel.calls.plan.ctxPayload.SessionKey,'agent:main:owner');
    assert.equal(sent.length,1);
    assert.equal(sent[0].item_list[0].text_item.text,'final\nfinal');
    const saved = state(dir).load();
    assert.equal(saved.cursor,'next');
    assert.equal(saved.context_token,'ctx');
    // 窗口起点取对方消息的 create_time_ms，而不是本机接收时间。
    assert.equal(saved.last_inbound_at,createdAt);
  });

test('框架静默时不发消息，异常时不泄露错误详情', async () => {
  const run = fn => dispatch(runtime({onDispatch:fn}),{},account(),binding,'测试','1',
    new AbortController().signal);
  assert.equal(await run(async()=>{}),'');
  assert.match(await run(async()=>{throw Error('private');}),/^暂时无法获取最终结果/);
});

test('策略未放行时不回复，也不进入分发', async () => {
  const channel = runtime({ingress:{ingress:{admission:'drop',reasonCode:'dm_policy_not_allowlisted'}}});
  const text = await dispatch(channel,{},account(),binding,'测试','1',new AbortController().signal);
  assert.equal(text,'');
  assert.equal(channel.calls.plan,null);
});

test('分发前复核绑定：凭据或对端变化即拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(),'wx-auth-'));
  try {
    state(dir).save(binding);
    const channel = runtime({onDispatch:async plan => {
      plan.assertAuthority();
      return {dispatched:true};
    }});
    const signal = new AbortController().signal;
    assert.equal(await dispatch(channel,{},account({stateDir:dir}),binding,'测试','1',signal),'');

    state(dir).save({...binding, ilink_user_id:'someone-else'});
    const text = await dispatch(channel,{},account({stateDir:dir}),binding,'测试','1',signal);
    assert.match(text,/^暂时无法获取最终结果/);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test('未绑定时诊断为未配置，登录要求绝对路径', async () => {
  let plugin;
  entry.register({registrationMode:'full',registerChannel:reg=>plugin=reg.plugin,runtime:{channel:runtime()}});
  const cfg = {channels:{[plugin.id]:{enabled:true,stateDir:'relative/path'}}};
  const resolved = plugin.config.resolveAccount(cfg);
  assert.equal(plugin.config.isConfigured(resolved,cfg),false);
  assert.deepEqual(plugin.config.inspectAccount(cfg),{
    enabled:true, configured:false, tokenStatus:'missing'
  });
  await assert.rejects(plugin.auth.login({cfg}),/stateDir/);
  const policy = plugin.security.resolveDmPolicy({cfg, account:resolved});
  assert.equal(policy.policy,'allowlist');
  assert.equal(policy.allowFromPath,'channels.wechat-openclaw.allowFrom');
});

test('主动推送只允许绑定者，并复用持久化的上下文令牌', async t => {
  const dir = mkdtempSync(join(tmpdir(),'wx-out-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  state(dir).save({...binding, context_token:'ctx', last_inbound_at:Date.now()});
  const cfg = {channels:{[id]:{enabled:true,stateDir:dir}}};
  const sent = [];
  t.mock.method(globalThis,'fetch',async (_url,opts)=>{
    sent.push(JSON.parse(opts.body).msg);
    return Response.json({ret:0,message_id:'7538142063337106440'});
  });
  const result = await plugin.outbound.sendText({cfg, to:id + ':owner', text:'你好'});
  assert.equal(result.channel,id);
  // 用服务端 message_id 作为投递凭据，而不是本地 client_id。
  assert.equal(result.messageId,'7538142063337106440');
  assert.equal(sent.length,1);
  assert.equal(sent[0].to_user_id,'owner');
  assert.equal(sent[0].context_token,'ctx');
  assert.equal(sent[0].item_list[0].text_item.text,'你好');
  await assert.rejects(plugin.outbound.sendText({cfg, to:'someone-else', text:'x'}),
    /只能向已绑定的微信用户/);
  await assert.rejects(plugin.outbound.sendText({
    cfg:{channels:{[id]:{enabled:true,stateDir:join(dir,'missing')}}}, to:'owner', text:'x'
  }), /请先完成微信绑定/);

  // 微信 24 小时硬限制：窗口过期或起点未知时不发请求，按“未发送”返回而不是抛错。
  state(dir).save({...binding, context_token:'ctx', last_inbound_at:Date.now() - 24 * 60 * 60 * 1000});
  assert.deepEqual(await plugin.outbound.sendText({cfg, to:'owner', text:'x'}), {
    channel:id, messageId:'', outcome:'not_sent', meta:{reason:'wechat_24h_window_closed'}
  });
  state(dir).save({...binding, context_token:'ctx'});
  assert.deepEqual(await plugin.outbound.sendText({cfg, to:'owner', text:'x'}), {
    channel:id, messageId:'', outcome:'not_sent', meta:{reason:'wechat_24h_window_unknown'}
  });
  assert.equal(sent.length,1);
  // 缺少会话上下文令牌仍按错误处理：这是配置/状态问题，不是“确定发不出去”。
  state(dir).save({...binding, last_inbound_at:Date.now()});
  await assert.rejects(plugin.outbound.sendText({cfg, to:'owner', text:'x'}), /会话上下文令牌/);
});

test('状态快照、显示状态与渠道摘要', () => {
  const dir = mkdtempSync(join(tmpdir(),'wx-status-'));
  try {
    state(dir).save(binding);
    const cfg = {channels:{[id]:{enabled:true,stateDir:dir}}};
    const account = plugin.config.resolveAccount(cfg);
    const snapshot = plugin.status.buildAccountSnapshot({account, cfg});
    assert.equal(snapshot.accountId,'default');
    assert.equal(snapshot.configured,true);
    assert.equal(snapshot.identity,'bot');
    assert.equal(snapshot.tokenStatus,'available');
    assert.equal(snapshot.dmPolicy,'allowlist');
    assert.equal(plugin.status.resolveAccountState({configured:true, enabled:true}),'configured');
    assert.equal(plugin.status.resolveAccountState({configured:false, enabled:true}),'not configured');
    assert.equal(plugin.status.resolveAccountState({configured:true, enabled:false}),'disabled');
    assert.deepEqual(
      plugin.status.buildChannelSummary({account, cfg, defaultAccountId:'default', snapshot}),
      {bot:'bot'}
    );
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test('渠道自持 setup 字段：键名与 CLI 长标志一致，写入渠道配置', () => {
  assert.deepEqual(plugin.setupContract.metadata.fields.map(f => f.key),['stateDir','verifyPin']);
  const parsed = plugin.setupContract.parseInput({stateDir:'/tmp/x', verifyPin:true});
  assert.equal(parsed.ok,true);
  const cfg = plugin.setupContract.applyAccountConfig({
    cfg:{channels:{}}, accountId:'default', input:parsed.value
  });
  assert.deepEqual(cfg.channels[id],{enabled:true, stateDir:'/tmp/x', verifyPin:true});
  assert.equal(plugin.setupContract.parseInput({unknown:1}).ok,false);
});

test('secret 合约导出两个名字，且不声明任何密钥路径', async () => {
  const contract = await import('./secret-contract-api.js');
  assert.ok(Array.isArray(contract.secretTargetRegistryEntries));
  assert.equal(contract.secretTargetRegistryEntries.length,0);
  assert.equal(typeof contract.collectRuntimeConfigAssignments,'function');
});

test('超过 24 小时窗口的入站消息被跳过：不调用 Agent、不发送、仍推进游标与去重',
  {timeout:5000}, async t => {
    const dir = mkdtempSync(join(tmpdir(),'wx-stale-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    state(dir).save(binding);
    const controller = new AbortController();
    const channel = runtime();
    setRuntime({channel});
    const stale = Date.now() - 25 * 60 * 60 * 1000;
    const urls = [];
    t.mock.method(globalThis,'fetch',async url=>{
      urls.push(String(url));
      if (url.endsWith('/notifystart') || url.endsWith('/notifystop')) return Response.json({ret:0});
      if (!url.endsWith('/getupdates')) return Response.json({ret:0});
      if (urls.filter(u=>u.endsWith('/getupdates')).length > 1) {
        controller.abort();
        return Response.json({msgs:[]});
      }
      return Response.json({get_updates_buf:'next',msgs:[{
        from_user_id:'owner',message_type:1,message_id:7,context_token:'ctx',
        create_time_ms:stale,
        item_list:[{type:1,text_item:{text:'旧消息'}}]
      }]});
    });
    const cfg = {channels:{[id]:{enabled:true,stateDir:dir}}};
    await plugin.gateway.startAccount({
      account:plugin.config.resolveAccount(cfg), cfg, abortSignal:controller.signal
    });
    assert.equal(channel.calls.plan,null);
    const lifecycle = u => u.endsWith('/notifystart') || u.endsWith('/notifystop');
    assert.equal(urls.filter(u=>!u.endsWith('/getupdates') && !lifecycle(u)).length,0);
    assert.deepEqual(urls.filter(lifecycle).map(u=>u.split('/').at(-1)),['notifystart','notifystop']);
    const saved = state(dir).load();
    assert.equal(saved.cursor,'next');
    assert.equal(saved.last_inbound_at,stale);
    assert.deepEqual(saved.seen,['7']);
  });

test('主动推送遇到静默丢弃（ret=0 无 message_id）时报错，不谎报成功', async t => {
  const dir = mkdtempSync(join(tmpdir(),'wx-drop-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  state(dir).save({...binding, context_token:'ctx', last_inbound_at:Date.now()});
  const cfg = {channels:{[id]:{enabled:true,stateDir:dir}}};
  t.mock.method(globalThis,'fetch',async () => Response.json({ret:0}));
  await assert.rejects(plugin.outbound.sendText({cfg, to:'owner', text:'你好'}), /静默丢弃/);
});
