import fs from 'node:fs/promises';
const commit=process.env.DEPLOY_SHA??'local';
if(commit!=='local'&&!/^[a-f0-9]{40}$/.test(commit))throw new Error('DEPLOY_SHA must be a full commit SHA or local');
// The settings version the site was built from (src/generated/settings.json, written by scripts/fetch-settings.mjs); 0 = defaults.
let settings=0;
try{settings=JSON.parse(await fs.readFile('src/generated/settings.json','utf8')).version??0;}catch{}
await fs.writeFile('dist/deployment.json',JSON.stringify({commit,settings})+'\n');
