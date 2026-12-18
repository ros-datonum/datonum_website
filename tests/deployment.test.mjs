import test from 'node:test';
import assert from 'node:assert/strict';
import yaml from 'js-yaml';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cloudflare} from '../deploy/cloudflare.mjs';
import {verifySite} from '../deploy/verify-site.mjs';
const commit='a'.repeat(40), zoneId='b'.repeat(32);
const json=(value,status=200)=>new Response(JSON.stringify(value),{status});

test('Cloudflare rejects a different zone without purging',async()=>{
  const calls=[];
  await assert.rejects(()=>cloudflare('purge',{token:'fixture',zoneId,fetcher:async(url,opts)=>{calls.push({url,method:opts.method});return json({success:true,result:{name:'other.example'}});}}),/no purge performed/);
  assert.equal(calls.length,1);assert.equal(calls[0].method,undefined);
});
test('Cloudflare requires confirmed API success, not only HTTP 200',async()=>{
  let n=0;await assert.rejects(()=>cloudflare('purge',{token:'fixture',zoneId,fetcher:async()=>++n===1?json({success:true,result:{name:'datonum.com'}}):json({success:false})}),/did not confirm/);
});
test('Cloudflare purges only the verified Datonum zone',async()=>{
  const calls=[];const result=await cloudflare('purge',{token:'fixture',zoneId,fetcher:async(url,opts)=>{calls.push({url,...opts});return json(calls.length===1?{success:true,result:{name:'datonum.com'}}:{success:true});}});
  assert(result.purged);assert.equal(calls[1].method,'POST');assert.deepEqual(JSON.parse(calls[1].body),{purge_everything:true});
});
test('live verification rejects stale cached deployment',async()=>{
  await assert.rejects(()=>verifySite({commit,attempts:1,fetcher:async()=>json({commit:'c'.repeat(40)})}),/does not match/);
});
test('live verification requires important pages as well as commit marker',async()=>{
  await assert.rejects(()=>verifySite({commit,attempts:1,fetcher:async url=>url.endsWith('.json')?json({commit}):new Response('not found',{status:404})}),/HTTP 404/);
});
test('live verification checks the intended version and essential routes',async()=>{
  const visited=[];const result=await verifySite({commit,attempts:1,fetcher:async url=>{visited.push(url);return url.endsWith('/api/health')?json({ok:true,db:true}):url.endsWith('.json')?json({commit}):new Response(url.endsWith('.txt')?'Sitemap: https://datonum.com/sitemap-index.xml':url.endsWith('BingSiteAuth.xml')?'<users><user>124A020669257E620E06D4D2FD869EBB</user></users>':url.endsWith('.xml')?'<sitemapindex></sitemapindex>':'<title>Datonum</title><link rel="canonical" href="https://datonum.com/">');}});
  assert(result.verified);assert.equal(visited.length,9);assert(visited.at(-1).endsWith('/api/health'));
});
test('verification cannot be redirected to an unrelated origin',async()=>{
  await assert.rejects(()=>verifySite({origin:'https://other.example',commit}),/Unexpected/);
});
const script=fileURLToPath(new URL('../deploy/github-deploy.sh',import.meta.url));
async function fixture(){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'datonum-deploy-'));
  await fs.mkdir(path.join(dir,'bin'));await fs.mkdir(path.join(dir,'repo'));await fs.mkdir(path.join(dir,'state'));
  await fs.writeFile(path.join(dir,'bin/flock'),'#!/bin/sh\nexit 0\n',{mode:0o755});
  await fs.writeFile(path.join(dir,'bin/sleep'),'#!/bin/sh\nexit 0\n',{mode:0o755});
  const env={...process.env,PATH:`${dir}/bin:${process.env.PATH}`,DATONUM_DEPLOY_ROOT:`${dir}/repo`,DATONUM_DEPLOY_STATE:`${dir}/state`,FAKE_DOCKER_LOG:`${dir}/docker.log`,FAKE_DOCKER_STATE:`${dir}/docker-state.json`};
  return {dir,env,clean:()=>fs.rm(dir,{recursive:true,force:true})};
}
test('server rejects unsafe commit input before reading the checkout',()=>{
  const r=spawnSync('bash',[script,'deploy','main; touch /tmp/not-allowed'],{encoding:'utf8'});assert.notEqual(r.status,0);assert.match(r.stderr,/Invalid commit/);
});
test('server refuses a dirty checkout without invoking Docker',async()=>{
  const f=await fixture();try{
    await fs.writeFile(`${f.dir}/bin/git`,'#!/bin/sh\ncase "$1" in branch) echo main;; status) echo " M user-file";; *) exit 99;; esac\n',{mode:0o755});
    await fs.writeFile(`${f.dir}/bin/docker`,'#!/bin/sh\necho SHOULD_NOT_RUN >&2\nexit 99\n',{mode:0o755});
    const r=spawnSync('bash',[script,'deploy',commit],{env:f.env,encoding:'utf8'});assert.notEqual(r.status,0);assert.match(r.stderr,/local changes/);assert(!r.stderr.includes('SHOULD_NOT_RUN'));
  }finally{await f.clean();}
});
test('rollback refuses to replace a newer unrelated deployment',async()=>{
  const f=await fixture();try{
    const state=`${f.dir}/state/${commit}`;await fs.mkdir(state);await fs.writeFile(`${state}/previous-image`,'sha256:old');await fs.writeFile(`${state}/project`,'datonum_website');await fs.writeFile(`${state}/compose.yaml`,'services: {}');
    await fs.writeFile(`${f.dir}/bin/docker`,'#!/bin/sh\nif [ "$1" = inspect ]; then case "$3" in *revision*) echo cccccccccccccccccccccccccccccccccccccccc;; *) echo sha256:newer;; esac; else echo MUTATION_NOT_ALLOWED >&2; exit 99; fi\n',{mode:0o755});
    const r=spawnSync('bash',[script,'rollback',commit],{env:f.env,encoding:'utf8'});assert.notEqual(r.status,0);assert.match(r.stderr,/different deployment/);assert(!r.stderr.includes('MUTATION_NOT_ALLOWED'));
  }finally{await f.clean();}
});

