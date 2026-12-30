import test from 'node:test';
import assert from 'node:assert/strict';
import {login, poll} from './bridge.js';

const account = {ilink_bot_id:'bot', ilink_user_id:'owner', bot_token:'test', cursor:''};
const message = {from_user_id:'owner', message_type:1, context_token:'ctx', message_id:42,
  item_list:[{type:1,text_item:{text:'你好'}}]};
const answer = {status:'completed',output:[{type:'message',content:[{type:'output_text',text:'收到'}]}]};
const gateway = 'http://127.0.0.1:18789';

function simulate(t, ...responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({url:String(url), headers:opts.headers, data:opts.body && JSON.parse(opts.body)});
    assert.ok(responses.length);
    return Response.json(responses.shift());
  });
  return calls;
}

test('本人扫码，二维码查询参数编码，未发送鉴权令牌', async t => {
  const calls = simulate(t,{qrcode:'a+b',qrcode_img_content:'qr'}, {...account,status:'confirmed'});
  const result = await login(q => assert.equal(q,'qr'));
  assert.equal(result.ilink_user_id,'owner');
  assert.match(calls[1].url,/qrcode=a%2Bb/);
  assert.equal(calls[1].headers.Authorization,undefined);
});

test('过滤群聊、非本人、机器人和重复消息，回复携带上下文，下一轮沿用游标', async t => {
  const calls = simulate(t,{msgs:[{...message,group_id:'g'},{...message,from_user_id:'other'},
    {...message,message_type:2},message,message],get_updates_buf:'next'},{},answer,{ret:0},{msgs:[]});
  let saved;
  await poll({...account},'gw',gateway,a => saved=structuredClone(a));
  await poll(saved,'gw',gateway,()=>{});
  assert.equal(calls.length,5);
  assert.equal(calls[2].url,gateway+'/v1/responses');
  assert.equal(calls[2].headers.Authorization,'Bearer gw');
  assert.equal(calls[2].data.input,'你好');
  assert.equal(calls[3].headers.Authorization,'Bearer test');
  assert.equal(calls[3].data.msg.context_token,'ctx');
  assert.equal(calls[3].data.msg.to_user_id,'owner');
  assert.equal(calls[3].data.msg.item_list[0].text_item.text,'收到');
  assert.equal(calls[4].data.get_updates_buf,'next');
});

test('发送失败时不推进游标', async t => {
  const calls = simulate(t,{msgs:[message], get_updates_buf:'next'},{typing_ticket:'ticket'},{},answer,{ret:1},{});
  await assert.rejects(poll({...account},'gw',gateway,assert.fail),/iLink/);
  assert.equal(calls.at(-1).data.status,2);
});

test('会话失效即停止', async t => {
  simulate(t,{errcode:-14});
  await assert.rejects(poll({...account},'gw',gateway,assert.fail),/登录失效/);
});

test('只合并最终回答的文本，开始和结束输入各一次', async t => {
  const result = {status:'completed',output:[
    {type:'message',role:'assistant',content:[{type:'output_text',text:'进度'}]},
    {type:'function_call',name:'search'},
    {type:'message',role:'assistant',phase:'final_answer',content:[
      {type:'output_text',text:'第一段'}, {type:'reasoning',text:'内部'},
      {type:'output_text',text:'第二段'}]}
  ]};
  const calls = simulate(t,{msgs:[message]},{typing_ticket:'ticket'},{},result,{ret:0},{});
  await poll({...account},'gw',gateway,()=>{});
  assert.deepEqual(calls.map(c=>c.url.split('/').at(-1)),
    ['getupdates','getconfig','sendtyping','responses','sendmessage','sendtyping']);
  assert.equal(calls[1].data.context_token,'ctx');
  assert.equal(calls[2].data.status,1);
  assert.equal(calls[3].data.stream,false);
  assert.equal(calls[4].data.msg.item_list[0].text_item.text,'第一段\n第二段');
  assert.equal(calls[5].data.status,2);
});

test('输入状态不可用且任务失败时只发送一次提示，跳过重复消息', async t => {
  const calls = simulate(t,{msgs:[message,message]},{ret:-2},{...answer,status:'failed'},{ret:0});
  await poll({...account},'gw',gateway,()=>{});
  assert.equal(calls.length,4);
  assert.match(calls.at(-1).data.msg.item_list[0].text_item.text,/无法获取最终结果/);
});

test('主动请求 PIN，重输后保留前导零，扫码通过后清除 PIN', async t => {
  const calls = simulate(t,{qrcode:'qr',qrcode_img_content:'url'},
    {status:'need_verifycode'},{status:'confirmed_but_need_verifycode'},
    {status:'scaned'},{...account,status:'confirmed'});
  const pins = ['1111','0022'];
  await login(()=>{},async()=>pins.shift(),true);
  assert.equal(calls[0].data.bot_spam_business_data,'eyJ2ZXJpZnlfcGluIjoxfQ==');
  assert.deepEqual(calls.slice(1).map(c=>new URL(c.url).searchParams.get('verify_code')),
    [null,'1111','0022',null]);
});

test('PIN 被锁定或二维码过期自动刷新，旧 PIN 不随新码发送', async t => {
  const qr = {qrcode:'old',qrcode_img_content:'one'};
  const calls = simulate(t,qr,{status:'need_verifycode'},{status:'verify_code_blocked'},
    qr,{status:'expired'},{qrcode:'new',qrcode_img_content:'two'},{...account,status:'confirmed'});
  const shown = [];
  await login(v=>shown.push(v),async()=>'1234',true);
  assert.deepEqual(shown,['one','one','two']);
  assert.deepEqual(calls[5].data,calls[0].data);
  assert.equal(new URL(calls.at(-1).url).search,'?qrcode=new');
});

test('默认不主动要求 PIN，换码最多三张',async t=>{
  const qr = {qrcode:'qr',qrcode_img_content:'url'};
  const calls = simulate(t,...Array(3).fill([qr,{status:'expired'}]).flat());
  await assert.rejects(login(()=>{},()=>{}),/稍后重新登录/);
  assert.deepEqual(calls[0].data,{local_token_list:[]});
  assert.equal(calls.length,6);
});
