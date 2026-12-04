#!/usr/bin/env python3
"""Independent client calibration; no application images, DB, credentials, or public traffic."""
import argparse, json, os, re, hashlib, time, importlib.util
from pathlib import Path
from types import SimpleNamespace
HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("lab",HERE/"language-capacity.py")
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
p=argparse.ArgumentParser()
p.add_argument("--client",choices=("go","native"),required=True)
p.add_argument("--cores",type=int,choices=(1,2),required=True)
p.add_argument("--driver",required=True)
p.add_argument("--fixture",type=Path,required=True)
p.add_argument("--out",type=Path,required=True)
p.add_argument("--source",required=True)
p.add_argument("--rates",default=None)
p.add_argument("--repeat",type=int,default=0)
p.add_argument("--seconds",type=int,default=30)
c=p.parse_args()
a=SimpleNamespace(out=c.out,cpus=None,k6=c.driver,scheduled_latency=True,shared_driver=False,
                  redirect_inflight=12000,shorten_inflight=2000)
lab=m.Lab(a)
physical=lab.cores[:4]
assert len(physical)==4 and len(set(physical))==4
# Both fixture CPUs are independent from all client CPUs. There is no DB.
lab.cores=physical[:3]+(physical[2:] if c.cores==2 else [physical[3]])
meta=dict(stage="fixture-calibration",source=c.source,platform=m.call(["uname","-sm"]),cpu=m.call(["lscpu","-J"]),
          generator_tick_us=int(os.environ.get("GENERATOR_TICK_US","0")),client=c.client,client_version=m.call([c.driver,"version"]),client_cores=lab.cores[3:],
          fixture_cores=physical[:2],fixture_cpu_limit_each=1.0,fixture_memory_each="768m",
          fixture_sha256=hashlib.sha256(c.fixture.read_bytes()).hexdigest(),
          driver_sha256=hashlib.sha256(Path(c.driver).read_bytes()).hexdigest(),
          seed_file_sha256=hashlib.sha256(lab.seed_file.read_bytes()).hexdigest(),
          isolated_network="internal Docker bridge, no published ports")