const fakeDocker=fileURLToPath(new URL('./fixtures/fake-docker.cjs',import.meta.url));
const initialWorld=()=>({
  web:{image:'sha256:web-old',rev:'oldweb',running:true,settings:0},api:{image:'sha256:api-old',rev:'oldapi',running:true,settings:0},db:{health:'healthy'},schema:true,
  tags:{'datonum-website:latest':'sha256:web-old','datonum-api:latest':'sha256:api-old'},revOf:{'sha256:web-old':'oldweb','sha256:api-old':'oldapi'},health:{},buildFails:{}
});
async function bingFixture({different=false,failMerge=false,world={},supersede=false,envApi='API_SECRET=do-not-print\n',envDb='DB_SECRET=do-not-print\n'}={}) {
  const f=await fixture();
  const git=(...args)=>{const r=spawnSync('/usr/bin/git',args,{cwd:`${f.dir}/repo`,encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
  git('init','-b','main');git('config','user.email','test@example.invalid');git('config','user.name','Test');
  await fs.writeFile(`${f.dir}/repo/.gitignore`,'.env\n.env.api\n.env.db\n');git('add','.');git('commit','-m','base');const base=git('rev-parse','HEAD');
  await fs.mkdir(`${f.dir}/repo/public`);await fs.writeFile(`${f.dir}/repo/public/BingSiteAuth.xml`,'<users><user>fixture</user></users>');git('add','.');git('commit','-m','preserve Bing');const target=git('rev-parse','HEAD');git('update-ref','refs/remotes/origin/main',target);git('reset','--hard',base);
  await fs.mkdir(`${f.dir}/repo/public`,{recursive:true});await fs.writeFile(`${f.dir}/repo/public/BingSiteAuth.xml`,different?'different server verification':'<users><user>fixture</user></users>');await fs.writeFile(`${f.dir}/repo/.env`,'PUBLIC_FIXTURE=true');
  if(envApi!==null)await fs.writeFile(`${f.dir}/repo/.env.api`,envApi);if(envDb!==null)await fs.writeFile(`${f.dir}/repo/.env.db`,envDb);
  await fs.writeFile(`${f.dir}/bin/git`,`#!/bin/sh\ncase "$1" in\nremote) echo git@github.com:ros-datonum/datonum_website.git;;\nfetch) n=$(cat "$0.n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$0.n"; if [ -f "$0.supersede" ] && [ $n -ge 2 ]; then /usr/bin/git update-ref refs/remotes/origin/main ${base}; fi; exit 0;;\n${failMerge?'merge) echo "fixture merge failure" >&2; exit 1;;':''}\n*) exec /usr/bin/git "$@";;\nesac\n`,{mode:0o755});
  if(supersede)await fs.writeFile(`${f.dir}/bin/git.supersede`,'');
  await fs.symlink(fakeDocker,`${f.dir}/bin/docker`);
  await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify({...initialWorld(),...world}));await fs.writeFile(f.env.FAKE_DOCKER_LOG,'');
  const run=(...args)=>spawnSync('bash',[script,...args],{env:f.env,encoding:'utf8'});
  const calls=async()=>(await fs.readFile(f.env.FAKE_DOCKER_LOG,'utf8')).split('\n').filter(l=>l&&!l.startsWith('#'));
  const state=async()=>JSON.parse(await fs.readFile(f.env.FAKE_DOCKER_STATE,'utf8'));
  return {...f,git,target,base,run,calls,state,stateDir:`${f.dir}/state/${target}`};
}
test('server adopts only an exact matching untracked Bing file and retains its backup',async()=>{
  const f=await bingFixture({world:{buildFails:{'datonum-api':true}}});try{
    const r=spawnSync('bash',[script,'deploy',f.target],{env:f.env,encoding:'utf8'});assert.equal(r.status,3,r.stderr);assert.match(r.stderr,/fixture build stop/);
    assert.equal(f.git('status','--porcelain'),'');assert.equal(f.git('rev-parse','HEAD'),f.target);
    assert.equal(await fs.readFile(`${f.dir}/state/${f.target}/BingSiteAuth.xml`,'utf8'),await fs.readFile(`${f.dir}/repo/public/BingSiteAuth.xml`,'utf8'));
  }finally{await f.clean();}
});
test('server refuses a different untracked Bing verification without overwriting it',async()=>{
  const f=await bingFixture({different:true});try{
    const r=spawnSync('bash',[script,'deploy',f.target],{env:f.env,encoding:'utf8'});assert.notEqual(r.status,0);assert.match(r.stderr,/Bing verification differs/);
    assert.equal(await fs.readFile(`${f.dir}/repo/public/BingSiteAuth.xml`,'utf8'),'different server verification');
    assert.equal(f.git('status','--porcelain'),'?? public/');
  }finally{await f.clean();}
});
test('server restores the exact Bing file if its fast-forward merge fails',async()=>{
  const f=await bingFixture({failMerge:true});try{
    const r=spawnSync('bash',[script,'deploy',f.target],{env:f.env,encoding:'utf8'});assert.notEqual(r.status,0);assert.match(r.stderr,/fixture merge failure/);
    assert.equal(await fs.readFile(`${f.dir}/repo/public/BingSiteAuth.xml`,'utf8'),'<users><user>fixture</user></users>');
  }finally{await f.clean();}
});

// --- API and Postgres containers (static checks; no Docker needed) ---
const root=new URL('../',import.meta.url);
const read=f=>fs.readFile(new URL(f,root),'utf8');
const compose=await read('docker-compose.yml');
const nginx=await read('nginx.conf');
const dockerfileApi=await read('Dockerfile.api');
const service=name=>{const m=compose.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|^\\S|(?![\\s\\S]))`,'m'));assert(m,`service ${name}`);return m[1];};
const apiSvc=service('datonum-api'),dbSvc=service('datonum-db'),webSvc=service('datonum-website');
const names=text=>text.split('\n').map(l=>l.trim()).filter(l=>l&&!l.startsWith('#')).map(l=>l.split('=')[0]);

test('compose: Postgres 17 container is isolated, healthy, non-published and log-capped',()=>{
  assert.match(dbSvc,/image: postgres:17-alpine/);
  assert.match(dbSvc,/env_file:\s*\n\s*- \.env\.db|env_file: \.env\.db/);
  assert.match(dbSvc,/datonum-db-data:\/var\/lib\/postgresql\/data/);
  assert.match(dbSvc,/pg_isready -h 127\.0\.0\.1 -U datonum -d datonum/,'healthcheck over TCP, matching POSTGRES_USER/DB');
  assert.match(dbSvc,/POSTGRES_USER: datonum/);assert.match(dbSvc,/POSTGRES_DB: datonum/);
  assert.match(dbSvc,/restart: unless-stopped/);
  assert.match(dbSvc,/max-size: "1m"/);assert.match(dbSvc,/max-file: "2"/);
  assert.match(dbSvc,/datonum_internal/);assert.doesNotMatch(dbSvc,/ai_stack_public_proxy/);
  assert.doesNotMatch(dbSvc,/^\s+ports:/m);
});
test('compose: API container is non-root-capable, read-only, depends on a healthy db and is not published',()=>{
  assert.match(apiSvc,/dockerfile: Dockerfile\.api/);
  assert.match(apiSvc,/\.env\.api/);
  assert.match(apiSvc,/datonum-db:\s*\n\s*condition: service_healthy/);
  assert.match(apiSvc,/datonum-api-data:\/data/);
  assert.match(apiSvc,/read_only: true/);assert.match(apiSvc,/tmpfs:\s*\n\s*- \/tmp:size=64m\s*$/m);
  assert.match(apiSvc,/cap_drop:\s*\n\s*- ALL\b/);assert.match(apiSvc,/security_opt:\s*\n\s*- no-new-privileges:true/);
  assert.match(apiSvc,/restart: unless-stopped/);
  assert.match(apiSvc,/max-size: "1m"/);assert.match(apiSvc,/max-file: "2"/);
  assert.match(apiSvc,/healthcheck:[\s\S]*\/api\/health/);
  assert.match(apiSvc,/datonum_internal/);assert.doesNotMatch(apiSvc,/ai_stack_public_proxy/);
  assert.doesNotMatch(apiSvc,/^\s+ports:/m);
  assert.doesNotMatch(apiSvc,/TEST_HOOKS|JOBS/);
});
test('compose: public values are in environment, secrets are not',()=>{
  assert.match(apiSvc,/SITE_URL: https:\/\/datonum\.com/);
  assert.match(apiSvc,/MAIL_FROM: "?Datonum <hello@datonum\.com>"?/);
  assert.match(apiSvc,/ADMIN_EMAILS: hello@datonum\.com,ros@datonum\.com$/m);
  assert.match(apiSvc,/GITHUB_REPO: ros-datonum\/datonum_website/);
  for(const s of ['BREVO_API_KEY','CODE_PEPPER','GOOGLE_CLIENT_SECRET','MICROSOFT_CLIENT_SECRET','POSTGRES_PASSWORD','GITHUB_DEPLOY_TOKEN'])assert.doesNotMatch(compose,new RegExp(`${s}\\s*[:=]\\s*\\S`),s);
});
test('compose: the site joins both networks, no service publishes ports, internal network can reach out',()=>{
  assert.match(webSvc,/ai_stack_public_proxy/);assert.match(webSvc,/datonum_internal/);
  assert.doesNotMatch(compose,/^\s+ports:/m);
  assert.match(compose,/^  datonum_internal:/m);assert.doesNotMatch(compose,/internal:\s*true/);
  assert.match(compose,/^  datonum-db-data:\n    name: datonum-db-data$/m);assert.match(compose,/^  datonum-api-data:\n    name: datonum-api-data$/m);
  assert.match(compose,/^  datonum_internal:\n    name: datonum_internal$/m);
  assert.match(compose,/ai_stack_public_proxy:\s*\n\s+external: true/);
});
test('Dockerfile.api: Node 22, Postgres 17 client, multi-stage, non-root, read-only-friendly',()=>{
  assert.match(dockerfileApi,/^FROM node:22-\S+ AS build/m);
  assert.match(dockerfileApi,/npm ci/);assert.match(dockerfileApi,/npm run build:api/);
  assert.match(dockerfileApi,/postgresql-client-17|postgresql17-client/);
  assert.doesNotMatch(dockerfileApi,/postgresql-client(\s|$)/);
  const runtime=dockerfileApi.split(/^FROM /m).pop();
  assert.match(runtime,/COPY --from=build [^\n]*dist-api/);
  assert.doesNotMatch(runtime,/npm ci|COPY \. /);
  assert.match(runtime,/^USER (node|\d+)/m);
  assert.match(runtime,/WORKDIR [^\n]*dist-api|WORKDIR \/app/);
  assert.match(runtime,/CMD \["node", "server\.mjs"\]/);
  assert.match(runtime,/HEALTHCHECK[\s\S]*"node", "-e"[\s\S]*\/api\/health/);
  assert.doesNotMatch(runtime.match(/HEALTHCHECK[\s\S]*?\n(?=CMD \["node")/)[0],/curl/,'healthcheck uses node, not curl');
  assert.match(runtime,/apt-get purge[^\n]*curl/,'curl is build-time only');
  assert.match(runtime,/\/data/);
});
test('nginx: /api/geo stays first; /api/ proxies through a variable upstream with the Cloudflare headers',()=>{
  const geo=nginx.indexOf('location = /api/geo'),api=nginx.indexOf('location /api/');
  assert(geo>-1&&api>geo,'geo before /api/');
  const block=nginx.slice(api,nginx.indexOf('\n    }',api));
  assert.match(nginx,/resolver 127\.0\.0\.11 valid=10s;/);
  assert.match(block,/set \$api_upstream http:\/\/datonum-api:8787;/);
  assert.match(block,/proxy_pass \$api_upstream;/);
  assert.match(block,/client_max_body_size 9m;/);
  assert.match(block,/proxy_set_header Host \$host;/);
  assert.match(block,/proxy_set_header X-Forwarded-Proto https;/);
  assert.match(block,/proxy_set_header CF-Connecting-IP \$http_cf_connecting_ip;/);
  assert.match(block,/proxy_set_header CF-IPCountry \$http_cf_ipcountry;/);
  assert.match(block,/proxy_set_header CF-IPCity \$http_cf_ipcity;/);
  assert.doesNotMatch(block,/proxy_intercept_errors on/,'API 503s such as health db:false must pass through');
  assert.match(block,/error_page 502 503 504 = @api_unavailable;/);
  const fb=nginx.slice(nginx.indexOf('location @api_unavailable'));
  assert.match(fb,/default_type application\/json;/);assert.match(fb,/add_header Cache-Control "no-store" always;/);
  assert.match(fb,/return 503 '\{"error":"unavailable"\}';/);
});
test('nginx: /api/stream (SSE) sits before /api/, unbuffered, held up to 1 h, with the same upstream and headers',()=>{
  const at=nginx.indexOf('location = /api/stream {'),api=nginx.indexOf('location /api/');
  assert(at>-1,'stream location present');assert(at<api,'stream before /api/');
  const block=nginx.slice(at,nginx.indexOf('\n    }',at));
  assert.match(block,/set \$api_upstream http:\/\/datonum-api:8787;/);
  assert.match(block,/proxy_pass \$api_upstream;/);
  assert.match(block,/proxy_http_version 1\.1;/);
  assert.match(block,/proxy_set_header Connection '';/);
  assert.match(block,/proxy_buffering off;/);
  assert.match(block,/proxy_cache off;/);
  assert.match(block,/proxy_read_timeout 1h;/);
  assert.match(block,/resolver_timeout 2s;/);
  for(const h of [/proxy_set_header Host \$host;/,/proxy_set_header X-Forwarded-Proto https;/,/proxy_set_header CF-Connecting-IP \$http_cf_connecting_ip;/,/proxy_set_header CF-IPCountry \$http_cf_ipcountry;/,/proxy_set_header CF-IPCity \$http_cf_ipcity;/])assert.match(block,h);
  assert.match(block,/error_page 502 503 504 = @api_unavailable;/);
  assert.doesNotMatch(nginx,/^\s*gzip on;/m,'gzip would buffer text/event-stream');
});
test('nginx: the trailing-slash and .html 301 never applies under /api/ (a 301 turns a POST into a GET)',()=>{
  const rule=nginx.split('\n').find(l=>/if \(\$request_uri ~ \^\(\?!\/api\/\)/.test(l));
  assert(rule,'the slash/.html rule excludes /api/');
  const re=new RegExp(rule.match(/~ (\S+)\) \{/)[1].replace(/\\\./g,'\\.'));
  for(const u of ['/api/scans/anonymous/','/api/x.html','/api/','/api/me/index.html'])assert(!re.test(u),u);
  for(const u of ['/about/','/about.html','/custom/index.html','/apiary/','/pricing.html?a=1'])assert(re.test(u),u);
});
test('nginx: the slash/.html 301 cannot be steered to another host (//evil.com), and keeps its other behavior',()=>{
  // The same rule exists on main and needs the same fix there.
  const line=nginx.split('\n').find(l=>/if \(\$request_uri ~ \^\(\?!\/api\//.test(l));
  const re=new RegExp(line.match(/~ (\S+)\) \{/)[1]);
  const target=u=>{const m=re.exec(u);return m&&m[1];};
  for(const u of ['//evil.com/','//evil.com/x.html','///evil.com/','//evil.com/index.html','/api/','/api/x/'])assert.equal(re.test(u),false,u);
  assert.equal(target('/about/'),'/about');assert.equal(target('/about.html'),'/about');
  assert.equal(target('/custom/index.html'),'/custom');assert.equal(target('/apiary/'),'/apiary');
  assert.equal(target('/pricing.html?a=1'),'/pricing');
});
test('nginx: v1 redirects and static serving are kept',()=>{
  assert.match(nginx,/map \$uri \$v1_redirect/);assert.match(nginx,/return 301 \/;/);
  assert.match(nginx,/location \/_astro\//);assert.match(nginx,/try_files \$uri \$uri\.html =404;/);
});
test('env examples hold names only and secrets are ignored by Git and Docker builds',async()=>{
  const api=await read('.env.api.example'),db=await read('.env.db.example');
  assert.deepEqual(names(api),['DATABASE_URL','CODE_PEPPER','BREVO_API_KEY','GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','MICROSOFT_CLIENT_ID','MICROSOFT_CLIENT_SECRET',
    'STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET','STRIPE_TAX_RATE_ES','HOLDED_API_KEY','HOLDED_SERIES_ID','HOLDED_CREDIT_SERIES_ID','HOLDED_TREASURY_ID','N8N_KEY_SECRET','N8N_DENY_IPS','DATONUM_VAT_ID','FEATURES','GITHUB_DEPLOY_TOKEN']);
  assert.deepEqual(names(db),['POSTGRES_PASSWORD']);
  for(const text of [api,db])for(const l of text.split('\n').filter(l=>l&&!l.startsWith('#')))assert.match(l,/^[A-Z0-9_]+=\s*$|^DATABASE_URL=postgres:\/\/datonum:CHANGE_ME@datonum-db:5432\/datonum$/,l);
  const ignore=(await read('.gitignore')).split('\n');
  for(const p of ['.env.api','.env.db'])assert(ignore.includes(p),p);
  const dockerignore=(await read('.dockerignore')).split('\n');
  for(const p of ['.env.api','.env.db'])assert(dockerignore.includes(p),`.dockerignore ${p}`);
  const r=spawnSync('git',['check-ignore','.env.api','.env.db'],{cwd:fileURLToPath(root)});assert.equal(r.status,0);
  const ex=spawnSync('git',['check-ignore','.env.api.example','.env.db.example','.env.example'],{cwd:fileURLToPath(root)});assert.equal(ex.status,1);
});

// --- verify-site: /api/health ---
const pages=(health)=>async url=>{
  if(url.endsWith('/api/health'))return health();
  return url.endsWith('.json')?json({commit}):new Response(url.endsWith('.txt')?'Sitemap: https://datonum.com/sitemap-index.xml':url.endsWith('BingSiteAuth.xml')?'<users><user>124A020669257E620E06D4D2FD869EBB</user></users>':url.endsWith('.xml')?'<sitemapindex></sitemapindex>':'<title>Datonum</title><link rel="canonical" href="https://datonum.com/">');
};
test('verify-site default: a standalone site (API unavailable, JSON 503) passes; HTML or other errors fail',async()=>{
  assert((await verifySite({commit,attempts:1,fetcher:pages(()=>json({error:'unavailable'},503))})).verified);
  assert((await verifySite({commit,attempts:1,fetcher:pages(()=>json({ok:true,db:true}))})).verified);
  await assert.rejects(()=>verifySite({commit,attempts:1,fetcher:pages(()=>new Response('<html>bad gateway</html>',{status:502}))}),/without a JSON body/);
  await assert.rejects(()=>verifySite({commit,attempts:1,fetcher:pages(()=>json({ok:false,db:false},503))}),/\/api\/health: HTTP 503/);
  await assert.rejects(()=>verifySite({commit,attempts:1,fetcher:pages(()=>json({error:'unavailable'},500))}),/HTTP 500/);
});
test('verify-site --require-api demands 200 {"ok":true,"db":true}',async()=>{
  assert((await verifySite({commit,attempts:1,requireApi:true,fetcher:pages(()=>json({ok:true,db:true}))})).verified);
  await assert.rejects(()=>verifySite({commit,attempts:1,requireApi:true,fetcher:pages(()=>json({error:'unavailable'},503))}),/expected \{"ok":true,"db":true\}/);
  await assert.rejects(()=>verifySite({commit,attempts:1,requireApi:true,fetcher:pages(()=>json({ok:true}))}),/HTTP 200/);
});
test('verify-site gives every request a timeout and exposes --require-api on the command line',async()=>{
  const signals=[];await verifySite({commit,attempts:1,timeoutMs:1234,fetcher:async(url,o)=>{signals.push(o.signal);return pages(()=>json({error:'unavailable'},503))(url);}});
  assert.equal(signals.length,9);assert(signals.every(sig=>sig instanceof AbortSignal));
  const src=await read('deploy/verify-site.mjs');assert.match(src,/requireApi:args\.includes\('--require-api'\)/); // CLI wiring is a static check
});

test('verify-site --settings <n> also checks the marker\'s settings version; without it extra marker keys are fine',async()=>{
  const marker=settings=>async url=>url.endsWith('/deployment.json')?json({commit,settings}):pages(()=>json({ok:true,db:true}))(url);
  assert((await verifySite({commit,attempts:1,fetcher:marker(3)})).verified);
  assert((await verifySite({commit,settings:4,attempts:1,fetcher:marker(4)})).verified);
  await assert.rejects(()=>verifySite({commit,settings:4,attempts:1,fetcher:marker(3)}),/settings version 4/);
  await assert.rejects(()=>verifySite({commit,settings:4,attempts:1,fetcher:async url=>url.endsWith('/deployment.json')?json({commit}):pages(()=>json({ok:true,db:true}))(url)}),/settings version 4/);
  await assert.rejects(()=>verifySite({commit,settings:-1,attempts:1,fetcher:marker(3)}),/settings version must be/);
  const cli=(...a)=>spawnSync(process.execPath,[fileURLToPath(new URL('../deploy/verify-site.mjs',import.meta.url)),'--commit',commit,'--origin','http://127.0.0.1:1',...a],{encoding:'utf8'});
  const bad=cli('--settings','four');assert.equal(bad.status,1);assert.match(bad.stderr,/settings version must be/);
});

// --- deploy script behaviour (stub docker, real git) ---
const index=(calls,re,from=0)=>{const i=calls.findIndex((c,n)=>n>=from&&re.test(c));return i;};
const forbidden=calls=>calls.filter(c=>/^FORBIDDEN|^compose .*\b(down|rm)\b|volume|(^| )-v( |$)|--force-recreate|^(rm|stop|kill) /.test(c));
test('deploy: db is started without recreate, dumped before the API starts, API healthy before the website rolls out',async()=>{
  const f=await bingFixture();try{
    const r=f.run("deploy",f.target);assert.equal(r.status,0,r.stderr+r.stdout+(await fs.readFile(f.env.FAKE_DOCKER_LOG,"utf8")));assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
    const c=await f.calls();assert.deepEqual(forbidden(c),[]);
    const dbUp=index(c,/^compose --project-name datonum_website up -d --no-recreate datonum-db$/),psql=index(c,/^exec datonum-db psql /),dump=index(c,/^exec datonum-db pg_dump -U datonum -d datonum -Fc$/);
    const apiBuild=index(c,new RegExp(`^compose --project-name datonum_website build --build-arg DEPLOY_SHA=${f.target} datonum-api$`)),apiUp=index(c,/up -d --no-deps --no-build datonum-api$/),health=index(c,/^exec datonum-api node /,apiUp);
    const webBuild=index(c,/build .* datonum-website$/),webUp=index(c,/up -d --no-deps --no-build datonum-website$/);
    const order=[dbUp,psql,dump,apiBuild,webBuild,apiUp,health,webUp];assert(order.every(n=>n>=0),JSON.stringify(order));
    assert.equal(c[webBuild],`compose --project-name datonum_website build --build-arg DEPLOY_SHA=${f.target} datonum-website`,'a new commit builds the website as before');
    assert.deepEqual([...order].sort((a,b)=>a-b),order,'steps run in this order');
    assert.equal(await fs.readFile(`${f.stateDir}/pre-deploy.dump`,'utf8'),'PGDMP-FAKE-DUMP-1\n');
    assert.equal((await fs.stat(`${f.stateDir}/pre-deploy.dump`)).mode&0o777,0o600);
    assert.equal(await fs.readFile(`${f.stateDir}/previous-api-image`,'utf8'),'sha256:api-old\n');
    assert.equal((await f.state()).api.rev,f.target);assert.equal((await f.state()).web.rev,f.target);
    assert(!r.stdout.includes('do-not-print')&&!r.stderr.includes('do-not-print'),'secret file contents are never printed');
  }finally{await f.clean();}
});
test('deploy: the rollback snapshots are written with --no-env-resolution and hold no resolved secrets',async()=>{
  const f=await bingFixture();try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);
    const c=await f.calls();const configs=c.filter(l=>/ config( |$)/.test(l)&&!l.includes('--help')&&!/ -q$/.test(l));
    assert(configs.length>=2&&configs.every(l=>l.includes('--no-env-resolution')),configs.join('\n'));
    for(const file of ['compose.yaml','compose.api.yaml'])assert(!(await fs.readFile(`${f.stateDir}/${file}`,'utf8')).includes('resolved-secret'),file);
  }finally{await f.clean();}
});
test('deploy: each compose snapshot is validated with config -q right after it is written',async()=>{
  const f=await bingFixture();try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);
    const c=await f.calls();
    for(const file of ['compose.yaml','compose.api.yaml']){
      const written=index(c,new RegExp(`^compose --project-name datonum_website config --no-env-resolution$`),file==='compose.yaml'?0:index(c,/^compose .*config -q$/)+1);
      const checked=index(c,new RegExp(`^compose --project-name datonum_website -f ${f.stateDir.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}/${file.replace('.','\\.')} config -q$`));
      assert(written>=0&&checked>written,`${file}: written ${written}, checked ${checked}\n${c.join('\n')}`);
    }
  }finally{await f.clean();}
});
test('deploy: an invalid compose.yaml snapshot stops before anything changes, and a retry does not trust it',async()=>{
  const f=await bingFixture({world:{invalidSnapshot:'compose.yaml'}});try{
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.match(r.stderr,/not a valid Compose file/);
    const c=await f.calls();
    assert.equal(c.filter(l=>/ (up|build|stop|rm) |^(tag|exec) /.test(l)).length,0,c.join('\n'));
    assert.equal(f.git('rev-parse','HEAD'),f.base,'the checkout was not merged');
    await assert.rejects(fs.access(`${f.stateDir}/compose.yaml`));await assert.rejects(fs.access(`${f.stateDir}/previous-image`));
  }finally{await f.clean();}
});
test('deploy: an invalid compose.api.yaml snapshot stops before the database or any image is touched',async()=>{
  const f=await bingFixture({world:{invalidSnapshot:'compose.api.yaml'}});try{
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.match(r.stderr,/not a valid Compose file/);
    const c=await f.calls();
    assert.equal(c.filter(l=>/ (up|build|stop|rm) |^exec /.test(l)).length,0,c.join('\n'));
    await assert.rejects(fs.access(`${f.stateDir}/compose.api.yaml`));
  }finally{await f.clean();}
});
test('deploy: a fresh database (no schema yet) is not dumped; a first deploy records no previous API image',async()=>{
  const f=await bingFixture({world:{schema:false,api:null}});try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);
    const c=await f.calls();assert.equal(index(c,/pg_dump/),-1);await assert.rejects(fs.access(`${f.stateDir}/pre-deploy.dump`));
    await fs.access(`${f.stateDir}/api-first-deploy`);await assert.rejects(fs.access(`${f.stateDir}/previous-api-image`));
    assert(index(c,/up -d --no-deps --no-build datonum-api$/)>=0);
  }finally{await f.clean();}
});
test('deploy: an unhealthy new API with a previous image restores the previous image, fails, and leaves the website alone',async()=>{
  const f=await bingFixture({world:{health:{'sha256:datonum-api-new':false}}});try{
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.doesNotMatch(r.stdout,/DEPLOY_RESULT/);assert.match(r.stderr,/API rollout failed/);
    const c=await f.calls();const w=await f.state();
    const tag=index(c,/^tag sha256:api-old datonum-api:latest$/);assert(tag>=0,'previous image re-tagged');
    const restart=index(c,/up -d --no-deps --no-build datonum-api$/,tag);assert(restart>tag,'and restarted after the re-tag');
    assert(c[restart].includes(`-f ${f.stateDir}/compose.api.yaml`));
    assert.equal(w.api.image,'sha256:api-old');assert.equal(w.web.image,'sha256:web-old');
    assert.equal(index(c,/up .*datonum-website$/),-1,'website never activated');assert.deepEqual(forbidden(c),[]);
  }finally{await f.clean();}
});
test('deploy: an unhealthy first API deploy stops the API and fails; the website keeps its image',async()=>{
  const f=await bingFixture({world:{api:null,schema:false,health:{'sha256:datonum-api-new':false}}});try{
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.doesNotMatch(r.stdout,/DEPLOY_RESULT/);
    const c=await f.calls();const w=await f.state();
    assert(index(c,/^compose --project-name datonum_website -f \S+compose\.api\.yaml stop datonum-api$/)>=0);
    assert.equal(w.api.running,false);assert.equal(w.web.image,'sha256:web-old');assert.equal(index(c,/up .*datonum-website$/),-1);
    assert.deepEqual(forbidden(c),[]);
  }finally{await f.clean();}
});
test('deploy: a database that never becomes healthy, or a failed pg_dump, stops before the API is built',async()=>{
  for(const world of [{db:{health:'starting'}},{dumpFails:true}]){
    const f=await bingFixture({world});try{
      const r=f.run('deploy',f.target);assert.notEqual(r.status,0);
      const c=await f.calls();assert.equal(index(c,/build /),-1);assert.equal(index(c,/up -d --no-deps/),-1);assert.deepEqual(forbidden(c),[]);
      if(world.dumpFails)await assert.rejects(fs.access(`${f.stateDir}/pre-deploy.dump`));
    }finally{await f.clean();}
  }
});
test('deploy: missing or empty .env.api / .env.db is refused before the merge, naming the file',async()=>{
  for(const [opts,name] of [[{envApi:null},'.env.api'],[{envDb:null},'.env.db'],[{envApi:''},'.env.api'],[{envDb:''},'.env.db']]){
    const f=await bingFixture(opts);try{
      const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert(r.stderr.includes(`${name} in`),r.stderr);assert(!r.stderr.includes('do-not-print'));
      assert.equal(f.git('rev-parse','HEAD'),f.base,'checkout not merged');assert.deepEqual(await f.calls(),[]);
    }finally{await f.clean();}
  }
});
test('deploy: a Compose without config --no-env-resolution is refused before anything changes',async()=>{
  const f=await bingFixture({world:{composeFlag:false}});try{
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.match(r.stderr,/no "config --no-env-resolution"/);
    assert.equal(f.git('rev-parse','HEAD'),f.base);assert.equal((await f.calls()).length,1);
  }finally{await f.clean();}
});
test('deploy: the "already deployed" shortcut needs the API at the target and healthy',async()=>{
  const at={image:'sha256:x',rev:commit,running:true};
  let f=await bingFixture({world:{web:{...at,rev:undefined}}});await f.clean();
  const target=async world=>{const g=await bingFixture();const t=g.target;await fs.writeFile(g.env.FAKE_DOCKER_STATE,JSON.stringify({...initialWorld(),...world(t)}));return g;};
  // both at target and healthy, and the site serves the API's settings version: nothing is built or started
  f=await target(t=>({web:{image:'sha256:w',rev:t,running:true,settings:2},api:{image:'sha256:a',rev:t,running:true,settings:2}}));try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/DEPLOY_RESULT=deployed/);
    const c=await f.calls();assert.equal(index(c,/build |up /),-1);
  }finally{await f.clean();}
  // website at target, API still old: continue (API rolled out, website not rebuilt)
  f=await target(t=>({web:{image:'sha256:w',rev:t,running:true},api:{image:'sha256:api-old',rev:'oldapi',running:true}}));try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/DEPLOY_RESULT=deployed/);
    const c=await f.calls();assert(index(c,/build .* datonum-api$/)>=0);assert.equal(index(c,/build .* datonum-website$/),-1);assert.equal((await f.state()).api.rev,f.target);
  }finally{await f.clean();}
  // both at target but the API is unhealthy: continue and rebuild/restart it
  f=await target(t=>({web:{image:'sha256:w',rev:t,running:true},api:{image:'sha256:a',rev:t,running:false}}));try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert(index(await f.calls(),/up -d --no-deps --no-build datonum-api$/)>=0);
  }finally{await f.clean();}
});
test('rollback <sha> after a deploy restores the previous website and API images',async()=>{
  const f=await bingFixture();try{
    assert.equal(f.run('deploy',f.target).status,0);
    const r=f.run('rollback',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/ROLLBACK_RESULT=restored/);
    const w=await f.state();assert.equal(w.web.image,'sha256:web-old');assert.equal(w.api.image,'sha256:api-old');
    assert.equal(await fs.readFile(`${f.stateDir}/status`,'utf8'),'rolled_back\n');
    assert.deepEqual(forbidden(await f.calls()),[]);
    // a second rollback finds both previous images running and changes nothing
    assert.equal(f.run('rollback',f.target).status,0);
  }finally{await f.clean();}
});
test('rollback of a first API deploy stops the API; rollback refuses when a different API runs',async()=>{
  let f=await bingFixture({world:{api:null,schema:false}});try{
    assert.equal(f.run('deploy',f.target).status,0);
    const r=f.run('rollback',f.target);assert.equal(r.status,0,r.stderr);assert.equal((await f.state()).api.running,false);assert.equal((await f.state()).web.image,'sha256:web-old');
  }finally{await f.clean();}
  f=await bingFixture();try{
    assert.equal(f.run('deploy',f.target).status,0);
    const w=await f.state();w.api={image:'sha256:someone-else',rev:'cccc',running:true};await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify(w));
    const r=f.run('rollback',f.target);assert.notEqual(r.status,0);assert.match(r.stderr,/different API deployment/);
    assert.equal((await f.state()).web.rev,f.target,'nothing was changed on refusal');
  }finally{await f.clean();}
});
test('deploy: a failed website activation rolls back the website and the API',async()=>{
  const f=await bingFixture({world:{webProbe:false}});try{
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);
    const w=await f.state();assert.equal(w.web.image,'sha256:web-old');assert.equal(w.api.image,'sha256:api-old');
  }finally{await f.clean();}
});
test('deploy: state is pruned to 10 deploys and 3 dumps, keeping the target and the running baselines',async()=>{
  const f=await bingFixture();try{
    const shas=Array.from({length:14},(_,n)=>String(n+1).padStart(2,'0').repeat(20));
    for(const [n,sha] of shas.entries()){const d=`${f.dir}/state/${sha}`;await fs.mkdir(d);await fs.writeFile(`${d}/pre-deploy.dump`,'x');await fs.writeFile(`${d}/status`,'origin_verified\n');const t=new Date(Date.now()-(100-n)*86400e3);await fs.utimes(`${d}/status`,t,t);}
    const w=await f.state();w.web.rev=shas[0];w.api.rev=shas[1];await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify(w)); // the oldest two are the running baselines
    assert.equal(f.run('deploy',f.target).status,0);
    const left=(await fs.readdir(`${f.dir}/state`)).filter(n=>/^[0-9a-f]{40}$/.test(n));
    assert.equal(left.length,10+2,'10 newest plus the two protected baselines '+left.map(n=>n.slice(0,2)).sort());
    assert(left.includes(f.target)&&left.includes(shas[0])&&left.includes(shas[1]));
    const withDump=[];for(const n of left)try{await fs.access(`${f.dir}/state/${n}/pre-deploy.dump`);withDump.push(n);}catch{}
    assert.deepEqual(withDump.sort(),[f.target,shas[13],shas[12]].sort(),'dumps of the 3 newest deploys only');
  }finally{await f.clean();}
});
test('deploy: a pre-deploy dump older than 28 days is deleted even among the 3 newest deploys',async()=>{
  const f=await bingFixture();try{
    const old='aa'.repeat(20),fresh='bb'.repeat(20);
    for(const [sha,days] of [[old,29],[fresh,27]]){const d=`${f.dir}/state/${sha}`;await fs.mkdir(d);await fs.writeFile(`${d}/pre-deploy.dump`,'x');await fs.writeFile(`${d}/status`,'origin_verified\n');const t=new Date(Date.now()-days*86400e3);await fs.utimes(`${d}/pre-deploy.dump`,t,t);}
    assert.equal(f.run('deploy',f.target).status,0);
    await assert.rejects(fs.access(`${f.dir}/state/${old}/pre-deploy.dump`),'29-day-old dump removed (the prune is -mtime +28)');
    await fs.access(`${f.dir}/state/${fresh}/pre-deploy.dump`);
  }finally{await f.clean();}
});
test('all deploy scripts pass bash -n',()=>{
  for(const name of ['github-deploy.sh','actions-ssh.sh','umami-retention.sh','staging.sh']){const r=spawnSync('bash',['-n',fileURLToPath(new URL(`../deploy/${name}`,import.meta.url))],{encoding:'utf8'});assert.equal(r.status,0,`${name}: ${r.stderr}`);}
});
test('the postgres driver patch (Ruling QA9) is applied by npm ci, also in the API image build',async()=>{
  const pkg=JSON.parse(await read('package.json'));
  assert.equal(pkg.scripts.postinstall,'patch-package --error-on-fail');assert(pkg.devDependencies['patch-package']);
  const patch=await read('patches/postgres+3.4.11.patch');
  assert.match(patch,/node_modules\/postgres\/src\/connection\.js/);assert.match(patch,/if \(socket === null\)/);
  assert.equal(pkg.dependencies.postgres,'3.4.11','exact pin: the patch is for this version only');
  const lock=JSON.parse(await read('package-lock.json'));
  assert.equal(lock.packages['node_modules/postgres'].version,'3.4.11');
  assert.match(patch,/node_modules\/postgres\/src\/index\.js/);assert.match(patch,/dead = e \|\| closedError\(\)/);
  const build=dockerfileApi.split(/^FROM /m)[1];
  assert(build.indexOf('COPY patches ./patches')>=0&&build.indexOf('COPY patches ./patches')<build.indexOf('RUN npm ci'),'patches/ is in the image before npm ci');
  assert.doesNotMatch(build,/npm ci[^\n]*(--omit=dev|--production|--ignore-scripts)/);
});
test('Dockerfile.api labels the image with DEPLOY_SHA; nginx bounds the resolver wait on /api/',()=>{
  assert.match(dockerfileApi,/^ARG DEPLOY_SHA=local$/m);assert.match(dockerfileApi,/^LABEL org\.opencontainers\.image\.revision=\$DEPLOY_SHA$/m);
  assert(dockerfileApi.indexOf('ARG DEPLOY_SHA')>dockerfileApi.lastIndexOf('apt-get'),'after the slow layers');
  const api=nginx.indexOf('location /api/');assert.match(nginx.slice(api,nginx.indexOf('\n    }',api)),/resolver_timeout 2s;/);
});

test('deploy: a retry of the same commit never overwrites the first pre-migration dump',async()=>{
  const f=await bingFixture({world:{webProbe:false}});try{
    assert.notEqual(f.run('deploy',f.target).status,0);
    const first=await fs.readFile(`${f.stateDir}/pre-deploy.dump`,'utf8');assert.equal(first,'PGDMP-FAKE-DUMP-1\n');
    const w=await f.state();w.webProbe=true;await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify(w));
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);
    assert.equal(await fs.readFile(`${f.stateDir}/pre-deploy.dump`,'utf8'),first,'first dump unchanged');
    const extra=(await fs.readdir(f.stateDir)).filter(n=>/^pre-deploy\.\d+(\.\d+)?\.dump$/.test(n));
    assert.equal(extra.length,1);assert.equal(await fs.readFile(`${f.stateDir}/${extra[0]}`,'utf8'),'PGDMP-FAKE-DUMP-2\n');
  }finally{await f.clean();}
});
test('deploy: superseded at the re-check activates neither service and restores both tags; no superseded exit follows the API activation',async()=>{
  const f=await bingFixture({supersede:true});try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/^DEPLOY_RESULT=superseded$/m);
    const c=await f.calls();assert.equal(index(c,/ up -d --no-deps/),-1,'no activation');
    assert(index(c,/build .* datonum-api$/)>=0&&index(c,/build .* datonum-website$/)>=0,'both images were built first');
    const w=await f.state();assert.equal(w.tags['datonum-website:latest'],'sha256:web-old');assert.equal(w.tags['datonum-api:latest'],'sha256:api-old');
    assert.equal(w.api.rev,'oldapi');assert.equal(w.web.rev,'oldweb');
  }finally{await f.clean();}
  const src=await read('deploy/github-deploy.sh');const apiUp=src.indexOf('if ! docker compose --project-name "$project" up -d --no-deps --no-build "$api_service"');
  assert(apiUp>0&&src.lastIndexOf('DEPLOY_RESULT=superseded')<apiUp,'superseded is only decided before the API is activated'); // static check
});

// --- settings-only rebuild: the commit is live but the API's settings version differs from the site's (W10) ---
async function liveCommitFixture(world={}){
  const f=await bingFixture({world:{api:{...initialWorld().api,settings:3},...world}});
  const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);
  const w=await f.state();assert.equal(w.web.settings,3);assert.equal(w.web.rev,f.target);
  const before={web:w.web.image,api:w.api.image,dumps:w.dumps};
  // Ros saves settings: the API now answers version 4. Only calls from the next run are looked at.
  w.api.settings=4;await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify(w));await fs.writeFile(f.env.FAKE_DOCKER_LOG,'');
  const set=async patch=>{const s=await f.state();await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify({...s,...patch}));};
  return {...f,before,set};
}
const untouchedApiAndDb=(c,f,w)=>{
  for(const re of [/ build .*datonum-api$/,/ up .*datonum-api$/,/datonum-db/,/pg_dump|psql/,/ stop /])assert.equal(index(c,re),-1,`${re}\n${c.join('\n')}`);
  assert.equal(w.api.image,f.before.api);assert.equal(w.api.rev,f.target);assert.equal(w.dumps,f.before.dumps);
  assert.deepEqual(forbidden(c),[]);
};
test('deploy: a live commit whose site has an older settings version rebuilds only the website, without the cache',async()=>{
  const f=await liveCommitFixture();try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
    const c=await f.calls(),w=await f.state();
    assert.deepEqual(c.filter(l=>/ build /.test(l)),[`compose --project-name datonum_website build --no-cache --build-arg DEPLOY_SHA=${f.target} datonum-website`]);
    assert(index(c,/ up -d --no-deps --no-build datonum-website$/)>index(c,/ build /),'activated after the build');
    untouchedApiAndDb(c,f,w);
    assert.equal(w.web.settings,4,'the probe saw settings 4');assert.equal(w.web.rev,f.target);assert.notEqual(w.web.image,f.before.web);
    assert.equal(await fs.readFile(`${f.stateDir}/previous-image`,'utf8'),`${f.before.web}\n`,'previous-image is the image running just before the rebuild (W10)');
    assert.equal(w.tags[`datonum-website:rollback-${f.target}`],f.before.web,'and it keeps a tag');
    assert.equal(await fs.readFile(`${f.stateDir}/status`,'utf8'),'origin_verified\n');
    // a second dispatch finds the site at the API's version and changes nothing
    await fs.writeFile(f.env.FAKE_DOCKER_LOG,'');const again=f.run('deploy',f.target);assert.equal(again.status,0,again.stderr);assert.match(again.stdout,/^DEPLOY_RESULT=deployed$/m);
    assert.equal(index(await f.calls(),/ build | up /),-1);
  }finally{await f.clean();}
});
test('deploy: a failed settings rebuild leaves the running website untouched and fails',async()=>{
  const f=await liveCommitFixture();try{
    await f.set({buildFails:{'datonum-website':true}});
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.doesNotMatch(r.stdout,/DEPLOY_RESULT=deployed/);assert.match(r.stderr,/running website was not changed/);
    const c=await f.calls(),w=await f.state();
    assert.equal(index(c,/ up /),-1,'nothing activated');untouchedApiAndDb(c,f,w);
    assert.equal(w.web.image,f.before.web);assert.equal(w.web.settings,3);assert.equal(w.tags['datonum-website:latest'],f.before.web);
  }finally{await f.clean();}
});
test('deploy: a settings rebuild that does not serve the new version restores the previous image, not the API, and fails',async()=>{
  // e.g. SETTINGS_URL is missing from the VPS .env, so the build used the defaults
  const f=await liveCommitFixture();try{
    await f.set({builtSettings:0});
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.doesNotMatch(r.stdout,/DEPLOY_RESULT=deployed/);
    assert.match(r.stderr,/settings 4/);assert.match(r.stdout,/ROLLBACK_RESULT=restored/);
    const c=await f.calls(),w=await f.state();untouchedApiAndDb(c,f,w);
    assert.equal(w.web.image,f.before.web);assert.equal(w.web.settings,3);assert.equal(w.web.rev,f.target);assert.equal(w.tags['datonum-website:latest'],f.before.web);
    assert.equal(await fs.readFile(`${f.stateDir}/status`,'utf8'),'rolled_back\n');
  }finally{await f.clean();}
});
test('rollback <sha> after a settings rebuild restores the pre-settings site of the same commit and leaves the API',async()=>{
  const f=await liveCommitFixture();try{
    assert.equal(f.run('deploy',f.target).status,0);await fs.writeFile(f.env.FAKE_DOCKER_LOG,'');
    const r=f.run('rollback',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/ROLLBACK_RESULT=restored/);
    const c=await f.calls(),w=await f.state();
    assert.equal(w.web.image,f.before.web);assert.equal(w.web.rev,f.target);assert.equal(w.web.settings,3);
    assert.equal(w.api.image,f.before.api);assert.equal(index(c,/datonum-api/),-1);assert.deepEqual(forbidden(c),[]);
  }finally{await f.clean();}
});
test('deploy: a settings rebuild is refused when the checkout is not at the live commit',async()=>{
  const f=await liveCommitFixture();try{
    f.git('reset','--hard',f.base);
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.match(r.stderr,/checkout is not at the deployed commit/);assert.doesNotMatch(r.stdout,/DEPLOY_RESULT/);
    const c=await f.calls();assert.equal(index(c,/ build | up |^tag /),-1);assert.deepEqual(forbidden(c),[]);
  }finally{await f.clean();}
});
test('rollback <sha> after a refused settings rebuild keeps the running website and API (the workflow rolls back after any failed deploy)',async()=>{
  const f=await liveCommitFixture();try{
    f.git('reset','--hard',f.base);
    assert.notEqual(f.run('deploy',f.target).status,0);
    assert.equal(await fs.readFile(`${f.stateDir}/previous-image`,'utf8'),`${f.before.web}\n`,'previous-image is written before any refusal');
    await fs.writeFile(f.env.FAKE_DOCKER_LOG,'');
    const r=f.run('rollback',f.target);assert.equal(r.status,0,r.stderr);
    const c=await f.calls(),w=await f.state();
    assert.equal(w.web.image,f.before.web);assert.equal(w.web.rev,f.target);assert.equal(w.web.settings,3);
    assert.equal(w.api.image,f.before.api);assert.equal(w.api.rev,f.target);assert.equal(index(c,/datonum-api/),-1);assert.deepEqual(forbidden(c),[]);
  }finally{await f.clean();}
});
test('deploy: a Save during the settings rebuild is accepted when the site serves the newer version',async()=>{
  const f=await liveCommitFixture();try{
    await f.set({apiSettingsAfterBuild:5});
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);assert.match(r.stdout,/newer settings 5/);
    assert.doesNotMatch(r.stdout,/ROLLBACK_RESULT/);
    const c=await f.calls(),w=await f.state();untouchedApiAndDb(c,f,w);
    assert.equal(w.web.settings,5);assert.notEqual(w.web.image,f.before.web);
    assert.equal(await fs.readFile(`${f.stateDir}/status`,'utf8'),'origin_verified\n');
  }finally{await f.clean();}
  // a newer API version the site does not serve is still rolled back
  const g=await liveCommitFixture();try{
    await g.set({apiSettingsAfterBuild:5,builtSettings:0});
    const r=g.run('deploy',g.target);assert.notEqual(r.status,0);assert.match(r.stdout,/ROLLBACK_RESULT=restored/);
    const w=await g.state();assert.equal(w.web.image,g.before.web);assert.equal(w.web.settings,3);
  }finally{await g.clean();}
});
test('deploy: when the API settings read fails, a live commit is reported deployed as before, with one log line',async()=>{
  for(const settings of [undefined,'garbage','-1']){
    const f=await liveCommitFixture();try{
      const w=await f.state();w.api.settings=settings;await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify(w));
      const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
      assert.equal(r.stderr.trim().split('\n').length,1,r.stderr);assert.match(r.stderr,/settings version/);
      const c=await f.calls();assert.equal(index(c,/ build | up /),-1);assert.deepEqual(forbidden(c),[]);
    }finally{await f.clean();}
  }
});
// --- F-r3: a commit deploy checks that the new site carries the API's settings version ---
test('deploy: a new commit whose website was built with other settings than the API serves fails and rolls back, naming SETTINGS_URL',async()=>{
  // e.g. SETTINGS_URL is missing from the VPS .env: the build bakes in the defaults (0) while the API serves version 3
  const f=await bingFixture({world:{api:{...initialWorld().api,settings:3},builtSettings:0}});try{
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.doesNotMatch(r.stdout,/DEPLOY_RESULT=deployed/);
    const lines=r.stderr.trim().split('\n').filter(l=>/SETTINGS_URL/.test(l));assert.equal(lines.length,1,r.stderr);
    assert.match(lines[0],/settings 0 but the API serves 3/);
    assert.match(r.stdout,/ROLLBACK_RESULT=restored/);
    const w=await f.state();assert.equal(w.web.image,'sha256:web-old');assert.equal(w.api.image,'sha256:api-old');assert.equal(w.tags['datonum-website:latest'],'sha256:web-old');
    assert.equal(await fs.readFile(`${f.stateDir}/status`,'utf8'),'rolled_back\n');
    assert.deepEqual(forbidden(await f.calls()),[]);
  }finally{await f.clean();}
});
test('deploy: a new commit whose website carries the API\'s settings version deploys',async()=>{
  const f=await bingFixture({world:{api:{...initialWorld().api,settings:3}}});try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);assert.doesNotMatch(r.stderr,/SETTINGS_URL/);
    const w=await f.state();assert.equal(w.web.settings,3);assert.equal(w.web.rev,f.target);assert.equal(w.api.rev,f.target);
    assert.equal(await fs.readFile(`${f.stateDir}/status`,'utf8'),'origin_verified\n');
  }finally{await f.clean();}
});
test('deploy: a new commit whose API settings version cannot be read deploys as before',async()=>{
  for(const settings of [undefined,'garbage','-1']){
    const f=await bingFixture({world:{api:{...initialWorld().api,settings},builtSettings:0}});try{
      const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
      assert.doesNotMatch(r.stderr,/SETTINGS_URL/);assert.doesNotMatch(r.stdout,/ROLLBACK_RESULT/);
      const w=await f.state();assert.equal(w.web.rev,f.target);assert.equal(w.api.rev,f.target);
    }finally{await f.clean();}
  }
});
test('the API settings read prints a whole version and exits non-zero on any other answer',async()=>{
  const src=await read('deploy/github-deploy.sh');const js=src.match(/^api_settings_js="([^"$`\\]+)"$/m)?.[1];assert(js,'api_settings_js is a plain double-quoted string');
  assert.match(js,/http:\/\/127\.0\.0\.1:8787\/api\/settings/);
  const run=response=>spawnSync(process.execPath,['-e',`globalThis.fetch=async()=>(${response});${js}`],{encoding:'utf8'});
  const ok=run('{ok:true,json:async()=>({version:4,prices:{}})}');assert.equal(ok.status,0,ok.stderr);assert.equal(ok.stdout,'4\n');
  for(const response of ['{ok:true,json:async()=>({version:\'4\'})}','{ok:true,json:async()=>({version:-1})}','{ok:true,json:async()=>({version:1.5})}','{ok:true,json:async()=>null}',
    '{ok:true,json:async()=>{throw new SyntaxError(\'bad json\')}}','{ok:false,status:503,json:async()=>({version:4})}','Promise.reject(new Error(\'down\'))'])
    assert.equal(run(response).status,1,response);
});

