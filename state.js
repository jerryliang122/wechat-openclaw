import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
export function state(dir) {
  const file = dir + '/account.json';
  function save(account) {
    mkdirSync(dir, {recursive:true, mode:0o700});
    const tmp = file + '.' + process.pid;
    writeFileSync(tmp, JSON.stringify(account), {mode:0o600, flag:'wx'});
    renameSync(tmp, file);
  }

  return {save, load: () => JSON.parse(readFileSync(file, 'utf8'))};
}
