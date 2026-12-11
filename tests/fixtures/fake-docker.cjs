#!/usr/bin/env node
// A stand-in for the `docker` CLI used by tests/deployment.test.mjs to run deploy/github-deploy.sh without a daemon.
// It appends every call to $FAKE_DOCKER_LOG and keeps a tiny world in $FAKE_DOCKER_STATE (JSON):
//   web / api: {image, rev, running} or null     db: {health}     schema: does the database have its schema
//   tags: image tag -> image id                  revOf: image id -> revision label
//   buildFails: service -> true                  health: image id -> false marks an image whose API never turns healthy
//   dumpFails, invalidSnapshot: a snapshot file name (e.g. compose.api.yaml) that `compose -f <it> config -q` rejects, composeFlag: false hides --no-env-resolution from `compose config --help`, webProbe: false fails the website probe
// Anything it does not model exits 99 and is logged as FORBIDDEN, so a stray `down`, `volume rm` or `rm` fails the test.
'use strict';
const fs = require('node:fs');
const argv = process.argv.slice(2);
const stateFile = process.env.FAKE_DOCKER_STATE;
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, argv.join(' ') + '\n');
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(st, null, 1));
const forbid = () => { fs.appendFileSync(process.env.FAKE_DOCKER_LOG, 'FORBIDDEN ' + argv.join(' ') + '\n'); process.stderr.write('FORBIDDEN docker call\n'); process.exit(99); };
const tagKey = (t) => (t.includes(':') ? t : t + ':latest');
const slot = (name) => ({ 'datonum-website': 'web', 'datonum-api': 'api' })[name];
const out = (text) => process.stdout.write(text.endsWith('\n') ? text : text + '\n');
const sub = argv[0];

if (sub === 'inspect') {
  const fmt = argv[2], name = argv[3];
  if (name === 'datonum-db') { if (fmt.includes('Health')) out(st.db.health); else out('sha256:db'); process.exit(0); }
  const c = st[slot(name)];
  if (!c) { process.stderr.write(`Error: No such object: ${name}\n`); process.exit(1); }
  if (fmt.includes('revision')) out(c.rev ?? '');
  else if (fmt.includes('compose.project')) out('datonum_website');
  else out(c.image);
  process.exit(0);
}
if (sub === 'image' && argv[1] === 'inspect') process.exit((st.missingImages || []).includes(argv[2]) ? 1 : 0);
if (sub === 'tag') { st.tags[tagKey(argv[2])] = st.tags[tagKey(argv[2])] ?? argv[1]; st.tags[tagKey(argv[2])] = argv[1]; save(); process.exit(0); }
if (sub === 'exec') {
  const name = argv[1], rest = argv.slice(2);
  if (name === 'datonum-website') {
    if (rest.includes('-qO-')) { if (st.webProbe === false) process.exit(1); out(`{"commit":"${st.web.rev}"}`); }
    process.exit(0);
  }
  if (name === 'datonum-db') {
    if (rest[0] === 'psql') { out(st.schema ? 't' : 'f'); process.exit(0); }
    if (rest[0] === 'pg_dump') { if (st.dumpFails) process.exit(1); st.dumps = (st.dumps || 0) + 1; save(); out(`PGDMP-FAKE-DUMP-${st.dumps}`); process.exit(0); }
  }
  if (name === 'datonum-api' && rest[0] === 'node') {
    const c = st.api;
    process.exit(c && c.running && (st.health || {})[c.image] !== false ? 0 : 1);
  }
  forbid();
}
if (sub === 'compose') {
  let i = 1, composeFile = null;
  while (i < argv.length && ['--project-name', '-f'].includes(argv[i])) { if (argv[i] === '-f') composeFile = argv[i + 1]; i += 2; }
  const verb = argv[i], rest = argv.slice(i + 1), svc = rest[rest.length - 1];
  if (composeFile) fs.appendFileSync(process.env.FAKE_DOCKER_LOG, `# compose file ${composeFile}\n`);
  if (verb === 'config') {
    if (rest.includes('--help')) { out(st.composeFlag === false ? '      --format string' : '      --no-env-resolution       Do not resolve service env files'); process.exit(0); }
    if (rest.includes('-q')) {
      if (!composeFile || !fs.existsSync(composeFile)) { process.stderr.write('fixture: snapshot missing\n'); process.exit(1); }
      if (st.invalidSnapshot && composeFile.endsWith('/' + st.invalidSnapshot)) { process.stderr.write('fixture: invalid compose snapshot\n'); process.exit(1); }
      process.exit(0);
    }
    out('services: {}');
    if (!rest.includes('--no-env-resolution')) out('# environment: BREVO_API_KEY=resolved-secret');
    process.exit(0);
  }
  if (verb === 'up') {
    if (svc === 'datonum-db') { st.dbCreated = true; save(); process.exit(0); }
    const s = slot(svc);
    if (!s) forbid();
    const image = st.tags[svc + ':latest'];
    st[s] = { image, rev: st.revOf[image] ?? '', running: true };
    save(); process.exit(0);
  }
  if (verb === 'build') {
    const s = slot(svc);
    if (!s || (st.buildFails || {})[svc]) { process.stderr.write('fixture build stop\n'); process.exit(3); }
    const arg = rest.find((a) => a.startsWith('DEPLOY_SHA='));
    const image = `sha256:${svc}-new`;
    st.tags[svc + ':latest'] = image; st.revOf[image] = arg.slice('DEPLOY_SHA='.length);
    save(); process.exit(0);
  }
  if (verb === 'stop' && svc === 'datonum-api') { if (st.api) st.api.running = false; save(); process.exit(0); }
}
forbid();