// --- staging parameters ---
// The staging copy runs the same script with DATONUM_DEPLOY_PREFIX=datonum-staging, DATONUM_DEPLOY_BRANCH=<branch> and
// COMPOSE_FILE=docker-compose.staging.yml. Nothing it does may name a production container, image or Compose project.
const stagingEnv={DATONUM_DEPLOY_PREFIX:'datonum-staging',DATONUM_DEPLOY_BRANCH:'site-v2',COMPOSE_FILE:'docker-compose.staging.yml'};
const productionName=/\bdatonum-(website|api|db)\b|datonum_website/;
async function stagingFixture({world={},supersede=false}={}){
  const f=await bingFixture();
  // The checkout and origin follow site-v2; origin/main is removed so a script that still reads it fails.
  f.git('branch','-m','main','site-v2');f.git('update-ref','refs/remotes/origin/site-v2',f.target);f.git('update-ref','-d','refs/remotes/origin/main');
  await fs.writeFile(`${f.dir}/bin/git`,`#!/bin/sh\ncase "$1" in\nremote) echo git@github.com:ros-datonum/datonum_website.git;;\nfetch) echo "$*" >> "$0.fetches"; n=$(cat "$0.n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$0.n"; if [ -f "$0.supersede" ] && [ $n -ge 2 ]; then /usr/bin/git update-ref refs/remotes/origin/site-v2 ${f.base}; fi; exit 0;;\n*) exec /usr/bin/git "$@";;\nesac\n`,{mode:0o755});
  if(supersede)await fs.writeFile(`${f.dir}/bin/git.supersede`,'');
  const w=initialWorld();
  await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify({...w,prefix:'datonum-staging',project:'datonum-staging',tags:{'datonum-staging-website:latest':'sha256:web-old','datonum-staging-api:latest':'sha256:api-old'},...world}));
  Object.assign(f.env,stagingEnv);
  const fetches=async()=>(await fs.readFile(`${f.dir}/bin/git.fetches`,'utf8').catch(()=>'')).split('\n').filter(Boolean);
  const rawLog=async()=>(await fs.readFile(f.env.FAKE_DOCKER_LOG,'utf8')).split('\n').filter(Boolean);
  return {...f,fetches,rawLog};
}
test('staging: a full deploy uses only datonum-staging names and the site-v2 branch',async()=>{
  const f=await stagingFixture();try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr+r.stdout+(await fs.readFile(f.env.FAKE_DOCKER_LOG,'utf8')));assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
    const c=await f.calls();assert.deepEqual(forbidden(c),[]);
    assert.deepEqual(c.filter(l=>productionName.test(l)),[],'no production name in any docker call');
    const dbUp=index(c,/^compose --project-name datonum-staging up -d --no-recreate datonum-staging-db$/),psql=index(c,/^exec datonum-staging-db psql /),dump=index(c,/^exec datonum-staging-db pg_dump -U datonum -d datonum -Fc$/);
    const apiBuild=index(c,new RegExp(`^compose --project-name datonum-staging build --build-arg DEPLOY_SHA=${f.target} datonum-staging-api$`)),apiUp=index(c,/up -d --no-deps --no-build datonum-staging-api$/),health=index(c,/^exec datonum-staging-api node /,apiUp);
    const webBuild=index(c,new RegExp(`^compose --project-name datonum-staging build --build-arg DEPLOY_SHA=${f.target} datonum-staging-website$`)),webUp=index(c,/up -d --no-deps --no-build datonum-staging-website$/);
    const order=[dbUp,psql,dump,apiBuild,webBuild,apiUp,health,webUp];assert(order.every(n=>n>=0),JSON.stringify(order)+'\n'+c.join('\n'));
    assert.deepEqual([...order].sort((a,b)=>a-b),order,'steps run in this order');
    const w=await f.state();assert.equal(w.web.rev,f.target);assert.equal(w.api.rev,f.target);
    assert.equal(w.tags[`datonum-staging-website:rollback-${f.target}`],'sha256:web-old');assert.equal(w.tags[`datonum-staging-api:rollback-${f.target}`],'sha256:api-old');
    assert.deepEqual(Object.keys(w.tags).filter(t=>productionName.test(t)),[],'no production tag was written');
    const raw=await f.rawLog();const composeAt=raw.flatMap((l,n)=>l.startsWith('compose ')?[n]:[]);
    assert(composeAt.length>0);for(const n of composeAt)assert.equal(raw[n+1],'# COMPOSE_FILE=docker-compose.staging.yml',raw[n]);
    assert.deepEqual(await f.fetches(),['fetch origin site-v2','fetch origin site-v2']);
    assert.equal(f.git('rev-parse','HEAD'),f.target);assert.equal(f.git('branch','--show-current'),'site-v2');
  }finally{await f.clean();}
});
test('staging: rollback <sha> restores datonum-staging images only',async()=>{
  const f=await stagingFixture();try{
    assert.equal(f.run('deploy',f.target).status,0);await fs.writeFile(f.env.FAKE_DOCKER_LOG,'');
    const r=f.run('rollback',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/ROLLBACK_RESULT=restored/);
    const c=await f.calls();assert(c.length>0);assert.deepEqual(c.filter(l=>productionName.test(l)),[]);assert.deepEqual(forbidden(c),[]);
    const w=await f.state();assert.equal(w.web.image,'sha256:web-old');assert.equal(w.api.image,'sha256:api-old');
    assert.equal(w.tags['datonum-staging-website:latest'],'sha256:web-old');assert.equal(w.tags['datonum-staging-api:latest'],'sha256:api-old');
  }finally{await f.clean();}
});
test('staging: the checkout must be on DATONUM_DEPLOY_BRANCH',async()=>{
  const f=await stagingFixture();try{
    f.git('branch','-m','site-v2','main');
    const r=f.run('deploy',f.target);assert.notEqual(r.status,0);assert.match(r.stderr,/Server checkout must be on site-v2/);
    assert.deepEqual(await f.calls(),[]);assert.equal(f.git('rev-parse','HEAD'),f.base);
  }finally{await f.clean();}
});
test('staging: superseded is judged against origin/<branch>',async()=>{
  const f=await stagingFixture({supersede:true});try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/^DEPLOY_RESULT=superseded$/m);
    const c=await f.calls();assert.equal(index(c,/ up -d --no-deps/),-1,'no activation');
    const w=await f.state();assert.equal(w.tags['datonum-staging-website:latest'],'sha256:web-old');assert.equal(w.tags['datonum-staging-api:latest'],'sha256:api-old');
  }finally{await f.clean();}
});
// A git and a docker that only record that they ran: a refusal must come before either.
async function refusalFixture(){
  const f=await fixture();
  await fs.writeFile(`${f.dir}/bin/git`,`#!/bin/sh\necho "git $*" >> "${f.dir}/called"\nexit 99\n`,{mode:0o755});
  await fs.writeFile(`${f.dir}/bin/docker`,`#!/bin/sh\necho "docker $*" >> "${f.dir}/called"\nexit 99\n`,{mode:0o755});
  // env values given as undefined are removed (e.g. {DATONUM_DEPLOY_STATE:undefined} runs without it).
  const run=(env,...args)=>{const e={...f.env};for(const k of Object.keys(stagingEnv))delete e[k];Object.assign(e,env);for(const k of Object.keys(e))if(e[k]===undefined)delete e[k];return spawnSync('bash',[script,...args],{env:e,encoding:'utf8'});};
  const called=async()=>(await fs.readFile(`${f.dir}/called`,'utf8').catch(()=>''));
  return {...f,run,called};
}
test('deploy: mixed staging and production settings are refused before git or docker',async()=>{
  const f=await refusalFixture();try{
    for(const env of [{COMPOSE_FILE:'docker-compose.staging.yml'},{DATONUM_DEPLOY_PREFIX:'datonum-staging'},{COMPOSE_FILE:'other.yml'},{COMPOSE_FILE:''}]){
      for(const op of ['deploy','rollback']){
        const r=f.run(env,op,commit);assert.equal(r.status,2,JSON.stringify(env)+r.stderr);assert.match(r.stderr,/Staging and production settings are mixed/);
        assert.equal(await f.called(),'',JSON.stringify(env));
      }
    }
  }finally{await f.clean();}
});
test('deploy: unsafe prefix or branch values are refused',async()=>{
  const f=await refusalFixture();try{
    for(const prefix of ['Datonum','a b','-x','x;y','','x','x-']){
      const r=f.run({DATONUM_DEPLOY_PREFIX:prefix,COMPOSE_FILE:'docker-compose.staging.yml'},'deploy',commit);
      assert.equal(r.status,2,JSON.stringify(prefix)+r.stderr);assert.match(r.stderr,/Invalid DATONUM_DEPLOY_PREFIX/);
    }
    for(const branch of ['a..b','-x','a b','x;y','','main/../x']){
      const r=f.run({DATONUM_DEPLOY_BRANCH:branch},'deploy',commit);
      assert.equal(r.status,2,JSON.stringify(branch)+r.stderr);assert.match(r.stderr,/Invalid DATONUM_DEPLOY_BRANCH/);
    }
    assert.equal(await f.called(),'');
  }finally{await f.clean();}
});
test('deploy: production names build only main, and staging needs its own root and state',async()=>{
  const f=await refusalFixture();try{
    const home=f.env.HOME||os.homedir(),staging={...stagingEnv};
    const cases=[
      {DATONUM_DEPLOY_BRANCH:'site-v2'},
      {DATONUM_DEPLOY_BRANCH:'site-v2',DATONUM_DEPLOY_PREFIX:'datonum'},
      {...staging,DATONUM_DEPLOY_STATE:undefined},
      {...staging,DATONUM_DEPLOY_ROOT:undefined},
      {...staging,DATONUM_DEPLOY_STATE:''},
      {...staging,DATONUM_DEPLOY_ROOT:''},
      {...staging,DATONUM_DEPLOY_ROOT:'/opt/datonum_website'},
      {...staging,DATONUM_DEPLOY_ROOT:'/opt/datonum_website/'},
      {...staging,DATONUM_DEPLOY_STATE:`${home}/.local/state/datonum-website-deploy`},
      {...staging,DATONUM_DEPLOY_STATE:`${home}/.local/state//datonum-website-deploy/`},
    ];
    for(const env of cases)for(const op of ['deploy','rollback']){
      const r=f.run(env,op,commit);assert.equal(r.status,2,op+' '+JSON.stringify(env)+r.stderr);assert.match(r.stderr,/Staging and production settings are mixed/);
    }
    assert.equal(await f.called(),'');
    // the fixture's own root and state with the staging settings get past the guard (to the stub git, which records it)
    const r=f.run({...staging,DATONUM_DEPLOY_BRANCH:'site-v2'},'deploy',commit);assert.notEqual(r.status,2,r.stderr);assert.doesNotMatch(r.stderr,/mixed/);
    assert.match(await f.called(),/^git /);
  }finally{await f.clean();}
});

