import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const id = 'wechat-openclaw';
const required = [
  'index.js', 'channel.js', 'setup-entry.js', 'secret-contract-api.js',
  'openclaw.plugin.json', 'assets/icon.png', 'assets/activity.svg'
];
// Extract under the project so the packaged entry can resolve the installed SDK.
const dir = mkdtempSync(join(process.cwd(), '.check-plugin-'));
try {
  execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", dir]);
  const [filename] = readdirSync(dir).filter(name => name.endsWith(".tgz"));
  execFileSync('tar', ['-xzf', join(dir, filename), '-C', dir]);

  const packed = execFileSync('tar', ['-tzf', join(dir, filename)], {encoding:'utf8'})
    .split('\n').map(line => line.replace(/^package\//, ''));
  for (const file of required) assert.ok(packed.includes(file), `tarball is missing ${file}`);

  const setup = await import(pathToFileURL(join(dir, 'package', 'setup-entry.js')).href);
  assert.equal(setup.default?.plugin?.id, id, 'setup entry must expose the channel plugin');
  const secrets = await import(pathToFileURL(join(dir, 'package', 'secret-contract-api.js')).href);
  assert.ok(Array.isArray(secrets.secretTargetRegistryEntries), 'secret contract registry missing');
  assert.equal(typeof secrets.collectRuntimeConfigAssignments, 'function',
    'secret contract collector missing');

  const config = join(dir, 'openclaw.json');
  const home = join(dir, 'home');
  mkdirSync(home);
  writeFileSync(config, JSON.stringify({
    plugins:{allow:[id], load:{paths:[join(dir,'package')]}, entries:{[id]:{enabled:true}}},
    channels:{[id]:{enabled:true, verifyPin:true, stateDir:join(dir,'binding')}}
  }));
  const output = execFileSync(process.execPath, [
    'node_modules/openclaw/openclaw.mjs','plugins','inspect',id,'--runtime','--json'
  ], {
    encoding:'utf8', timeout:120000,
    env:{PATH:process.env.PATH, HOME:home, OPENCLAW_STATE_DIR:home, OPENCLAW_CONFIG_PATH:config}
  });
  const {plugin, diagnostics} = JSON.parse(output);
  assert.equal(plugin?.status,'loaded',JSON.stringify(diagnostics));
  assert.equal(plugin.activated,true);
  assert.equal(plugin.rootDir,join(dir,'package'));
  assert.deepEqual(plugin.channelIds,[id]);
  if (process.argv[2]) copyFileSync(join(dir,filename),join(process.argv[2],filename));
  console.log('OpenClaw loaded',filename,'and registered',id);
} finally {
  rmSync(dir,{recursive:true,force:true});
}
