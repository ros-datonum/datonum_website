import test from 'node:test';
import assert from 'node:assert/strict';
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
  const visited=[];const result=await verifySite({commit,attempts:1,fetcher:async url=>{visited.push(url);return url.endsWith('.json')?json({commit}):new Response(url.endsWith('.txt')?'Sitemap: https://datonum.com/sitemap-index.xml':url.endsWith('BingSiteAuth.xml')?'<users><user>124A020669257E620E06D4D2FD869EBB</user></users>':url.endsWith('.xml')?'<sitemapindex></sitemapindex>':'<title>Datonum</title><link rel="canonical" href="https://datonum.com/">');}});
  assert(result.verified);assert.equal(visited.length,8);
});
test('verification cannot be redirected to an unrelated origin',async()=>{
  await assert.rejects(()=>verifySite({origin:'https://other.example',commit}),/Unexpected/);
});
const script=fileURLToPath(new URL('../deploy/github-deploy.sh',import.meta.url));
async function fixture(){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'datonum-deploy-'));
  await fs.mkdir(path.join(dir,'bin'));await fs.mkdir(path.join(dir,'repo'));await fs.mkdir(path.join(dir,'state'));
  await fs.writeFile(path.join(dir,'bin/flock'),'#!/bin/sh\nexit 0\n',{mode:0o755});
  const env={...process.env,PATH:`${dir}/bin:${process.env.PATH}`,DATONUM_DEPLOY_ROOT:`${dir}/repo`,DATONUM_DEPLOY_STATE:`${dir}/state`};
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

async function bingFixture({different=false,failMerge=false}={}) {
  const f=await fixture();
  const git=(...args)=>{const r=spawnSync('/usr/bin/git',args,{cwd:`${f.dir}/repo`,encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
  git('init','-b','main');git('config','user.email','test@example.invalid');git('config','user.name','Test');
  await fs.writeFile(`${f.dir}/repo/.gitignore`,'.env\n');git('add','.');git('commit','-m','base');const base=git('rev-parse','HEAD');
  await fs.mkdir(`${f.dir}/repo/public`);await fs.writeFile(`${f.dir}/repo/public/BingSiteAuth.xml`,'<users><user>fixture</user></users>');git('add','.');git('commit','-m','preserve Bing');const target=git('rev-parse','HEAD');git('update-ref','refs/remotes/origin/main',target);git('reset','--hard',base);
  await fs.mkdir(`${f.dir}/repo/public`,{recursive:true});await fs.writeFile(`${f.dir}/repo/public/BingSiteAuth.xml`,different?'different server verification':'<users><user>fixture</user></users>');await fs.writeFile(`${f.dir}/repo/.env`,'PUBLIC_FIXTURE=true');
  await fs.writeFile(`${f.dir}/bin/git`,`#!/bin/sh\ncase "$1" in\nremote) echo git@github.com:ros-datonum/datonum_website.git;;\nfetch) exit 0;;\n${failMerge?'merge) echo "fixture merge failure" >&2; exit 1;;':''}\n*) exec /usr/bin/git "$@";;\nesac\n`,{mode:0o755});
  await fs.writeFile(`${f.dir}/bin/docker`,'#!/bin/sh\ncase "$1" in\ninspect) case "$3" in *revision*) echo local;; *project*) echo datonum_website;; *) echo sha256:old;; esac;;\ntag) exit 0;;\ncompose) case "$*" in *config) echo "services: {}";; *build*) echo "fixture build stop" >&2; exit 3;; *) exit 99;; esac;;\n*) exit 99;;\nesac\n',{mode:0o755});
  return {...f,git,target};
}
test('server adopts only an exact matching untracked Bing file and retains its backup',async()=>{
  const f=await bingFixture();try{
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
  assert.match(apiSvc,/read_only: true/);assert.match(apiSvc,/tmpfs:\s*\n\s*- \/tmp/);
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
  assert.match(apiSvc,/ADMIN_EMAILS: hello@datonum\.com/);
  for(const s of ['BREVO_API_KEY','CODE_PEPPER','GOOGLE_CLIENT_SECRET','MICROSOFT_CLIENT_SECRET','POSTGRES_PASSWORD'])assert.doesNotMatch(compose,new RegExp(`${s}\\s*[:=]\\s*\\S`),s);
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
test('nginx: v1 redirects and static serving are kept',()=>{
  assert.match(nginx,/map \$uri \$v1_redirect/);assert.match(nginx,/return 301 \/;/);
  assert.match(nginx,/location \/_astro\//);assert.match(nginx,/try_files \$uri \$uri\.html =404;/);
});
test('env examples hold names only and secrets are ignored by Git and Docker builds',async()=>{
  const api=await read('.env.api.example'),db=await read('.env.db.example');
  assert.deepEqual(names(api),['DATABASE_URL','CODE_PEPPER','BREVO_API_KEY','GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','MICROSOFT_CLIENT_ID','MICROSOFT_CLIENT_SECRET']);
  assert.deepEqual(names(db),['POSTGRES_PASSWORD']);
  for(const text of [api,db])for(const l of text.split('\n').filter(l=>l&&!l.startsWith('#')))assert.match(l,/^[A-Z_]+=\s*$|^DATABASE_URL=postgres:\/\/datonum:CHANGE_ME@datonum-db:5432\/datonum$/,l);
  const ignore=(await read('.gitignore')).split('\n');
  for(const p of ['.env.api','.env.db'])assert(ignore.includes(p),p);
  const dockerignore=(await read('.dockerignore')).split('\n');
  for(const p of ['.env.api','.env.db'])assert(dockerignore.includes(p),`.dockerignore ${p}`);
  const r=spawnSync('git',['check-ignore','.env.api','.env.db'],{cwd:fileURLToPath(root)});assert.equal(r.status,0);
  const ex=spawnSync('git',['check-ignore','.env.api.example','.env.db.example','.env.example'],{cwd:fileURLToPath(root)});assert.equal(ex.status,1);
});