// --- staging compose ---
// docker-compose.staging.yml is a full copy of docker-compose.yml under staging names. The first test maps the staging
// document back to production names and requires it to equal production, so a change made to one file only is caught.
const stagingText=await read('docker-compose.staging.yml');
const loadYaml=text=>yaml.load(text);
const stagingNames={
  services:{'datonum-staging-website':'datonum-website','datonum-staging-api':'datonum-api','datonum-staging-db':'datonum-db'},
  volumes:{'datonum-staging-db-data':'datonum-db-data','datonum-staging-api-data':'datonum-api-data'},
  networks:{datonum_staging_internal:'datonum_internal'},
};
const sortedNetworks=svc=>{const n=svc.networks;return n===undefined?undefined:(Array.isArray(n)?[...n]:Object.keys(n)).sort();};
const back=(map,name)=>map[name]??name;
const mapVolumeSpec=s=>{const i=s.indexOf(':');return i<0?s:back(stagingNames.volumes,s.slice(0,i))+s.slice(i);};
function normaliseStaging(doc){
  const d=structuredClone(doc),services={};
  for(const [key,svc] of Object.entries(d.services)){
    if(svc.container_name!==undefined)svc.container_name=back(stagingNames.services,svc.container_name);
    if(svc.image!==undefined)svc.image=back(stagingNames.services,svc.image);
    if(svc.depends_on)svc.depends_on=Object.fromEntries(Object.entries(svc.depends_on).map(([k,v])=>[back(stagingNames.services,k),v]));
    if(svc.volumes)svc.volumes=svc.volumes.map(mapVolumeSpec);
    if(svc.environment?.SITE_URL==='https://staging.datonum.com')svc.environment.SITE_URL='https://datonum.com';
    if(svc.networks)svc.networks=sortedNetworks(svc).map(n=>back(stagingNames.networks,n)).sort();
    services[back(stagingNames.services,key)]=svc;
  }
  d.services=services;
  d.volumes=Object.fromEntries(Object.entries(d.volumes).map(([k,v])=>[back(stagingNames.volumes,k),{...v,name:back(stagingNames.volumes,v.name)}]));
  d.networks=Object.fromEntries(Object.entries(d.networks).map(([k,v])=>[back(stagingNames.networks,k),{...v,name:back(stagingNames.networks,v.name)}]));
  return d;
}
function normaliseProduction(doc){
  const d=structuredClone(doc);
  for(const svc of Object.values(d.services))if(svc.networks)svc.networks=sortedNetworks(svc);
  return d;
}
test('staging compose: equals production after the name mapping',()=>{
  assert.deepEqual(normaliseStaging(loadYaml(stagingText)),normaliseProduction(loadYaml(compose)));
});
test('staging compose: names, aliases and isolation',()=>{
  const d=loadYaml(stagingText),svc=d.services;
  assert.deepEqual(Object.keys(svc).sort(),['datonum-staging-api','datonum-staging-db','datonum-staging-website']);
  for(const [k,v] of Object.entries(svc))assert.equal(v.container_name,k);
  assert.equal(svc['datonum-staging-website'].image,'datonum-staging-website');
  assert.equal(svc['datonum-staging-api'].image,'datonum-staging-api');
  assert.deepEqual(Object.values(d.volumes).map(v=>v.name).sort(),['datonum-staging-api-data','datonum-staging-db-data']);
  assert.deepEqual(Object.keys(d.volumes).sort(),['datonum-staging-api-data','datonum-staging-db-data']);
  const internal=d.networks.datonum_staging_internal;
  assert.equal(internal.name,'datonum_staging_internal');assert.notEqual(internal.external,true);assert.notEqual(internal.internal,true);
  assert.equal(d.networks.ai_stack_public_proxy.external,true);
  const members=n=>Object.keys(svc).filter(k=>sortedNetworks(svc[k]).includes(n));
  assert.deepEqual(members('ai_stack_public_proxy'),['datonum-staging-website']);
  const web=svc['datonum-staging-website'].networks,proxyEntry=Array.isArray(web)?null:web.ai_stack_public_proxy;
  assert(!proxyEntry||proxyEntry.aliases===undefined,'no alias on the shared proxy network');
  for(const [name,alias] of [['datonum-staging-api','datonum-api'],['datonum-staging-db','datonum-db']]){
    assert.deepEqual(sortedNetworks(svc[name]),['datonum_staging_internal']);
    assert.deepEqual(svc[name].networks.datonum_staging_internal.aliases,[alias]);
  }
  const webNets=svc['datonum-staging-website'].networks;
  for(const v of Array.isArray(webNets)?[]:Object.values(webNets))assert(!v||v.aliases===undefined,'the website has no alias');
  assert.equal(svc['datonum-staging-api'].environment.SITE_URL,'https://staging.datonum.com');
  for(const [k,v] of Object.entries(svc))assert.equal(v.ports,undefined,`${k} publishes no port`);
  assert.doesNotMatch(stagingText,/datonum_internal/);
  assert.doesNotMatch(stagingText,/datonum-db-data|datonum-api-data/);
});
test('staging compose: a production change that is not mirrored fails the drift check',()=>{
  const d=loadYaml(stagingText);d.services['datonum-staging-api'].tmpfs=['/tmp:size=128m'];
  assert.throws(()=>assert.deepEqual(normaliseStaging(d),normaliseProduction(loadYaml(compose))));
});

