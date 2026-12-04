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
COARSE={"node":[10000,14000,16000,18000,20000],
        "go":[10000,30000,40000,44000,48000,56000,65000,70000],
        "rust":[10000,40000,50000,60000,65000,70000]}
GRID=1000
p=argparse.ArgumentParser()
p.add_argument("--mode",choices=("discover","confirm"),required=True)
p.add_argument("--variant",choices=tuple(COARSE),required=True)
p.add_argument("--out",type=Path,required=True)
p.add_argument("--discovery",type=Path)
p.add_argument("--repeat",type=int,default=0)
p.add_argument("--source",required=True)
p.add_argument("--driver",required=True)
p.add_argument("--native-binary",required=True)
p.add_argument("--calibration",type=Path,required=True)
c=p.parse_args()
images={"node":os.environ["NODE_IMAGE"],"go":os.environ["GO_APP_IMAGE"],"rust":os.environ["RUST_IMAGE"]}
a=SimpleNamespace(out=c.out,cpus=None,image=images["node"],db_image=os.environ["DB_IMAGE"],
    app_cpu_limit="0.8",db_cpu_limit="0.75",bridge=True,allow_store_change=True,source=c.source,
    baseline_source="3a9e9aaff825ebdfb5504202111b9269bf3f26cf",
    language_images=images,collector_image=images["node"],variant=c.variant,
    profile_mode=None,prime_cache=True,scheduled_latency=True,k6=c.driver,
    warmup_rate=3200,explore_warmup=8,explore_measure=20,warmup=15,measure=45,
    redirect_inflight=12000,shorten_inflight=2000,retry_invalid=0,grid=GRID,
    shared_driver=False,driver_preflight_redirects=0)
l=Lab(a)
if len(l.cores)!=4:raise RuntimeError("Require exactly four independently assigned cores")
cal=json.loads((c.calibration/"result.json").read_text())
calenv=json.loads((c.calibration/"environment.json").read_text())
native_sha=hashlib.sha256(Path(c.native_binary).read_bytes()).hexdigest()
if cal["max_calibration_pass"]!=70000 or not all(t["passed"] for t in cal["outcomes"]) or calenv["driver_sha256"]!=native_sha or calenv["client_cores"]!=l.cores[3:]:raise RuntimeError("Independent same-host 70k calibration did not pass for the exact dedicated driver")
if int(calenv["generator_tick_us"])!=int(os.environ["GENERATOR_TICK_US"]):raise RuntimeError("Calibration cadence mismatch")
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
    meta["driver_sha256"]=native_sha
    meta["driver_wrapper_sha256"]=hashlib.sha256(Path(c.driver).read_bytes()).hexdigest()
    meta["calibration"]=cal
    meta["driver_tick_us"]=int(os.environ["GENERATOR_TICK_US"])
    meta["driver_cores"]=l.cores[3:]
    meta["dedicated_generator"]=True
    meta["boundary_harness_sha256"]=hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    meta["mode"]=c.mode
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
    else:
        if not c.discovery:raise ValueError("Required discovery artifact")
        d=json.loads(c.discovery.read_text())
        if d["variant"]!=c.variant or d["model"]!=model:raise RuntimeError("Wrong discovery artifact")
        low=d["pass_rps"]
        if low is None:raise RuntimeError("No calibrated discovery pass")
        # Candidate, immediate lower and immediate upper form a pre-specified
        # confirmation set. Each replica uses a different seed shared across languages;
        # order is rotated to control for run order.
        rates=sorted(set([max(GRID,low-GRID),low,min(70000,low+GRID)]))
        order=[rates[(i+c.repeat)%len(rates)] for i in range(len(rates))]
        seed=[2293100124,1794238310,315602746][c.repeat]
        evidence={}
        for r in order:
            states=[]
            for _ in range(2):
                state=outcome(run(r,"confirm",seed))
                states.append(state)
                if state!="invalid":break
            evidence[r]=states
        save(dict(variant=c.variant,mode=c.mode,repeat=c.repeat,model=model,grid=GRID,
                  candidate=low,seed=seed,order=order,tested=evidence))
finally:
    l.clean()
