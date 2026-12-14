import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

// /api/health: by default the site may stand alone (CI runs the website container without the API), so a JSON answer
// is enough: 200 {ok:true,...} or nginx's 503 {"error":"unavailable"}. requireApi demands 200 {"ok":true,"db":true}.
async function checkApiHealth(base,fetcher,requireApi,timeoutMs){
  const response=await fetcher(`${base.origin}/api/health`,{redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
  let body;try{body=await response.json();}catch{throw new Error(`/api/health: HTTP ${response.status} without a JSON body`);}
  if(response.status===200&&body?.ok===true&&(!requireApi||body.db===true))return;
  if(!requireApi&&response.status===503&&body?.error==='unavailable')return;
  throw new Error(`/api/health: HTTP ${response.status}, ${requireApi?'expected {"ok":true,"db":true}':'expected ok or {"error":"unavailable"}'}`);
}
// settings (optional): the settings version the site must have been built from (deployment.json "settings").
export async function verifySite({origin='https://datonum.com',commit,settings,fetcher=fetch,attempts=12,pause=5000,requireApi=false,timeoutMs=15000}={}) {
  if(!/^[a-f0-9]{40}$/.test(commit??''))throw new Error('A full commit SHA is required');
  if(settings!==undefined&&!(Number.isSafeInteger(settings)&&settings>=0))throw new Error('The settings version must be a whole number of 0 or more');
  const base=new URL(origin);
  if(!['https://datonum.com','http://127.0.0.1:8080'].includes(base.origin))throw new Error('Unexpected verification origin');
  let error;
  for(let i=0;i<attempts;i++){
    try{
      const response=await fetcher(`${base.origin}/deployment.json`,{redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
      if(!response.ok)throw new Error(`Deployment marker HTTP ${response.status}`);
      const marker=await response.json();if(marker.commit!==commit)throw new Error('Public deployment marker does not match this commit');
      if(settings!==undefined&&marker.settings!==settings)throw new Error(`Public deployment marker is not at settings version ${settings}`);
      for(const route of ['/','/custom','/privacy','/terms','/robots.txt','/sitemap-index.xml','/BingSiteAuth.xml']){
        const page=await fetcher(`${base.origin}${route}`,{redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
        if(page.status!==200)throw new Error(`${route}: HTTP ${page.status}`);
        const body=await page.text();
        if(route.endsWith('.txt')&&!body.includes('Sitemap:'))throw new Error('robots.txt has no sitemap');
        if(route==='/sitemap-index.xml'&&!body.includes('<sitemapindex'))throw new Error('Invalid sitemap index');
        if(route==='/BingSiteAuth.xml'&&!/<users>\s*<user>[A-F0-9]{32}<\/user>\s*<\/users>/i.test(body))throw new Error('Invalid Bing verification');
        if(!route.includes('.')&&(!/<title>[^<]+<\/title>/.test(body)||!body.includes('rel="canonical"')))throw new Error(`${route}: missing title/canonical`);
      }
      await checkApiHealth(base,fetcher,requireApi,timeoutMs);
      return {verified:true,commit,settings,origin:base.origin,requireApi};
    }catch(e){error=e;if(i+1<attempts)await delay(pause);}
  }
  throw error;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const args=process.argv.slice(2);const arg=name=>args[args.indexOf(name)+1];
  const settings=args.includes('--settings')?(/^\d+$/.test(arg('--settings')??'')?Number(arg('--settings')):NaN):undefined;
  try{console.log(JSON.stringify(await verifySite({commit:arg('--commit'),settings,origin:args.includes('--origin')?arg('--origin'):undefined,requireApi:args.includes('--require-api')})));}
  catch(e){console.error(e.message);process.exitCode=1;}
}