// --- staging.sh ---
// deploy/staging.sh is run on the VPS as `git show origin/site-v2:deploy/staging.sh | bash -s -- <command>`, so these tests
// feed it on stdin too. The checkout is a real Git repository: main (whose deploy script is a "checkout copy" that must
// never run) and site-v2 (a stub deploy script that prints what it got, and docker-compose.staging.yml). Fetches are
// recorded and skipped; every other git call goes to real Git. Docker is fake-docker.cjs in a staging world.
const stagingSh=fileURLToPath(new URL('../deploy/staging.sh',import.meta.url));
const stagingStub=`#!/usr/bin/env bash
# carries the staging guard text: Staging and production settings are mixed
echo "STUB_ARGS=$*"
for v in DATONUM_DEPLOY_ROOT DATONUM_DEPLOY_STATE DATONUM_DEPLOY_PREFIX DATONUM_DEPLOY_BRANCH COMPOSE_FILE; do echo "$v=\${!v-unset}"; done
exit "\${STUB_EXIT:-0}"
`;
const freshStagingWorld=()=>({prefix:'datonum-staging',project:'datonum-staging',web:null,api:null,db:null,tags:{},revOf:{},health:{},buildFails:{}});
async function stagingShFixture({world={}}={}){
  const f=await fixture(),repo=`${f.dir}/repo`;
  const git=(...args)=>{const r=spawnSync('/usr/bin/git',args,{cwd:repo,encoding:'utf8'});assert.equal(r.status,0,args.join(' ')+r.stderr);return r.stdout.trim();};
  git('init','-q','-b','main');git('config','user.email','test@example.invalid');git('config','user.name','Test');
  git('remote','add','origin','git@github.com:ros-datonum/datonum_website.git');
  await fs.writeFile(`${repo}/.gitignore`,'.env\n.env.api\n.env.db\n');await fs.mkdir(`${repo}/deploy`);
  await fs.writeFile(`${repo}/deploy/github-deploy.sh`,'#!/usr/bin/env bash\necho CHECKOUT_COPY_RAN\nexit 42\n');
  git('add','.');git('commit','-qm','main');const main=git('rev-parse','HEAD');
  await fs.writeFile(`${repo}/deploy/github-deploy.sh`,stagingStub);await fs.writeFile(`${repo}/docker-compose.staging.yml`,'name: staging-fixture\nservices: {}\n');
  git('add','.');git('commit','-qm','site-v2');const siteV2=git('rev-parse','HEAD');
  git('checkout','-q',main);await fs.writeFile(`${repo}/other.txt`,'diverged\n');git('add','.');git('commit','-qm','diverged');const diverged=git('rev-parse','HEAD');
  git('checkout','-q','-B','site-v2',main);git('branch','-D','main');
  for(const [ref,sha] of [['main',main],['site-v2',siteV2],['feature',siteV2],['diverged',diverged]])git('update-ref',`refs/remotes/origin/${ref}`,sha);
  for(const name of ['.env','.env.api','.env.db'])await fs.writeFile(`${repo}/${name}`,'FIXTURE=1\n');
  await fs.writeFile(`${f.dir}/bin/git`,'#!/bin/sh\necho "$*" >> "$0.calls"\ncase "$1" in fetch) exit 0;; esac\nexec /usr/bin/git "$@"\n',{mode:0o755});
  await fs.symlink(fakeDocker,`${f.dir}/bin/docker`);
  await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify({...freshStagingWorld(),...world}));await fs.writeFile(f.env.FAKE_DOCKER_LOG,'');
  const env={...f.env,HOME:f.dir,DATONUM_STAGING_ROOT:repo};delete env.DATONUM_DEPLOY_ROOT;delete env.DATONUM_DEPLOY_STATE;
  const text=await fs.readFile(stagingSh,'utf8');
  const run=(args,extra={})=>spawnSync('bash',['-s','--',...args],{env:{...env,...extra},input:text,encoding:'utf8'});
  const calls=async()=>(await fs.readFile(f.env.FAKE_DOCKER_LOG,'utf8')).split('\n').filter(l=>l&&!l.startsWith('#'));
  const gitCalls=async()=>(await fs.readFile(`${f.dir}/bin/git.calls`,'utf8').catch(()=>'')).split('\n').filter(Boolean);
  const setWorld=async w=>fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify({...freshStagingWorld(),...w}));
  return {...f,repo,git,main,siteV2,diverged,env,run,calls,gitCalls,setWorld};
}
test('staging.sh deploy runs the target commit\'s deploy script with the staging environment',async()=>{
  const f=await stagingShFixture();try{
    const r=f.run(['deploy']);assert.equal(r.status,0,r.stderr+r.stdout);
    assert.doesNotMatch(r.stdout+r.stderr,/CHECKOUT_COPY_RAN/,'the checkout\'s own copy did not run');
    const expect=(op,sha,branch)=>[`STUB_ARGS=${op} ${sha}`,`DATONUM_DEPLOY_ROOT=${f.repo}`,`DATONUM_DEPLOY_STATE=${f.dir}/.local/state/datonum-staging-deploy`,
      'DATONUM_DEPLOY_PREFIX=datonum-staging',`DATONUM_DEPLOY_BRANCH=${branch}`,'COMPOSE_FILE=docker-compose.staging.yml'].join('\n')+'\n';
    assert.equal(r.stdout,expect('deploy',f.siteV2,'site-v2'));
    assert.deepEqual((await f.gitCalls()).filter(c=>c.startsWith('fetch')),['fetch origin site-v2']);
    // another branch, and the deploy script's exit status is staging.sh's
    const b=f.run(['deploy','feature']);assert.equal(b.status,0,b.stderr);assert.equal(b.stdout,expect('deploy',f.siteV2,'feature'));
    const fail=f.run(['deploy'],{STUB_EXIT:'5'});assert.equal(fail.status,5);
    // rollback <sha> [branch] runs <sha>'s script with rollback <sha>
    const rb=f.run(['rollback',f.siteV2]);assert.equal(rb.status,0,rb.stderr);assert.equal(rb.stdout,expect('rollback',f.siteV2,'site-v2'));
    const st=f.run(['deploy'],{DATONUM_STAGING_STATE:`${f.dir}/elsewhere`});assert.match(st.stdout,new RegExp(`^DATONUM_DEPLOY_STATE=${f.dir}/elsewhere$`,'m'));
    assert.deepEqual(await f.calls(),[],'staging.sh itself makes no docker call on deploy');
    assert.equal(f.git('rev-parse','HEAD'),f.main,'staging.sh does not move the checkout itself');
  }finally{await f.clean();}
});
test('staging.sh bootstrap places an ignored compose copy, builds and starts only the staging website',async()=>{
  const f=await stagingShFixture({world:{buildFails:{'datonum-staging-website':true}}});try{
    // The first run stops at the build (no container is created); the second runs the preparation again and finishes.
    const first=f.run(['bootstrap']);assert.notEqual(first.status,0);assert.doesNotMatch(first.stdout,/BOOTSTRAP_RESULT/);
    await f.setWorld({});await fs.writeFile(f.env.FAKE_DOCKER_LOG,'');
    const r=f.run(['bootstrap']);assert.equal(r.status,0,r.stderr+r.stdout);assert.match(r.stdout,/^BOOTSTRAP_RESULT=ok$/m);
    assert.deepEqual(await f.calls(),[
      'ps -a --format {{.Names}}',
      `compose --project-name datonum-staging -f docker-compose.staging.yml build --build-arg DEPLOY_SHA=${f.main} datonum-staging-website`,
      'compose --project-name datonum-staging -f docker-compose.staging.yml up -d --no-deps --no-build datonum-staging-website',
      'exec datonum-staging-website wget -qO- http://127.0.0.1/',
    ]);
    assert.equal(await fs.readFile(`${f.repo}/docker-compose.staging.yml`,'utf8'),f.git('show','origin/site-v2:docker-compose.staging.yml')+'\n');
    assert.equal(f.git('status','--porcelain','--untracked-files=all'),'');
    const exclude=await fs.readFile(`${f.repo}/.git/info/exclude`,'utf8');
    assert.equal(exclude.split('\n').filter(l=>l==='/docker-compose.staging.yml').length,1,exclude);
    assert.equal(f.git('rev-parse','HEAD'),f.main);assert.equal(f.git('branch','--show-current'),'site-v2');
    // The first deploy's merge brings the tracked file over the ignored copy.
    f.git('merge','--ff-only','origin/site-v2');assert.equal(f.git('rev-parse','HEAD'),f.siteV2);
    assert.equal(f.git('status','--porcelain','--untracked-files=all'),'');
  }finally{await f.clean();}
});
test('staging.sh bootstrap refuses when a staging container exists, when HEAD is not origin/main, when the checkout is dirty, or when an env file is missing',async()=>{
  const cases=[
    ['website container',async f=>f.setWorld({web:{image:'sha256:x',rev:'x',running:false}}),/datonum-staging-website already exists/],
    ['api container',async f=>f.setWorld({api:{image:'sha256:x',rev:'x',running:true}}),/datonum-staging-api already exists/],
    ['db container',async f=>f.setWorld({db:{health:'healthy'}}),/datonum-staging-db already exists/],
    ['HEAD is not origin/main',async f=>f.git('update-ref','refs/remotes/origin/main',f.diverged),/origin\/main/],
    ['dirty checkout',async f=>fs.writeFile(`${f.repo}/stray.txt`,'x'),/local changes/],
    ['missing .env.db',async f=>fs.rm(`${f.repo}/.env.db`),/\.env\.db/],
    ['empty .env.api',async f=>fs.writeFile(`${f.repo}/.env.api`,''),/\.env\.api/],
    ['empty .env',async f=>fs.writeFile(`${f.repo}/.env`,''),/\.env\b/],
    ['wrong branch',async f=>f.git('checkout','-q','-b','other'),/site-v2/],
    ['unexpected origin',async f=>f.git('remote','set-url','origin','git@github.com:someone/else.git'),/origin/],
  ];
  for(const [name,setup,message] of cases){
    const f=await stagingShFixture();try{
      await setup(f);
      const r=f.run(['bootstrap']);assert.notEqual(r.status,0,name);assert.match(r.stderr,message,name+': '+r.stderr);
      assert.deepEqual((await f.calls()).filter(c=>c.startsWith('compose')),[],name);
      await assert.rejects(fs.access(`${f.repo}/docker-compose.staging.yml`),name+': no compose copy was written');
    }finally{await f.clean();}
  }
  // A website that never answers fails the bootstrap after the wait.
  const f=await stagingShFixture({world:{webProbe:false}});try{
    const r=f.run(['bootstrap']);assert.notEqual(r.status,0);assert.doesNotMatch(r.stdout,/BOOTSTRAP_RESULT=ok/);
    assert.equal((await f.calls()).filter(c=>c.startsWith('exec datonum-staging-website wget')).length,15);
  }finally{await f.clean();}
});
test('staging.sh switch',async()=>{
  const f=await stagingShFixture();try{
    // origin/feature descends from HEAD: the branch is created at HEAD and the next deploy fast-forwards it.
    const ff=f.run(['switch','feature']);assert.equal(ff.status,0,ff.stderr);
    assert.equal(f.git('branch','--show-current'),'feature');assert.equal(f.git('rev-parse','HEAD'),f.main);
    // origin/diverged does not descend from HEAD (site-v2's commit): refused without --reset
    f.git('checkout','-q','-B','site-v2',f.siteV2);
    const no=f.run(['switch','diverged']);assert.equal(no.status,1,no.stderr);assert.match(no.stderr,/--reset/);
    assert.equal(f.git('branch','--show-current'),'site-v2');assert.equal(f.git('rev-parse','HEAD'),f.siteV2);
    const yes=f.run(['switch','diverged','--reset']);assert.equal(yes.status,0,yes.stderr);assert.match(yes.stdout,/next deploy/i);
    assert.equal(f.git('branch','--show-current'),'diverged');assert.equal(f.git('rev-parse','HEAD'),f.diverged);
    // a dirty checkout is refused, with or without --reset
    await fs.writeFile(`${f.repo}/stray.txt`,'x');
    for(const args of [['switch','feature'],['switch','site-v2','--reset']]){
      const r=f.run(args);assert.equal(r.status,1,args.join(' '));assert.match(r.stderr,/local changes/);
      assert.equal(f.git('branch','--show-current'),'diverged');
    }
    assert.deepEqual(await f.calls(),[],'switch never calls docker');
  }finally{await f.clean();}
});
test('staging.sh rejects unsafe branch names and unknown commands',async()=>{
  const f=await stagingShFixture();try{
    for(const args of [[],['frobnicate'],['deploy','a..b'],['deploy','-x'],['deploy','x;y'],['deploy',''],['deploy','a b'],['deploy','site-v2','extra'],
      ['switch'],['switch','main/../x'],['switch','main'],['switch','main','--reset'],['deploy','main'],['rollback',f.siteV2,'main'],['switch','feature','--force'],['switch','feature','--reset','extra'],
      ['rollback'],['rollback','not-a-sha'],['rollback',f.siteV2,'a..b'],['rollback',f.siteV2,'site-v2','extra'],['bootstrap','extra']]){
      const r=f.run(args);assert.equal(r.status,2,JSON.stringify(args)+r.stderr);assert.match(r.stderr,/Usage|Invalid/,JSON.stringify(args));
    }
    assert.deepEqual(await f.gitCalls(),[],'no git call');assert.deepEqual(await f.calls(),[],'no docker call');
  }finally{await f.clean();}
});
test('staging.sh refuses a commit whose deploy script lacks the staging guard, with no docker call and the checkout\'s copy not run',async()=>{
  const f=await stagingShFixture();try{
    // origin/old stands for a commit from before staging support (main's script here has no guard).
    f.git('update-ref','refs/remotes/origin/old',f.diverged);
    for(const args of [['deploy','old'],['rollback',f.diverged],['rollback',f.main,'old']]){
      const r=f.run(args);assert.equal(r.status,2,args.join(' ')+r.stderr);assert.match(r.stderr,/predates staging support/);
      assert.doesNotMatch(r.stdout+r.stderr,/CHECKOUT_COPY_RAN|STUB_ARGS/,args.join(' '));
    }
    assert.deepEqual(await f.calls(),[],'no docker call');assert.equal(f.git('rev-parse','HEAD'),f.main);
  }finally{await f.clean();}
});
test('staging.sh refuses main as a staging branch before any git or docker call',async()=>{
  const f=await stagingShFixture();try{
    for(const args of [['deploy','main'],['rollback',f.siteV2,'main'],['switch','main'],['switch','main','--reset']]){
      const r=f.run(args);assert.equal(r.status,2,args.join(' ')+r.stderr);assert.match(r.stderr,/main is the production branch/);
    }
    assert.deepEqual(await f.gitCalls(),[]);assert.deepEqual(await f.calls(),[]);assert.equal(f.git('branch','--show-current'),'site-v2');
  }finally{await f.clean();}
});
test('staging.sh rollback of an unknown commit is refused with a clear message',async()=>{
  const f=await stagingShFixture();try{
    const r=f.run(['rollback','c'.repeat(40)]);assert.equal(r.status,2,r.stderr);assert.match(r.stderr,/Unknown commit c{40}/);assert.doesNotMatch(r.stderr,/fatal/);
    assert.deepEqual(await f.calls(),[]);
  }finally{await f.clean();}
});
test('staging.sh refuses a root that resolves to the production checkout, for every command, before any git or docker call',async()=>{
  const f=await stagingShFixture();try{
    await fs.symlink('/opt/datonum_website',`${f.dir}/production-link`);
    const roots=['/opt/datonum_website','/opt/datonum_website/','/opt//datonum_website','/opt/x/../datonum_website',`${f.dir}/production-link`,`${f.dir}/production-link/`];
    const commands=[['bootstrap'],['deploy'],['deploy','feature'],['rollback',f.siteV2],['rollback',f.siteV2,'feature'],['switch','feature'],['switch','feature','--reset']];
    for(const root of roots)for(const args of commands){
      const r=f.run(args,{DATONUM_STAGING_ROOT:root});
      assert.equal(r.status,2,root+' '+args.join(' ')+r.stderr);assert.match(r.stderr,/production checkout/,root+' '+args.join(' '));
    }
    assert.deepEqual(await f.gitCalls(),[],'no git call');assert.deepEqual(await f.calls(),[],'no docker call');
  }finally{await f.clean();}
});

