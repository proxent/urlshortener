#!/usr/bin/env python3
"""Isolated fixed-resource language capacity study, against prebuilt exact images."""
import argparse, hashlib, importlib.util, json, os, random, sys
from pathlib import Path
from types import SimpleNamespace

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location("language_capacity",HERE/"language-capacity.py")
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
Lab=module.Lab
IMAGE_IDS={
  "node":"sha256:bba408ae1c556f145aa57b047fd8696c005c42723051f8574507ad474b89a87c arm64",
  "go":"sha256:4383a0ce4a230d25b3abcb0a419eb033b3c54d2224b5a03ad4e31b393213dc94 arm64",
  "rust":"sha256:be24b96601a5c6970a48b350a717935f55be8dad002bbc5b190c36fe4b34743b arm64",
}
COARSE={"node":[10000,16000,18000,20000,26000,34000,44000,56000,72000],
        "go":[10000,24000,30000,36000,45000,56000,72000],
        "rust":[10000,24000,36000,48000,60000,72000]}
GRID=1000
p=argparse.ArgumentParser()
p.add_argument("--mode",choices=("discover","confirm","fixed"),required=True)
p.add_argument("--variant",choices=tuple(COARSE),required=True)
p.add_argument("--out",type=Path,required=True)
p.add_argument("--discovery",type=Path)
p.add_argument("--repeat",type=int,default=0)
p.add_argument("--source",required=True)
p.add_argument("--driver",required=True)
c=p.parse_args()
images={"node":os.environ["NODE_IMAGE"],"go":os.environ["GO_APP_IMAGE"],"rust":os.environ["RUST_IMAGE"]}
a=SimpleNamespace(out=c.out,cpus=None,image=images["node"],db_image=os.environ["DB_IMAGE"],
    app_cpu_limit="0.8",db_cpu_limit="0.75",bridge=True,allow_store_change=True,source=c.source,
    baseline_source="3a9e9aaff825ebdfb5504202111b9269bf3f26cf",
    language_images=images,collector_image=images["node"],variant=c.variant,
    profile_mode=None,prime_cache=True,scheduled_latency=True,k6=c.driver,
    warmup_rate=3200,explore_warmup=8,explore_measure=20,warmup=15,measure=45,
    redirect_inflight=12000,shorten_inflight=2000,retry_invalid=0,grid=GRID)
l=Lab(a)
# Keep the tested service caps/cpusets unchanged. Give the generator spare time
# on the DB/collector CPU as well as its dedicated core; verify that this shared
# core retains headroom for each valid trial.
a.shared_driver=len(l.cores)==4
if a.shared_driver: l.cores.append(l.cores[2])
def outcome(t):
    if not t["valid"]:return "invalid"
    return "pass" if t["passed"] else "fail"
def run(r,stage,seed):
    t=l.trial(r,stage,seed)
    # Explicitly require every original endpoint SLO, in addition to the driver gate.
    m=t["measure"]
    slo=all(m[k]["offered"]==m[k]["completed"] and m[k]["success"]>.99*m[k]["offered"]
       and m[k]["p95_ms"]<p95 and m[k]["p99_ms"]<p99
       for k,p95,p99 in (("redirect",100,250),("shorten",300,800)))
    if t["passed"] and not slo:raise RuntimeError("Driver/harness SLO inconsistency")
    print(f"BOUNDARY {c.variant} {r} {stage} {outcome(t)}",flush=True)
    return t
def save(v):
    module.file_json(l.out/"result.json",v)
    print("BOUNDARY_RESULT "+json.dumps(v,separators=(",",":")),flush=True)
try:
    l.start()
    meta=json.loads((l.out/"environment.json").read_text())
    if meta["comparison_images"]!=IMAGE_IDS:raise RuntimeError("Image identity mismatch")
    model=next(f["data"] for f in json.loads(meta["cpu"])["lscpu"] if f["field"]=="Model name:")
    meta["driver_sha256"]=hashlib.sha256(Path(c.driver).read_bytes()).hexdigest()
    meta["boundary_harness_sha256"]=hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    meta["mode"]=c.mode
    meta["driver_go_gc"]=os.environ.get("GOGC")
    meta["driver_go_mem_limit"]=os.environ.get("GOMEMLIMIT")
    meta["driver_shared_db_core"]=a.shared_driver
    meta["driver_cores"]=l.cores[3:]
    meta["service_cores"]=l.cores[:3]
    meta["shared_idle_gate"]={"median_min":.10,"p05_strict_min":.02}
    meta["grid_rps"]=GRID
    module.file_json(l.out/"environment.json",meta)
    if model!="Neoverse-N2":raise RuntimeError("Require same ARM64 Neoverse-N2 model as original comparison")
    a.image=images[c.variant]
    # The data and collector are recreated for every rate. Exact images were already
    # tested for legacy compatibility in run 47278677593.
    if c.mode=="discover":
        rng=random.Random(106553122) # fixed, distinct from confirmation seeds
        evidence={}
        low=None; upper=None
        def probe(r):
            t=run(r,"discover",rng.randrange(2**32))
            evidence[r]=outcome(t)
            return evidence[r]
        for r in COARSE[c.variant]:
            state=probe(r)
            if state=="pass":low=r
            else:
                upper=r
                break
        if low is None:
            for r in (8000,6000,4000):
                if probe(r)=="pass":low=r;break
                upper=r
        if low is not None and upper is not None:
            while upper-low>GRID:
                r=((low+upper)//(2*GRID))*GRID
                if r<=low:r=low+GRID
                if probe(r)=="pass":low=r
                else:upper=r
        save(dict(variant=c.variant,mode=c.mode,model=model,grid=GRID,pass_rps=low,
                  adjacent_rps=upper,adjacent_type=evidence.get(upper),tested=evidence))
    elif c.mode=="fixed":
        rates={"node":[16000,17000,18000],"go":[43000,44000],"rust":[44000,46000,48000,50000]}[c.variant]
        order=[rates[(i+c.repeat)%len(rates)] for i in range(len(rates))]
        seed=[1058743514,402163041,1823585368][c.repeat]
        evidence={}
        for r in order:
            states=[]
            for _ in range(2):
                state=outcome(run(r,"confirm",seed))
                states.append(state)
                if state!="invalid":break
            evidence[r]=states
        save(dict(variant=c.variant,mode=c.mode,repeat=c.repeat,model=model,seed=seed,order=order,tested=evidence))
    else:
        if not c.discovery:raise ValueError("Required discovery artifact")
        d=json.loads(c.discovery.read_text())
        if d["variant"]!=c.variant or d["model"]!=model:raise RuntimeError("Wrong discovery artifact")
        low=d["pass_rps"]
        if low is None:raise RuntimeError("No calibrated discovery pass")
        # Candidate, immediate lower and immediate upper form a pre-specified
        # confirmation set. Each replica uses a different seed shared across languages;
        # order is rotated to control for run order.
        rates=[max(GRID,low-GRID),low,low+GRID]
        order=[rates[(i+c.repeat)%3] for i in range(3)]
        seed=[1376550107,2498171313,391725015][c.repeat]
        evidence={}
        for r in order:
            evidence[r]=outcome(run(r,"confirm",seed))
        save(dict(variant=c.variant,mode=c.mode,repeat=c.repeat,model=model,grid=GRID,
                  candidate=low,seed=seed,order=order,tested=evidence))
finally:
    l.clean()
