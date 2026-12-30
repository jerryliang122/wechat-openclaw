import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import entry, {dispatch} from './index.js';
import {state} from './state.js';

const binding = {ilink_user_id:'owner', ilink_bot_id:'bot', bot_token:'test', cursor:''};
function runtime(dispatchReplyWithBufferedBlockDispatcher) {
  return {
    routing:{resolveAgentRoute:({peer}) => ({sessionKey:'agent:main:' + peer.id})},
    reply:{finalizeInboundContext:ctx => ctx, dispatchReplyWithBufferedBlockDispatcher}
  };
}

test('SDK 注册并启动私聊渠道，仅回传合并后的 final，停止时保留游标', {timeout:5000}, async t => {
  const dir = mkdtempSync(join(tmpdir(),'wx-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  state(dir).save(binding);
  const controller = new AbortController();
  let plugin, params;
  const channel = runtime(async p => {
    params = p;
    for (const kind of ['tool','block','final','final']) {
      await p.dispatcherOptions.deliver({text:kind},{kind});
    }
    await p.dispatcherOptions.deliver({text:'内部',isReasoning:true},{kind:'final'});
  });
  entry.register({registrationMode:'full',registerChannel:reg=>plugin=reg.plugin,runtime:{channel}});
  assert.equal(plugin.id,'wechat-openclaw');
  assert.deepEqual(plugin.capabilities.chatTypes,['direct']);
  assert.equal(plugin.capabilities.blockStreaming,false);
  assert.equal(plugin.outbound,undefined);
  const cfg = {channels:{[plugin.id]:{enabled:true,stateDir:dir}}};
  const account = plugin.config.resolveAccount(cfg);
  assert.equal(plugin.config.isConfigured(account,cfg),true);
  const sent = [];
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    if (url.endsWith('/getupdates')) return Response.json({get_updates_buf:'next',msgs:[{
      from_user_id:'owner',message_type:1,message_id:1,context_token:'ctx',
      item_list:[{type:1,text_item:{text:'测试'}}]
    }]});
    if (url.endsWith('/getconfig')) return Response.json({});
    sent.push(JSON.parse(opts.body).msg);
    controller.abort();
    return Response.json({ret:0});
  });
  await plugin.gateway.startAccount({account,cfg,abortSignal:controller.signal});
  assert.equal(params.ctx.SessionKey,'agent:main:owner');
  assert.equal(params.ctx.RawBody,'测试');
  assert.equal(params.replyOptions.disableBlockStreaming,true);
  assert.equal(sent.length,1);
  assert.equal(sent[0].item_list[0].text_item.text,'final\nfinal');
  assert.equal(state(dir).load().cursor,'next');
});

test('框架静默时不发消息，异常时不泄露错误详情', async () => {
  const run = fn => dispatch(runtime(fn),{},binding,'测试','1',new AbortController().signal);
  assert.equal(await run(async()=>{}),'');
  assert.match(await run(async()=>{throw Error('private');}),/^暂时无法获取最终结果/);
});