// --- staging end to end: staging.sh piping the real deploy script ---
// The fixture's origin/site-v2 carries this repository's deploy/github-deploy.sh; staging.sh runs it from that commit
// against fake-docker.cjs in a staging world that looks like the end of the bootstrap: the static website of main runs,
// no API yet, a database without schema.
async function realStagingFixture(){
  const f=await stagingShFixture();
  const realScript=await fs.readFile(script,'utf8');
  const commitOnSiteV2=async(file,text,message)=>{
    f.git('checkout','-q','--detach','origin/site-v2');
    await fs.writeFile(`${f.repo}/${file}`,text);f.git('add','.');f.git('commit','-qm',message);
    const sha=f.git('rev-parse','HEAD');f.git('checkout','-q','site-v2');f.git('update-ref','refs/remotes/origin/site-v2',sha);
    return sha;
  };
  const target=await commitOnSiteV2('deploy/github-deploy.sh',realScript,'real deploy script');
  await f.setWorld({web:{image:'sha256:web-main',rev:f.main,running:true,settings:0},api:null,db:{health:'healthy'},schema:false,
    tags:{'datonum-staging-website:latest':'sha256:web-main'},revOf:{'sha256:web-main':f.main}});
  assert.equal(f.git('status','--porcelain','--untracked-files=all'),'');
  const state=async()=>JSON.parse(await fs.readFile(f.env.FAKE_DOCKER_STATE,'utf8'));
  return {...f,target,commitOnSiteV2,state};
}
test('staging end to end: staging.sh deploy runs the real deploy script with staging names only',async()=>{
  const f=await realStagingFixture();try{
    const r=f.run(['deploy']);
    assert.equal(r.status,0,r.stderr+r.stdout+(await fs.readFile(f.env.FAKE_DOCKER_LOG,'utf8')));assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
    const c=await f.calls();assert(c.length>0);
    assert.deepEqual(c.filter(l=>productionName.test(l)),[],'no production name in any docker call');assert.deepEqual(forbidden(c),[]);
    assert(index(c,/up -d --no-deps --no-build datonum-staging-api$/)>=0);assert(index(c,/up -d --no-deps --no-build datonum-staging-website$/)>=0);
    const w=await f.state();assert.equal(w.web.rev,f.target);assert.equal(w.api.rev,f.target);
    assert.deepEqual(Object.keys(w.tags).filter(t=>productionName.test(t)),[],'no production tag was written');
    assert.equal(f.git('rev-parse','HEAD'),f.target);assert.equal(f.git('branch','--show-current'),'site-v2');
    assert(await fs.stat(`${f.dir}/.local/state/datonum-staging-deploy/${f.target}`),'state under the staging state root');
  }finally{await f.clean();}
});
test('staging end to end: a failed API deploy, then rollback <sha> as the workflow runs it (docs/launch.md 7.5 (a))',async()=>{
  const f=await realStagingFixture();try{
    assert.equal(f.run(['deploy']).status,0);
    const broken=await f.commitOnSiteV2('broken.txt','health breaks\n','test: break health');
    const w0=await f.state();w0.health={'sha256:datonum-staging-api-new-2':false};await fs.writeFile(f.env.FAKE_DOCKER_STATE,JSON.stringify(w0));
    const d=f.run(['deploy']);assert.notEqual(d.status,0);assert.doesNotMatch(d.stdout,/DEPLOY_RESULT/);
    assert.match(d.stderr,/API rollout failed; the website was not changed\./);
    let w=await f.state();
    assert.equal(w.api.image,'sha256:datonum-staging-api-new');assert.equal(w.web.image,'sha256:datonum-staging-website-new');
    assert.equal(w.tags['datonum-staging-website:latest'],'sha256:datonum-staging-website-new-2','the failed deploy left its website build tagged latest');
    const rb=f.run(['rollback',broken]);assert.equal(rb.status,0,rb.stderr);
    assert.match(rb.stdout,/^Previous image is already running\.$/m);assert.match(rb.stdout,/^Previous API image is already running\.$/m);
    assert.doesNotMatch(rb.stdout,/ROLLBACK_RESULT/);
    w=await f.state();
    assert.equal(w.tags['datonum-staging-website:latest'],'sha256:datonum-staging-website-new','rollback resets the website latest tag');
    assert.equal(w.tags['datonum-staging-api:latest'],'sha256:datonum-staging-api-new');
    assert.equal(w.api.image,'sha256:datonum-staging-api-new');assert.equal(w.web.image,'sha256:datonum-staging-website-new');
    const c=await f.calls();assert.deepEqual(c.filter(l=>productionName.test(l)),[]);assert.deepEqual(forbidden(c),[]);
  }finally{await f.clean();}
});

