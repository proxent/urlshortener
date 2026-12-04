import { createReadStream, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('.',import.meta.url));
const read=p=>JSON.parse(readFileSync(p,'utf8'));
function check(test,msg){if(!test)throw new Error(msg);}
const q=(array,p)=>{if(!array.length)return 1e9; const d=(array.length-1)*p,lo=Math.floor(d);return (array[lo]+(array[Math.ceil(d)]-array[lo])*(d-lo))/1000;};
async function samples(p,t){
  const m=read(p).metrics; const offered=t.measure.redirect.offered+t.measure.shorten.offered;
  const counts={redirect:{index:0,n:0,good:0,d:new Float64Array(t.measure.redirect.offered)}, shorten:{index:0,n:0,good:0,d:new Float64Array(t.measure.shorten.offered)}};
  const lags=new Float64Array(offered);let i=0,drop=0,late=0,header=false;
  for await(const line of createInterface({input:createReadStream(p+'.samples.tsv.gz').pipe(createGunzip()),crlfDelay:Infinity})){
    if(!header){check(line==='endpoint\tindex\tschedule_lag_us\tlatency_us\tsuccess\tstarted\tlate','header');header=true;continue;}
    const [ep,ix,lag,lat,good,started,ll]=line.split('\t');const g=counts[ep];
    check(g&&+ix===g.index&&i<offered&&g.index<g.d.length,'index');
    check([good,started,ll].every(x=>x==='true'||x==='false')&&!(good==='true'&&started==='false'),'sample flags');
    g.index++;lags[i++]=+lag;check(Number.isFinite(+lag)&&Number.isFinite(+lat),'numeric');
    if(started==='true'){g.d[g.n++]=+lat;g.good+=good==='true'?1:0;}else drop++;
    late+=ll==='true'?1:0;
  }
  check(i===offered,'number of samples');
  const result={dropped:drop,late};const eq=(x,y)=>Math.abs(x-y)<=.0011;
  for(const [ep,g] of Object.entries(counts)){
    let a=g.d.subarray(0,g.n);a.sort();const p95=q(a,.95),p99=q(a,.99);const n='benchmark_'+ep;
    check(g.index===g.d.length&&g.n===m[n+'_completed'].count&&g.good===m[n+'_success'].passes,'counts');
    check(eq(p95,m[n+'_latency_ms']['p(95)'])&&eq(p99,m[n+'_latency_ms']['p(99)']),'latency');
    result[ep]={offered:g.index,count:g.n,success:g.good,p95,p99};
  }
  lags.sort();let lag99=q(lags,.99),lag999=q(lags,.999);
  check(drop===m.dropped_iterations.count&&late===m.generator_lag_ms.unscheduled&&eq(lag99,m.generator_lag_ms['p(99)'])&&eq(lag999,m.generator_lag_ms['p(99.9)']),'generator samples');
  return {...result,lag99,lag999};
}
const outputFile=join(root,process.argv.includes('--native-only')?'verified-native-boundary.json':'verified-boundary-comparison.json');
const rows=process.argv.includes('--incremental')&&existsSync(outputFile)?read(outputFile):[];
for(const folder of readdirSync(root,{withFileTypes:true})){
  if(!folder.isDirectory()||!/^(shared-|stable-|native-)?boundary-(discovery|confirm)-/.test(folder.name))continue;
  if(process.argv.includes('--native-only')&&!folder.name.startsWith('native-'))continue;
  if(process.argv.includes('--incremental')&&rows.some(r=>r.folder===folder.name))continue;
  const base=join(root,folder.name),epath=join(base,'environment.json'),tpath=join(base,'trials.json');
  if(!existsSync(epath)||!existsSync(tpath)){console.warn('Incomplete artifact',folder.name);continue;}
  const env=read(epath),model=JSON.parse(env.cpu).lscpu.find(f=>f.field==='Model name:').data;
  for(const t of read(tpath)){
    const d=join(base,`${String(t.index).padStart(2,'0')}-${t.stage}-${t.rps}`);
    const raw=await samples(join(d,'measure.json'),t),m=t.measure;
    const usage=Object.fromEntries(Object.entries(read(join(d,'container-cpu.json'))).map(([name,stats])=>[name.split('-').at(-1),stats.usage_usec/1e6/t.measure_seconds]));
    const generatorValid=m.client_cpu_p95<.8&&m.client_schedule_lag_p99_ms<5&&m.client_schedule_lag_p999_ms<20&&raw.late===0&&(m.client_pool_exhausted??0)===0&&(!env.driver_shared_db_core||(m.shared_core_idle_median>=.10&&m.shared_core_idle_p05>.02));
    check(generatorValid===t.valid,'validity');
    const http=raw.dropped===0&&Object.entries(raw).filter(([ep])=>ep==='redirect'||ep==='shorten').every(([ep,g])=>
      g.count===g.offered&&g.success>.99*g.offered&&g.p95<(ep==='redirect'?100:300)&&g.p99<(ep==='redirect'?250:800));
    const c=t.collector_stats,a=t.hit_audit,met=t.counter_metrics;
    const extra=t.driver_preflight_redirects??2;
    const last=a.drain.at(-1),lo=a.baseline+raw.redirect.success+extra,hi=a.baseline+raw.redirect.count+extra;
    const drainOk=last&&last.pending===0&&last.in_flight===0&&last.dropped===0&&last.unconfirmed===0&&last.sent===last.hits&&last.sent>=lo&&last.sent<=hi;
    const sql=readFileSync(join(d,'db-statements.csv'),'utf8'),ctr=!!(a.baseline_stable&&drainOk&&c.total>=lo&&c.total<=hi&&c.dropped===0&&met.hit_count_sent_total===c.total&&Object.entries(met).every(([k,v])=>k==='hit_count_sent_total'||v===0)&&t.db_stored.split('|')[1]==='0'&&!/UPDATE[^\n]+hitCount/i.test(sql));
    check(ctr===t.counter_ok,'counter verification mismatch');
    const running=Object.values(t.container_states).every(s=>s.Running);
    const passed=generatorValid&&http&&ctr&&running;
    check(passed===t.passed,'SLO pass mismatch');
    check(model==='Neoverse-N2' && env.dedicated_generator===false && env.driver_shared_db_core===true && env.calibration?.max_calibration_pass>=t.rps && env.calibration.outcomes.some(x=>x.passed && x.rps===env.calibration.max_calibration_pass) && env.comparison_images.rust==='sha256:be24b96601a5c6970a48b350a717935f55be8dad002bbc5b190c36fe4b34743b arm64','layout, calibration or Rust digest mismatch');
    const row={folder:folder.name,model,variant:t.variant,rps:t.rps,stage:t.stage,seed:t.seed,source:env.source,driver:env.driver_sha256,image:env.comparison_images[t.variant],layout:folder.name.startsWith('native-')?'native':folder.name.startsWith('stable-')?'stable':env.driver_shared_db_core?'shared':'dedicated',shared:!!env.driver_shared_db_core,sharedIdleMedian:m.shared_core_idle_median,sharedIdleP05:m.shared_core_idle_p05,seconds:t.measure_seconds,valid:generatorValid,passed,http,counter:ctr,appCpu:usage.a+usage.b,dbCpu:usage.db,collectorCpu:usage.collector,driverCpu:m.client_cpu_p95,appThrottling:Object.entries(read(join(d,'container-cpu.json'))).filter(([k])=>k.endsWith('-a')||k.endsWith('-b')).map(([,v])=>v.nr_periods?v.nr_throttled/v.nr_periods:0),...raw};
    rows.push(row);
    console.log(row.folder,row.rps,row.valid?'valid':'INVALID',row.passed?'pass':'fail',row.driverCpu,row.lag99.toFixed(2),row.redirect.p99.toFixed(2),row.shorten.p99.toFixed(2));
  }
}
if (!rows.length) throw new Error('Missing raw measurements');
for (const row of rows) console.log('VERIFIED_RUST '+JSON.stringify(row));
writeFileSync(outputFile,JSON.stringify(rows,null,2)+'\n');
const final=rows.filter(x=>x.stage==='confirm');
for(const variant of ['node','go','rust']){
  for(const layout of ['dedicated','shared','stable','native']){
  const r=final.filter(x=>x.variant===variant&&x.layout===layout);
  const levels=[...new Set(r.map(x=>x.rps))].sort((a,b)=>a-b).map(rate=>{const z=r.filter(x=>x.rps===rate);return {rate,count:z.length,valid:z.filter(t=>t.valid).length,passes:z.filter(t=>t.passed).length,distinctPassSeeds:new Set(z.filter(t=>t.passed).map(t=>t.seed)).size};});
  if(levels.length) console.log(variant,layout,JSON.stringify(levels));
  }
}
