import { defineSetupPluginEntry } from 'openclaw/plugin-sdk/channel-core';
import { plugin } from './channel.js';

// 渠道被禁用或尚未配置时，OpenClaw 只加载这个轻量入口。
export default defineSetupPluginEntry(plugin);