// --- checkout file modes: the script runs under umask 077, but the API image (USER node) copies the checkout's modes ---
// Staging, 16 Dec 2026: a merge under umask 077 wrote worker/db/pg/0001_init.sql as 600, the image kept it root-owned
// 600 and the API died with EACCES. Every docker build call records the modes it found, so "before any build" is tested.
const modeOf=async p=>(await fs.lstat(p)).mode&0o777;
async function modesFixture(base){
  const f=await base;
  const repo=`${f.dir}/repo`;
  await fs.rm(`${f.dir}/bin/docker`);
  await fs.writeFile(`${f.dir}/bin/docker`,`#!/bin/sh\nif [ "$1" = compose ] && [ "$4" = build ]; then for p in .gitignore public public/BingSiteAuth.xml worker worker/db worker/db/pg worker/db/pg/0001_init.sql; do [ -e "$p" ] && stat -c "%a %n" "$p"; done >> "${f.dir}/build-modes.log"; fi\nexec ${JSON.stringify(fakeDocker)} "$@"\n`,{mode:0o755});
  for(const name of ['.env','.env.api','.env.db'])await fs.chmod(`${repo}/${name}`,0o600);
  const buildModes=async()=>(await fs.readFile(`${f.dir}/build-modes.log`,'utf8').catch(()=>'')).trim().split('\n').filter(Boolean);
  const secretsPrivate=async()=>{for(const name of ['.env','.env.api','.env.db'])assert.equal(await modeOf(`${repo}/${name}`),0o600,`${name} stays 600`);};
  return {...f,repo,buildModes,secretsPrivate};
}
// The target also brings new tracked files in new directories (as site-v2 brought worker/db/pg/), an executable, and a
// tracked symlink to an untracked secret, which must never be followed.
async function newFilesFixture(){
  const f=await modesFixture(bingFixture());
  const bing=`${f.repo}/public/BingSiteAuth.xml`,aside=`${f.dir}/bing-aside`;
  await fs.rename(bing,aside);
  f.git('checkout','-q','--detach',f.target);
  await fs.mkdir(`${f.repo}/worker/db/pg`,{recursive:true});
  await fs.writeFile(`${f.repo}/worker/db/pg/0001_init.sql`,'create table fixture();\n');
  await fs.writeFile(`${f.repo}/run.sh`,'#!/bin/sh\n',{mode:0o755});
  await fs.symlink('../.env.api',`${f.repo}/public/env-link`);
  f.git('add','.');f.git('commit','-qm','migrations');
  const target=f.git('rev-parse','HEAD');
  f.git('checkout','-q','main');f.git('update-ref','refs/remotes/origin/main',target);
  await fs.mkdir(`${f.repo}/public`,{recursive:true});await fs.rename(aside,bing);
  assert.equal(f.git('status','--porcelain','--untracked-files=all'),'?? public/BingSiteAuth.xml');
  return {...f,target,stateDir:`${f.dir}/state/${target}`};
}
test('deploy: files a merge under the script\'s umask 077 brings in are readable by all; untracked secrets stay 600',async()=>{
  const f=await newFilesFixture();try{
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr+r.stdout);assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
    assert.equal(f.git('rev-parse','HEAD'),f.target);assert.equal(f.git('status','--porcelain','--untracked-files=all'),'');
    assert.equal(await modeOf(`${f.repo}/worker/db/pg/0001_init.sql`),0o644);
    assert.equal(await modeOf(`${f.repo}/public/BingSiteAuth.xml`),0o644);
    assert.equal(await modeOf(`${f.repo}/run.sh`),0o755,'an executable stays executable, and readable by all');
    for(const d of ['worker','worker/db','worker/db/pg'])assert.equal(await modeOf(`${f.repo}/${d}`),0o755,`${d} is traversable`);
    assert((await fs.lstat(`${f.repo}/public/env-link`)).isSymbolicLink());
    await f.secretsPrivate();
    const b=await f.buildModes();assert(b.length>=2,'the API and the website were built');
    for(const line of b)assert.match(line,/^(644|755) /,`every build saw readable files: ${b.join(' | ')}`);
    assert(b.includes('644 worker/db/pg/0001_init.sql'),b.join(' | '));
  }finally{await f.clean();}
});
test('deploy: a tracked file and directory left unreadable by an earlier umask-077 merge are repaired by the next deploy',async()=>{
  const f=await modesFixture(bingFixture());try{
    await fs.chmod(`${f.repo}/.gitignore`,0o600);await fs.chmod(`${f.repo}/public`,0o700);
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr+r.stdout);assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
    assert.equal(await modeOf(`${f.repo}/.gitignore`),0o644);assert.equal(await modeOf(`${f.repo}/public`),0o755);
    assert.equal(await modeOf(`${f.repo}/public/BingSiteAuth.xml`),0o644);
    await f.secretsPrivate();
    const b=await f.buildModes();assert(b.length>=2);for(const line of b)assert.match(line,/^(644|755) /,b.join(' | '));
  }finally{await f.clean();}
});
test('deploy: the settings-only rebuild repairs unreadable tracked files before it builds from the checkout',async()=>{
  const f=await modesFixture(liveCommitFixture());try{
    await fs.chmod(`${f.repo}/.gitignore`,0o600);await fs.chmod(`${f.repo}/public/BingSiteAuth.xml`,0o600);await fs.chmod(`${f.repo}/public`,0o700);
    const r=f.run('deploy',f.target);assert.equal(r.status,0,r.stderr+r.stdout);assert.match(r.stdout,/^DEPLOY_RESULT=deployed$/m);
    assert.deepEqual((await f.calls()).filter(l=>/ build /.test(l)),[`compose --project-name datonum_website build --no-cache --build-arg DEPLOY_SHA=${f.target} datonum-website`]);
    assert.deepEqual(await f.buildModes(),['644 .gitignore','755 public','644 public/BingSiteAuth.xml']);
    await f.secretsPrivate();
  }finally{await f.clean();}
});
test('Dockerfile.api makes dist-api readable by all in the build stage, after build:api, with no extra runtime layer',()=>{
  const [,buildStage,runtime]=dockerfileApi.split(/^FROM /m);
  assert.match(buildStage,/RUN npm run build:api[^\n]*(\n[^\n]*)*?chmod -R a\+rX dist-api/);
  assert(buildStage.indexOf('chmod -R a+rX dist-api')>buildStage.indexOf('npm run build:api'));
  assert.doesNotMatch(runtime,/chmod/);
  assert.match(runtime,/COPY --from=build \/app\/dist-api\/ \.\//);
});