m.file_json(lab.out/"environment.json",meta)
fixture_names=[lab.prefix+"-fixture-a",lab.prefix+"-fixture-b"]
rates=tuple(int(x) for x in c.rates.split(",")) if c.rates else (10000,30000,50000,70000,80000)
if c.client=="native" and not c.rates:rates+=(100000,)
if not all(10000<=x<=100000 for x in rates):raise ValueError("Calibration safety cap")
trials=[]
def test(rps,seconds,seed,stage):
    out=lab.out/f"{len(trials)+1:02}-{stage}-{rps}"
    out.mkdir()
    origins=[]
    try:
        for i,name in enumerate(fixture_names):
            m.call(["docker","run","-d","--pull=never","--name",name,"--network",lab.net,
                    "--cpuset-cpus",str(physical[i]),"--cpus","1.0","--memory","768m",
                    "-v",f"{c.fixture.resolve()}:/fixture:ro","--entrypoint","/fixture",os.environ["DRIVER_IMAGE"]])
            networks=json.loads(m.call(["docker","inspect","--format","{{json .NetworkSettings.Networks}}",name]))
            ip=networks[lab.net]["IPAddress"]
            if not re.fullmatch(r"172\.30\.252\.(?:[2-9]|1[0-4])",ip):
                state=m.call(["docker","inspect","--format","{{json .State}}",name],check=False)
                diagnostic=m.call(["docker","logs","--tail","25",name],check=False)
                raise RuntimeError("Fixture did not acquire a private lab address. State="+state+" Log="+diagnostic)
            url="http://"+ip+":3000"
            for _ in range(60):
                if m.call(["curl","--noproxy","*","--max-time","1","-fsS",url+"/healthz"],check=False)=='{"status":"ok"}':break
                time.sleep(.1)
            else:raise RuntimeError("fixture not ready")
            origins.append(url)
        before={n:m.container_cpu(n) for n in fixture_names}
        post=round(rps*.02);rd=rps-post
        t=lab.phase(out,"measure",seconds,seed,rd,post,origins)
        after={n:m.container_cpu(n) for n in fixture_names}
        fixture_cpu=[(after[n]["usage_usec"]-before[n]["usage_usec"])/1e6/seconds for n in fixture_names]
        receipts=[]
        for n in fixture_names:
            m.call(["docker","stop","-t","5",n])
            log=m.call(["docker","logs",n])
            match=re.search(r"FIXTURE_RESULT (\{[^\n]+\})",log)
            if not match:raise RuntimeError("missing fixture receipt: "+n)
            receipts.append(json.loads(match.group(1)))
        diag=json.loads((out/"measure.json").read_text())["metrics"].get("generator_diagnostics",{})
        # The prior Go driver makes two preflight redirects; the native client does not.
        expected_extra=2 if c.client=="go" else 0
        exact=(sum(x["redirect"] for x in receipts)==rd*seconds+expected_extra and sum(x["shorten"] for x in receipts)==post*seconds and sum(x["bad"] for x in receipts)==0)
        fixture_valid=max(fixture_cpu)<.8
        generator_valid=(t["client_cpu_p95"]<.8 and t["client_schedule_lag_p99_ms"]<5 and t["client_schedule_lag_p999_ms"]<20 and t["client_late"]==0 and diag.get("pool_exhausted",0)==0)
        correct=(t["exit"]==0 and t["dropped"]==0 and all(t[k]["offered"]==t[k]["completed"]==t[k]["success"] for k in ("redirect","shorten")) and exact)
        # A fast fixture must remain fast, to avoid confusing its service limit
        # with the generator ceiling. This is deliberately more stringent than app SLO.
        fixture_latency_ok=(t["redirect"]["p99_ms"]<20 and t["shorten"]["p99_ms"]<30)
        row=dict(client=c.client,cores=c.cores,rps=rps,duration=seconds,seed=seed,stage=stage,
                 fixture_cpu=fixture_cpu,fixture_receipts=receipts,fixture_valid=fixture_valid,
                 fixture_latency_ok=fixture_latency_ok,generator_valid=generator_valid,correct=correct,
                 passed=fixture_valid and generator_valid and correct and fixture_latency_ok,
                 generator_diagnostics=diag,measure=t)
        trials.append(row);m.file_json(out/"trial.json",row);m.file_json(lab.out/"trials.json",trials)
        print("CALIBRATION "+json.dumps(row,separators=(",",":")),flush=True)
        return row
    finally:
        m.call(["docker","rm","-fv",*fixture_names],check=False)
try:
    m.call(["docker","network","create","--internal","--subnet","172.30.252.0/28",lab.net])
    for rps in rates:
        test(rps,c.seconds,[341202612,872665125,2996432464][c.repeat],"calibrate")
    valid=[t["rps"] for t in trials if t["passed"]]
    high=max(valid, default=None)
    if high is not None and not c.rates:
        test(high,60,[391725015,2498171313,1376550107][c.repeat],"confirm")
    result=dict(client=c.client,cores=c.cores,repeat=c.repeat,calibration_seconds=c.seconds,max_calibration_pass=high,
                confirmed_60s=[t["rps"] for t in trials if t["stage"]=="confirm" and t["passed"]],
                outcomes=[{"rps":t["rps"],"stage":t["stage"],"passed":t["passed"],"generator_valid":t["generator_valid"],"fixture_valid":t["fixture_valid"],"correct":t["correct"],"fixture_latency_ok":t["fixture_latency_ok"]} for t in trials])
    m.file_json(lab.out/"result.json",result);print("CALIBRATION_RESULT "+json.dumps(result,separators=(",",":")),flush=True)
finally:
    m.call(["docker","rm","-fv",*fixture_names],check=False)
    m.call(["docker","network","rm",lab.net],check=False)
