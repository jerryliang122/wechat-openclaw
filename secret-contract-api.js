import { createSimpleChannelSecretContract } from 'openclaw/plugin-sdk/channel-secret-basic-runtime';

// 凭据保存在 stateDir/account.json，channels.wechat-openclaw 里没有密钥字段，
// 因此这里发布一个空目标注册表，只为满足外部渠道插件的 secret 合约约定。
const channelSecrets = createSimpleChannelSecretContract({
  channelKey:'wechat-openclaw',
  label:'WeChat iLink',
  accountFields:[],
  channelFields:[],
  mode:'channel-only'
});

export const { secretTargetRegistryEntries, collectRuntimeConfigAssignments } = channelSecrets;
