import { defineChannelPluginEntry } from 'openclaw/plugin-sdk/channel-core';
import { id, plugin, setRuntime } from './channel.js';

export { dispatch, plugin } from './channel.js';

export default defineChannelPluginEntry({
  id, name:'WeChat iLink', description:'Private iLink text replies', plugin, setRuntime
});
