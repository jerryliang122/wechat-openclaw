import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const id = 'wechat-openclaw';
// Extract under the project so the packaged entry can resolve the installed SDK.
const dir = mkdtempSync(join(process.cwd(), '.check-plugin-'));
try {
  execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", dir]);
  const [filename] = readdirSync(dir).filter(name => name.endsWith(".tgz"));
  execFileSync('tar', ['-xzf', join(dir, filename), '-C', dir]);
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
