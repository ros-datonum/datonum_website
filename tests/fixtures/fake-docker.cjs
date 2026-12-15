#!/usr/bin/env node
// A stand-in for the `docker` CLI used by tests/deployment.test.mjs to run deploy/github-deploy.sh without a daemon.
// It appends every call to $FAKE_DOCKER_LOG and keeps a tiny world in $FAKE_DOCKER_STATE (JSON):
//   web / api: {image, rev, running, settings} or null     db: {health}     schema: does the database have its schema
//     web.settings is the version in the website's deployment.json (missing = 0); api.settings is what GET /api/settings
//     answers inside the API container (a number, or anything else for an answer the deploy script cannot use; missing = the read fails)
//   tags: image tag -> image id                  revOf: image id -> revision label     settingsOf: website image id -> its settings version
//   builds: service -> number of builds (the first build is sha256:<service>-new, later ones sha256:<service>-new-<n>)
//   builtSettings: the settings version a website build bakes in (default: api.settings, as the build fetches it)
//   apiSettingsAfterBuild: a Save that lands while the website builds: api.settings becomes this before the build fetches it
//   buildFails: service -> true                  health: image id -> false marks an image whose API never turns healthy
//   otherContainers: names `ps -a` lists besides the modelled ones (web/api/db set to null are not listed)
//   prefix: container and image name prefix (default 'datonum'); project: the Compose project label (default 'datonum_website')
//   dumpFails, invalidSnapshot: a snapshot file name (e.g. compose.api.yaml) that `compose -f <it> config -q` rejects, composeFlag: false hides --no-env-resolution from `compose config --help`, webProbe: false fails the website probe
// Container names are <st.prefix>-website|api|db (st.prefix defaults to 'datonum'); `inspect` reports the Compose project
// label st.project (default 'datonum_website'). Anything it does not model exits 99 and is logged as FORBIDDEN, so a stray
// `down`, `volume rm` or `rm` fails the test, and so does `inspect`, `exec`, `compose up` or `compose stop` naming any other
// container (a production name in a staging world). When COMPOSE_FILE is set, every compose call is followed in the log
// by `# COMPOSE_FILE=<value>`.
'use strict';
const fs = require('node:fs');
const argv = process.argv.slice(2);
const stateFile = process.env.FAKE_DOCKER_STATE;
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, argv.join(' ') + '\n');
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(st, null, 1));
const forbid = () => { fs.appendFileSync(process.env.FAKE_DOCKER_LOG, 'FORBIDDEN ' + argv.join(' ') + '\n'); process.stderr.write('FORBIDDEN docker call\n'); process.exit(99); };
const tagKey = (t) => (t.includes(':') ? t : t + ':latest');
const prefix = st.prefix ?? 'datonum';
const WEB = `${prefix}-website`, API = `${prefix}-api`, DB = `${prefix}-db`;
const slot = (name) => ({ [WEB]: 'web', [API]: 'api' })[name];
const out = (text) => process.stdout.write(text.endsWith('\n') ? text : text + '\n');
const sub = argv[0];

if (sub === 'inspect') {
  const fmt = argv[2], name = argv[3];
  if (name === DB) { if (fmt.includes('Health')) out(st.db.health); else out('sha256:db'); process.exit(0); }
  if (!slot(name)) forbid();
  const c = st[slot(name)];
  if (!c) { process.stderr.write(`Error: No such object: ${name}\n`); process.exit(1); }
  if (fmt.includes('revision')) out(c.rev ?? '');
  else if (fmt.includes('compose.project')) out(st.project ?? 'datonum_website');
  else out(c.image);
  process.exit(0);
}
// `ps -a --format {{.Names}}` lists every container that exists: web and api when not null, db when not null, plus st.otherContainers.
if (sub === 'ps' && argv.includes('-a') && argv.includes('{{.Names}}')) {
  const names = [...(st.otherContainers || []), ...(st.web ? [WEB] : []), ...(st.api ? [API] : []), ...(st.db ? [DB] : [])];
  if (names.length) out(names.join('\n'));
  process.exit(0);
}
if (sub === 'image' && argv[1] === 'inspect') process.exit((st.missingImages || []).includes(argv[2]) ? 1 : 0);
if (sub === 'tag') { st.tags[tagKey(argv[2])] = st.tags[tagKey(argv[2])] ?? argv[1]; st.tags[tagKey(argv[2])] = argv[1]; save(); process.exit(0); }
if (sub === 'exec') {
  const name = argv[1], rest = argv.slice(2);
  if (name === WEB) {
    if (rest.includes('-qO-')) { if (st.webProbe === false) process.exit(1); out(JSON.stringify({ commit: st.web.rev, settings: st.web.settings ?? 0 })); }
    process.exit(0);
  }
  if (name === DB) {
    if (rest[0] === 'psql') { out(st.schema ? 't' : 'f'); process.exit(0); }
    if (rest[0] === 'pg_dump') { if (st.dumpFails) process.exit(1); st.dumps = (st.dumps || 0) + 1; save(); out(`PGDMP-FAKE-DUMP-${st.dumps}`); process.exit(0); }
  }
  if (name === API && rest[0] === 'node' && rest[1] === '-e') {
    const c = st.api, js = rest[2] || '';
    if (js.includes('/api/settings')) {
      if (!c || !c.running || c.settings === undefined) process.exit(1);
      out(String(c.settings)); process.exit(0);
    }
    if (js.includes('/api/health')) process.exit(c && c.running && (st.health || {})[c.image] !== false ? 0 : 1);
  }
  forbid();
}
if (sub === 'compose') {
  if (process.env.COMPOSE_FILE !== undefined) fs.appendFileSync(process.env.FAKE_DOCKER_LOG, `# COMPOSE_FILE=${process.env.COMPOSE_FILE}\n`);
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
    if (svc === DB) { st.dbCreated = true; save(); process.exit(0); }
    const s = slot(svc);
    if (!s) forbid();
    const image = st.tags[svc + ':latest'];
    // The API's settings live in the database, so a new API container answers the same version; a website's come from its image.
    const settings = s === 'web' ? (st.settingsOf || {})[image] ?? 0 : st.api ? st.api.settings : undefined;
    st[s] = { image, rev: st.revOf[image] ?? '', running: true, settings };
    save(); process.exit(0);
  }
  if (verb === 'build') {
    const s = slot(svc);
    if (!s || (st.buildFails || {})[svc]) { process.stderr.write('fixture build stop\n'); process.exit(3); }
    const arg = rest.find((a) => a.startsWith('DEPLOY_SHA='));
    st.builds = st.builds || {}; const n = st.builds[svc] = (st.builds[svc] || 0) + 1;
    const image = `sha256:${svc}-new${n > 1 ? `-${n}` : ''}`;
    st.tags[svc + ':latest'] = image; st.revOf[image] = arg.slice('DEPLOY_SHA='.length);
    if (svc === WEB && st.apiSettingsAfterBuild !== undefined && st.api) st.api.settings = st.apiSettingsAfterBuild;
    if (svc === WEB) { st.settingsOf = st.settingsOf || {}; st.settingsOf[image] = st.builtSettings ?? (st.api && st.api.settings) ?? 0; }
    save(); process.exit(0);
  }
  if (verb === 'stop' && svc === API) { if (st.api) st.api.running = false; save(); process.exit(0); }
}
forbid();
