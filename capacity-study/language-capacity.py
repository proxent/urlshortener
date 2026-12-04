#!/usr/bin/env python3
"""Run the two-replica capacity study on an isolated Linux host."""
import argparse
import datetime as dt
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import random
import re
import secrets
import signal
import statistics
import subprocess
import time

HERE = Path(__file__).resolve().parent
APP_MODULE = "a4af9c110f925f8c05094563d391b47e1181ce7eb99a33cff83dab30e82fbb49"
SEED_ROWS = 20_000
CPU_LIMIT = "0.7"
APP_MEMORY_LIMIT = "5g"
CLOSEST_RPS = (600, 800, 1000, 1250, 1500, 1800, 2100, 2400, 2800, 3200)
GRID = 50


def call(args, *, env=None, data=None, check=True, timeout=40):
    process = subprocess.run(args, input=data, env=env, text=True, capture_output=True, timeout=timeout)
    if check and process.returncode:
        raise RuntimeError(f"{args[0]} {args[1]} exited {process.returncode}: {process.stderr[-800:]}")
    return process.stdout.strip()


def file_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf8")


def container_cpu(name):
    pid = call(["docker", "inspect", "--format", "{{.State.Pid}}", name])
    relative = Path(f"/proc/{pid}/cgroup").read_text().split("::", 1)[1].strip().lstrip("/")
    with Path("/sys/fs/cgroup", relative, "cpu.stat").open() as metrics:
        return {line.split()[0]: int(line.split()[1]) for line in metrics}


def container_state(name):
    state = json.loads(call(["docker", "inspect", "--format", "{{json .State}}", name]))
    snapshot = {key: state[key] for key in ("Running", "OOMKilled", "ExitCode", "FinishedAt")}
    if state["Running"]:
        try:
            relative = Path(f'/proc/{state["Pid"]}/cgroup').read_text().split("::", 1)[1].strip().lstrip("/")
            snapshot["memory_peak_bytes"] = int(Path("/sys/fs/cgroup", relative, "memory.peak").read_text())
        except FileNotFoundError:
            pass
    return snapshot


def proc_cpu(pid):
    try:
        stats = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return (int(stats[11]) + int(stats[12])) / os.sysconf("SC_CLK_TCK")
    except FileNotFoundError:
        return None


def system_cpu(names):
    return {
        row[0]: [int(value) for value in row[1:9]]
        for line in Path("/proc/stat").read_text().splitlines()
        if (row := line.split()) and row[0] in names
    }


def cpu_policy(spec):
    available = os.sched_getaffinity(0)
    if spec:
        cores = [int(cpu) for cpu in spec.split(",")]
    else:
        cores = []
        physical = set()
        for cpu in sorted(available):
            topology = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology")
            key = (topology / "physical_package_id").read_text(), (topology / "core_id").read_text()
            if key not in physical:
                physical.add(key)
                cores.append(cpu)
            if len(cores) == 5:
                break
    if len(cores) < 4 or len(set(cores)) != len(cores) or not set(cores) <= available:
        raise ValueError("Supply at least four distinct available cores for app A, app B, DB, and k6")
    return cores


class Lab:
    def __init__(self, args):
        self.args = args
        self.out = args.out.resolve()
        self.out.mkdir(parents=True, exist_ok=False)
        self.cores = cpu_policy(args.cpus)
        self.seed_file = self.out / "seeds.json"
        file_json(self.seed_file, [f"{number:08d}" for number in range(1, SEED_ROWS + 1)])
        self.prefix = f"url-cap-{secrets.token_hex(5)}"
        self.db = self.prefix + "-db"
        self.apps = [self.prefix + "-a", self.prefix + "-b"]
        self.net = self.prefix + "-network"
        self.collector = self.prefix + "-collector"
        self.counter_token = secrets.token_hex(24)
        self.container_names = [self.db, *self.apps, self.collector]
        self.secret = secrets.token_hex(24)
        self.design = random.Random(20261120)
        self.trials = []
        self.started = time.monotonic()

    def psql(self, database, sql, csv=False):
        flag = ["--csv"] if csv else ["-At"]
        return call(["docker", "exec", "-i", self.db, "psql", "-Xq", *flag,
                     "-v", "ON_ERROR_STOP=1", "-U", "bench", "-d", database], data=sql)

    def start(self):
        if not self.args.bridge:
            raise ValueError("This study requires an internal isolated bridge")
        network_options = ["--internal", "--subnet", "172.30.252.0/28"]
        call(["docker", "network", "create", *network_options, self.net])
        env = dict(os.environ, POSTGRES_PASSWORD=self.secret)
        call(["docker", "run", "-d", "--pull=never", "--name", self.db, "--network", self.net,
              "--network-alias", "db", "--cpuset-cpus", str(self.cores[2]), "--cpus", self.args.db_cpu_limit,
              "--memory", "1536m", "-e", "POSTGRES_PASSWORD", "-e", "POSTGRES_USER=bench",
              "-e", "POSTGRES_DB=bench", self.args.db_image, "-c", "shared_preload_libraries=pg_stat_statements",
              "-c", "track_io_timing=on"], env=env)
        for _ in range(35):
            if subprocess.run(["docker", "exec", self.db, "pg_isready", "-q", "-h", "127.0.0.1",
                               "-U", "bench", "-d", "bench"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(.5)
        self.psql("bench", "CREATE DATABASE study_template")
        self.psql("study_template", (HERE / "migration.sql").read_text() + """
CREATE EXTENSION pg_stat_statements;
INSERT INTO "Url" ("code", "originalUrl")
SELECT lpad(n::text, 8, '0'), 'https://bench.invalid/seed/' || lpad(n::text, 8, '0')
FROM generate_series(1, 20000) AS n;
ANALYZE "Url";
""")
        self.fingerprint = self.psql("study_template", """
SELECT count(*), sum("hitCount"), md5(string_agg(code || "originalUrl", '|' ORDER BY code))
FROM "Url";""")
        assert re.fullmatch(r"20000\|0\|[a-f0-9]{32}", self.fingerprint)
        module = call(["docker", "run", "--rm", "--pull=never", "--network", "none", "--entrypoint",
                       "sha256sum", self.args.image, "/app/dist/shortenerStore.js"]).split()[0]
        if module != APP_MODULE and not self.args.allow_store_change:
            raise RuntimeError("App database store module does not match the deployed revision")
        collector_module = call(["docker", "run", "--rm", "--pull=never", "--network", "none", "--entrypoint",
                                 "sha256sum", self.args.image, "/app/dist/hitCollector.js"]).split()[0]
        metadata = {
            "started_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
            "source": self.args.source,
            "platform": call(["uname", "-sm"]),
            "cpu": call(["lscpu", "-J"]),
            "cores": self.cores,
            "app_cpu_limit": self.args.app_cpu_limit,
            "app_memory_limit": APP_MEMORY_LIMIT,
            "db_cpu_limit": float(self.args.db_cpu_limit),
            "collector_cpu_limit": 0.25,
            "collector_memory_limit": "512m",
            "collector_module_sha256": collector_module,
            "collector_placement": "shares the DB core",
            "profile_mode": self.args.profile_mode,
            "app_variant": self.args.variant,
            "comparison_images": {k: call(["docker", "image", "inspect", "--format", "{{.Id}} {{.Architecture}}", v])
                                  for k,v in self.args.language_images.items()},
            "node_source": self.args.baseline_source,
            "baseline_source": self.args.baseline_source,
            "prime_cache": self.args.prime_cache,
            "app_image": call(["docker", "image", "inspect", "--format", "{{.Id}} {{.Architecture}} {{json .RepoDigests}}", self.args.image]),
            "db_image": call(["docker", "image", "inspect", "--format", "{{.Id}} {{.Architecture}} {{json .RepoDigests}}", self.args.db_image]),
            "app_module_sha256": module,
            "db_version": self.psql("bench", "SELECT version()"),
            "db_fingerprint": self.fingerprint,
            "client": call([self.args.k6, "version"]),
            "http_path": "internal Docker bridge" if self.args.bridge else "loopback port publishing",
            "latency_clock": "scheduled request" if self.args.scheduled_latency else "actual start",
            "input_sha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                             for p in (HERE / "capacity-load.js", HERE / "migration.sql", Path(__file__), self.seed_file)},
        }
        file_json(self.out / "environment.json", metadata)
        print("ENVIRONMENT " + json.dumps({k: metadata[k] for k in ("source", "platform", "cores", "app_image", "db_version", "client")}), flush=True)

    def start_collector(self):
        env = dict(os.environ, HIT_COLLECTOR_TOKEN=self.counter_token)
        call(["docker", "run", "-d", "--pull=never", "--name", self.collector,
              "--network", self.net, "--network-alias", "hit-collector",
              "--cpuset-cpus", str(self.cores[2]), "--cpus", "0.25", "--memory", "512m",
              "-e", "HIT_COLLECTOR_TOKEN", self.args.collector_image, "node", "dist/hitCollector.js"], env=env)
        details = json.loads(call(["docker", "inspect", "--format", "{{json .NetworkSettings.Networks}}",
                                   self.collector]))
        address = details[self.net]["IPAddress"]
        if not re.fullmatch(r"172\.30\.252\.(?:[2-9]|1[0-4])", address):
            raise RuntimeError("Collector outside the internal lab bridge")
        self.collector_origin = "http://" + address + ":3001"
        for _ in range(75):
            ready = call(["curl", "--noproxy", "*", "--max-time", "1", "-fsS",
                          self.collector_origin + "/healthz"], check=False)
            if ready == '{"status":"ok"}':
                return
            time.sleep(.2)
        raise RuntimeError("Collector did not become ready")

    def collector_stats(self):
        return json.loads(call(["curl", "--noproxy", "*", "--max-time", "3", "-fsS",
                               "-H", "Authorization: Bearer " + self.counter_token,
                               self.collector_origin + "/stats"]))

    def start_apps(self, database, collector_enabled=True, rate_limit=1000000):
        origins = []
        for slot, name in enumerate(self.apps):
            env = dict(os.environ, DATABASE_URL=f"postgresql://bench:{self.secret}@db:5432/{database}",
                       HIT_COLLECTOR_TOKEN=self.counter_token if collector_enabled else "", HIT_COLLECTOR_URL="http://hit-collector:3001" if collector_enabled else "")
            publish = [] if self.args.bridge else ["-p", "127.0.0.1::3000"]
            profiling = ["-v", f"{HERE / 'profile-entry.cjs'}:/app/profile-entry.cjs:ro"] if self.args.profile_mode else []
            command = ["node", "/app/profile-entry.cjs"] if self.args.profile_mode else []
            call(["docker", "run", "-d", "--pull=never", "--name", name, "--network", self.net,
                  "--cpuset-cpus", str(self.cores[slot]), "--cpus", self.args.app_cpu_limit, "--memory", APP_MEMORY_LIMIT,
                  *publish, *profiling, "-e", "DATABASE_URL", "-e", "BASE_URL=http://bench.invalid",
                  "-e", "HIT_COLLECTOR_TOKEN", "-e", "HIT_COLLECTOR_URL",
                  "-e", "NODE_ENV=production", "-e", "TRUST_PROXY=false", "-e", f"RATE_LIMIT_MAX_SHORTEN={rate_limit}",
                  self.args.image, *command], env=env)
            if self.args.bridge:
                details = json.loads(call(["docker", "inspect", "--format", "{{json .NetworkSettings.Networks}}", name]))
                address = details[self.net]["IPAddress"]
                if not re.fullmatch(r"172\.30\.252\.(?:[2-9]|1[0-4])", address):
                    raise RuntimeError("The app is outside the internal lab bridge")
                socket = address + ":3000"
            else:
                socket = call(["docker", "port", name, "3000/tcp"])
                if not re.fullmatch(r"127\.0\.0\.1:\d+", socket):
                    raise RuntimeError("The app port is not bound to loopback")
            origin = "http://" + socket
            for _ in range(50):
                ready = call(["curl", "--noproxy", "*", "--max-time", "1", "-fsS", origin + "/readyz"], check=False)
                if ready == '{"status":"ready"}':
                    break
                time.sleep(.2)
            else:
                raise RuntimeError("Trial replica did not become ready")
            origins.append(origin)
        return origins

    def legacy_check(self, variant):
        database = "legacy_fixture"
        self.psql("bench", f"CREATE DATABASE {database} TEMPLATE study_template")
        results = []
        try:
            origins = self.start_apps(database, collector_enabled=False, rate_limit=2)
            def req(origin, method, path, status, body=None):
                assert re.fullmatch(r"http://172\.30\.252\.(?:[2-9]|1[0-4]):3000",origin)
                c=http.client.HTTPConnection(origin[7:],timeout=8)
                try:
                    c.request(method,path,body,{"Content-Type":"application/json"} if body is not None else {})
                    r=c.getresponse()
                    data=r.read()
                    headers={k.lower():v for k,v in r.getheaders()}
                    results.append({"method":method,"path":path,"status":r.status})
                    assert r.status==status,(variant,method,path,r.status,data[:180])
                    return data,headers
                finally:
                    c.close()
            # JSON parser failure must precede and not consume the rate limit.
            req(origins[0],"POST","/shorten",500,b"{")
            original="https://bench.invalid/legacy"
            first=json.loads(req(origins[0],"POST","/shorten",201,json.dumps({"url":original}).encode())[0])
            req(origins[0],"POST","/shorten",201,b'{"url":"https://bench.invalid/legacy2"}')
            data,headers=req(origins[0],"POST","/shorten",429,b'{"url":"https://bench.invalid/legacy3"}')
            assert json.loads(data)=={"error":"Too many requests. Please try again later."}
            assert headers.get("ratelimit-limit")=="2" and int(headers.get("retry-after","0"))>0
            assert req(origins[1],"GET","/r/"+first["code"],302)[1]["location"]==original
            assert req(origins[0],"GET","/r/00000001",302)[1]["location"]=="https://bench.invalid/seed/00000001"
            for _ in range(40):
                hits=int(self.psql(database,'SELECT COALESCE(sum("hitCount"),0) FROM "Url"'))
                if hits==2:break
                time.sleep(.2)
            else:raise RuntimeError(f"{variant}: legacy counters did not persist")
            file_json(self.out/f"legacy-{variant}.json",{"passed":True,"checks":results,"postgres_hits":hits})
        finally:
            call(["docker","rm","-fv",*self.apps],check=False)
            self.psql("bench",f"DROP DATABASE {database} WITH (FORCE)")

    def contract(self, out, origins):
        # This is fixture traffic, separate from the measured arrivals.
        checks = []
        headers_expected = {
            "content-security-policy": "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests",
            "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
            "origin-agent-cluster": "?1", "referrer-policy": "no-referrer",
            "strict-transport-security": "max-age=31536000; includeSubDomains", "x-content-type-options": "nosniff",
            "x-dns-prefetch-control": "off", "x-download-options": "noopen", "x-frame-options": "SAMEORIGIN",
            "x-permitted-cross-domain-policies": "none", "x-xss-protection": "0"}
        def request(origin, method, path, expected, data=None):
            if not re.fullmatch(r"http://172\.30\.252\.(?:[2-9]|1[0-4]):3000", origin):
                raise ValueError("contract origin outside private lab")
            conn = http.client.HTTPConnection(origin[7:], timeout=8)
            try:
                body = None if data is None else json.dumps(data, ensure_ascii=False).encode()
                conn.request(method, path, body, {"Content-Type":"application/json"} if body is not None else {})
                resp = conn.getresponse()
                text = resp.read()
                hdr = {k.lower():v for k,v in resp.getheaders()}
                checks.append({"method":method,"path":path,"status":resp.status})
                assert resp.status == expected, (method,path,resp.status,text[:180])
                assert all(hdr.get(k)==v for k,v in headers_expected.items()), (path,"security header parity")
                return text, hdr
            finally:
                conn.close()
        assert json.loads(request(origins[0],"GET","/healthz",200)[0]) == {"status":"ok"}
        assert json.loads(request(origins[1],"GET","/readyz",200)[0]) == {"status":"ready"}
        assert b"URL Shortener" in request(origins[0],"GET","/",200)[0]
        assert b"getElementById" in request(origins[0],"GET","/app.js",200)[0]
        assert json.loads(request(origins[0],"POST","/shorten",400,{"url":"not-a-url"})[0]) == {"error":"The provided value is not a valid URL."}
        assert json.loads(request(origins[0],"POST","/shorten",400,{})[0]) == {"error":"The url field must be a string."}
        assert json.loads(request(origins[0],"GET","/r/missingx",404)[0]) == {"error":"No URL was found for the provided code."}
        original="https://bench.invalid/compat/\uD55C\uAE00?x=a b&keep=%20"
        body, headers = request(origins[0],"POST","/shorten",201,{"url":original})
        created=json.loads(body)
        assert set(created)=={"id","originalUrl","code","shortUrl","createdAt"}
        code=created["code"]
        assert isinstance(created["id"],int) and created["originalUrl"]==original
        assert re.fullmatch(r"[A-Za-z0-9_-]{8}",code)
        assert created["shortUrl"]=="http://bench.invalid/r/"+code
        assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z",created["createdAt"])
        assert headers.get("ratelimit-limit")=="1000000"
        redirects=0
        for host,method,path,want in [(origins[0],"GET","/r/00000001","https://bench.invalid/seed/00000001"),
                                      (origins[1],"GET","/r/"+code,"https://bench.invalid/compat/%ED%95%9C%EA%B8%80?x=a%20b&keep=%20"),
                                      (origins[0],"GET","/r/00000001?test=1","https://bench.invalid/seed/00000001"),
                                      (origins[1],"HEAD","/r/00000001","https://bench.invalid/seed/00000001")]:
            _,h=request(host,method,path,302); assert h.get("location")==want,(path,h.get("location"));redirects+=1
        prom=request(origins[0],"GET","/metrics",200)[0]
        assert all(name in prom for name in [b"http_requests_total",b"http_request_duration_seconds",b"hit_count_pending",b"store_operation_duration_seconds"])
        for metric in (b"process_cpu_seconds_total",b"process_resident_memory_bytes"):
            assert any(line.startswith(metric+b"{") and b'service="url-shortener"' in line for line in prom.splitlines()),(self.args.variant,metric,"missing dashboard series")
        file_json(out/"contract.json", {"passed":True,"checks":checks,"redirects":redirects,"dashboard_metrics":True})
        return redirects

    def profile_signal(self, out, start):
        marker = "/tmp/profile.started" if start else "/tmp/profile.done"
        for app in self.apps:
            call(["docker", "kill", "--signal=USR2", app])
        for i, app in enumerate(self.apps):
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                probe = subprocess.run(["docker", "exec", app, "test", "-f", marker],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if probe.returncode == 0:
                    break
                time.sleep(.15)
            else:
                raise RuntimeError(f"Profile marker missing: {app} {marker}")
            if not start:
                for ext in ("cpuprofile", "stats.json"):
                    call(["docker", "cp", f"{app}:/tmp/profile.{ext}", str(out / f"app-{i}.{ext}")])

    def hits(self, database):
        return self.collector_stats()["total"]

    def prime(self, out, origins):
        env = dict(os.environ, TARGET=",".join(origins), SEED_FILE=str(self.seed_file),
                   GOMAXPROCS=str(len(self.cores[3:])), HTTP_PROXY="", HTTPS_PROXY="", ALL_PROXY="")
        result = json.loads(call(["taskset", "-c", ",".join(map(str, self.cores[3:])), self.args.k6, "prime"],
                                 env=env, timeout=90))
        if result["completed"] != SEED_ROWS * len(origins) or result["failed"] != 0:
            raise RuntimeError("Deterministic cache priming did not complete")
        file_json(out / "prime.json", result)
        return result

    def drained_warmup(self, database, origins, minimum, maximum):
        # No arbitrary nine-second hold: verify app queues and collector receipts directly.
        started = time.monotonic()
        values = []
        while True:
            collector = self.collector_stats()
            probes = [call(["curl", "--noproxy", "*", "-fsS", "--max-time", "3", origin + "/metrics"],
                           check=False) for origin in origins]
            def summed(metric):
                points = [float(value) for prom in probes
                          for value in re.findall(r"^" + metric + r"(?:\{[^\n]*\})? ([\d.eE+-]+)$", prom, re.M)]
                return sum(points) if len(points) == len(origins) else None
            pending, flight, sent, dropped, unconfirmed = [summed(m) for m in (
                "hit_count_pending", "hit_count_in_flight", "hit_count_sent_total",
                "hit_count_dropped_total", "hit_count_unconfirmed_total")]
            values.append(dict(seconds=round(time.monotonic()-started, 3), hits=collector["total"],
                               pending=pending, in_flight=flight, sent=sent, dropped=dropped, unconfirmed=unconfirmed))
            if (pending == flight == dropped == unconfirmed == collector["dropped"] == 0
                    and sent == collector["total"] and minimum <= sent <= maximum):
                return values, True
            if time.monotonic() - started >= 12:
                return values, False
            time.sleep(.5)

    def phase(self, out, phase, seconds, seed, redirects, creates, origins, database=None):
        generator = self.cores[3:]
        names = [f"cpu{cpu}" for cpu in generator]
        env = dict(os.environ, TARGET=",".join(origins), SEED_FILE=str(self.seed_file),
                   BENCHMARK_PHASE=phase, BENCHMARK_SECONDS=str(seconds), BENCHMARK_SEED=str(seed),
                   REDIRECT_RPS=str(redirects), SHORTEN_RPS=str(creates),
                   REDIRECT_VUS=str(self.args.redirect_inflight), SHORTEN_VUS=str(self.args.shorten_inflight),
                   HOT_RATIO="0", HOT_SET_PCT="0.01", LOADTEST_BYPASS_KEY="", GOMAXPROCS=str(len(generator)),
                   CAPACITY_LATENCY_CLOCK="scheduled" if self.args.scheduled_latency else "actual",
                   NO_PROXY="127.0.0.1", HTTP_PROXY="", HTTPS_PROXY="", ALL_PROXY="", K6_NO_USAGE_REPORT="true")
        cpu_samples = []
        hit_samples = []
        next_snapshot = 10
        arrival_start = None
        arrival_marker = out / f"{phase}.json.arrival-start"
        with (out / f"{phase}.log").open("w") as log:
            command = ["taskset", "-c", ",".join(map(str, generator)), self.args.k6, "run", "--quiet",
                       "--summary-export", str(out / f"{phase}.json"), str(HERE / "capacity-load.js")]
            child = subprocess.Popen(command, env=env, stdout=log, stderr=subprocess.STDOUT)
            begin = time.monotonic()
            last = begin
            previous_cpu = 0
            previous_cores = system_cpu(names)
            try:
                while child.poll() is None:
                    time.sleep(.5)
                    now = time.monotonic()
                    if arrival_start is None and arrival_marker.exists():
                        arrival_start = now - begin
                    cpu = proc_cpu(child.pid)
                    ticks = system_cpu(names)
                    if cpu is not None:
                        elapsed = now - last
                        usage = (cpu - previous_cpu) / elapsed
                        totals = [sum(ticks[name]) - sum(previous_cores[name]) for name in ticks]
                        idle = sum(ticks[name][3] - previous_cores[name][3] for name in ticks)
                        steal = sum(ticks[name][7] - previous_cores[name][7] for name in ticks)
                        cpu_samples.append(dict(t=now-begin, cpu_cores=round(usage, 4),
                                                idle=(idle/sum(totals) if sum(totals) else 0),
                                                steal=(steal/sum(totals) if sum(totals) else 0),
                                                per_core_idle={name: ((ticks[name][3]-previous_cores[name][3])/
                                                    max(1,sum(ticks[name])-sum(previous_cores[name]))) for name in ticks}))
                        last, previous_cpu, previous_cores = now, cpu, ticks
                    if database and arrival_start is not None and now - begin - arrival_start >= next_snapshot and next_snapshot <= seconds:
                        hit_samples.append(dict(seconds=round(now-begin-arrival_start, 3), hits=self.hits(database)))
                        next_snapshot += 10
                    if now - begin > seconds + 42:
                        raise TimeoutError("k6 exceeded the phase's time limit")
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        file_json(out / f"{phase}-cpu.json", cpu_samples)
        if database:
            file_json(out / f"{phase}-hits.json", hit_samples)
        if child.returncode not in (0, 99):
            raise RuntimeError(f"k6 exited {child.returncode}; see {out}/{phase}.log")
        metrics = json.loads((out / f"{phase}.json").read_text())["metrics"]
        # VU creation and shutdown are outside the main arrival window. Keep the samples for auditing.
        if arrival_start is None:
            raise RuntimeError("Driver did not mark the scheduled measurement window")
        window = [row["cpu_cores"] / len(generator) for row in cpu_samples
                  if arrival_start + .5 <= row["t"] <= arrival_start + seconds]
        p95 = statistics.quantiles(window, n=20, method="inclusive")[18] if len(window) > 2 else 1
        result = {"exit": child.returncode, "client_cpu_p95": round(p95, 3),
                  "driver_setup_seconds": round(arrival_start, 3),
                  "dropped": metrics["dropped_iterations"]["count"],
                  "max_vus": metrics.get("vus", {}).get("max", 0)}
        if getattr(self.args,"shared_driver",False):
            share=f"cpu{self.cores[2]}"
            idles=[row["per_core_idle"][share] for row in cpu_samples if arrival_start+.5<=row["t"]<=arrival_start+seconds]
            result["shared_core_idle_median"]=statistics.median(idles) if idles else 0
            result["shared_core_idle_p05"]=statistics.quantiles(idles,n=20,method="inclusive")[0] if len(idles)>2 else 0
        if "generator_diagnostics" in metrics:
            result["generator_diagnostics"]=metrics["generator_diagnostics"]
            result["client_pool_exhausted"]=metrics["generator_diagnostics"].get("pool_exhausted",0)
        if "generator_lag_ms" in metrics:
            result["client_schedule_lag_p99_ms"] = metrics["generator_lag_ms"]["p(99)"]
            result["client_schedule_lag_p999_ms"] = metrics["generator_lag_ms"].get("p(99.9)", 0)
            result["client_late"] = metrics["generator_lag_ms"]["unscheduled"]
        for name, planned in (("redirect", redirects * seconds), ("shorten", creates * seconds)):
            prefix = f"benchmark_{name}"
            latency = metrics[prefix + "_latency_ms"]
            success = metrics[prefix + "_success"]
            result[name] = {"offered": planned, "completed": metrics[prefix + "_completed"]["count"],
                            "success": success["passes"], "failures": success["fails"],
                            "p95_ms": latency["p(95)"], "p99_ms": latency["p(99)"]}
        return result

    def trial(self, rate, stage, seed=None):
        index = len(self.trials) + 1
        database = f"bench_r{index}"
        out = self.out / f"{index:02}-{stage}-{rate}"
        out.mkdir()
        seconds = self.args.measure if stage == "confirm" else self.args.explore_measure
        warmup = self.args.warmup if stage == "confirm" else self.args.explore_warmup
        seed = self.design.randrange(2**32) if seed is None else seed
        creates = round(rate * .02)
        redirects = rate - creates
        if self.args.profile_mode == "shorten":
            creates, redirects = 200, 1
        warm_rate = min(rate, self.args.warmup_rate or rate)
        warm_creates = 200 if self.args.profile_mode == "shorten" else round(warm_rate * .02)
        phase_begin = time.monotonic()
        print(f"START {index:02} {stage} {rate} RPS", flush=True)
        try:
            self.psql("bench", f"CREATE DATABASE {database} TEMPLATE study_template")
            self.start_collector()
            origins = self.start_apps(database)
            contract_clicks = self.contract(out, origins)
            prime = self.prime(out, origins) if self.args.prime_cache else {"completed": 0}
            pre = self.phase(out, "warmup", warmup, seed, warm_rate - warm_creates, warm_creates, origins)
            warm_min = contract_clicks + prime["completed"] + pre["redirect"]["success"] + getattr(self.args,"driver_preflight_redirects",2)
            warm_max = contract_clicks + prime["completed"] + pre["redirect"]["completed"] + getattr(self.args,"driver_preflight_redirects",2)
            warm_hits, baseline_stable = self.drained_warmup(database, origins, warm_min, warm_max)
            file_json(out / "warmup-hits.json", warm_hits)
            baseline = warm_hits[-1]["hits"]
            self.psql(database, "SELECT pg_stat_statements_reset()")
            if self.args.profile_mode:
                self.profile_signal(out, True)
            before = {name: container_cpu(name) for name in self.container_names}
            measure = self.phase(out, "measure", seconds, seed, redirects, creates, origins, database)
            ended = time.monotonic()
            states = {name: container_state(name) for name in self.container_names}
            file_json(out / "container-state.json", states)
            after = {name: container_cpu(name) for name, state in states.items() if state["Running"]}
            if self.args.profile_mode:
                self.profile_signal(out, False)
            expected = baseline + measure["redirect"]["success"] + getattr(self.args,"driver_preflight_redirects",2)
            upper = baseline + measure["redirect"]["completed"] + getattr(self.args,"driver_preflight_redirects",2)
            drained, post_stable = self.drained_warmup(database, origins, expected, upper)
            audit = dict(baseline=baseline, baseline_stable=baseline_stable, minimum_expected=expected, drain=drained)
            file_json(out / "hit-audit.json", audit)
            file_json(out / "container-cpu.json", {name: {key: value - before[name].get(key, 0)
                                                          for key, value in stats.items()}
                                                   for name, stats in after.items()})
            time.sleep(.2)
            probes = [call(["curl", "--noproxy", "*", "-fsS", "--max-time", "4", origin + "/metrics"], check=False)
                      for origin in origins]
            for i, prom in enumerate(probes):
                (out / f"app-{i}.prom").write_text(prom + "\n")
            for i, app in enumerate(self.apps):
                logs = subprocess.run(["docker", "logs", "--tail", "200", app], capture_output=True, text=True)
                (out / f"app-{i}.log").write_text(logs.stdout + logs.stderr)
            collector_stats = self.collector_stats()
            file_json(out / "collector-stats.json", collector_stats)
            def sum_metric(metric):
                points = [float(value) for text in probes
                          for value in re.findall(r"^" + metric + r"(?:\{[^\n]*\})? ([\d.eE+-]+)$", text, re.M)]
                return sum(points) if len(points) == len(self.apps) else None
            metrics = {key: sum_metric(key) for key in (
                "hit_count_sent_total", "hit_count_dropped_total", "hit_count_unconfirmed_total",
                "hit_count_pending", "hit_count_in_flight")}
            stored = self.psql(database, 'SELECT count(*), sum("hitCount") FROM "Url"')
            maximum_expected = baseline + measure["redirect"]["completed"] + getattr(self.args,"driver_preflight_redirects",2)
            counter_ok = (baseline_stable and post_stable and expected <= collector_stats["total"] <= maximum_expected
                          and collector_stats["dropped"] == 0
                          and metrics["hit_count_sent_total"] == collector_stats["total"]
                          and all(metrics[key] == 0 for key in metrics if key != "hit_count_sent_total")
                          and stored.split("|")[1] == "0")
            (out / "db-counts.txt").write_text(stored + "\n")
            statements = self.psql(database, """
SELECT calls, rows, total_exec_time, mean_exec_time, shared_blks_hit, shared_blks_read,
       blk_read_time, blk_write_time, wal_bytes, regexp_replace(query, '[[:space:]]+', ' ', 'g') AS query
FROM pg_stat_statements ORDER BY total_exec_time DESC;""", csv=True)
            (out / "db-statements.csv").write_text(statements + "\n")
        finally:
            call(["docker", "rm", "-fv", *self.apps, self.collector], check=False)
            self.psql("bench", f"DROP DATABASE IF EXISTS {database} WITH (FORCE)")
        valid = (measure["client_cpu_p95"] < .80
                 and measure.get("client_schedule_lag_p99_ms", 0) < 5
                 and measure.get("client_late", 0) == 0
                 and measure.get("client_pool_exhausted",0)==0
                 and (not self.args.scheduled_latency or measure.get("client_schedule_lag_p999_ms", 0) < 20)
                 and (not getattr(self.args,"shared_driver",False) or
                      (measure.get("shared_core_idle_median",0)>=.10 and measure.get("shared_core_idle_p05",0)>.02)))
        passed = all([
            valid, measure["exit"] == 0, measure["dropped"] == 0, counter_ok,
            all(state["Running"] for state in states.values()),
            measure["redirect"]["completed"] == measure["redirect"]["offered"],
            measure["shorten"]["completed"] == measure["shorten"]["offered"],
        ])
        result = dict(index=index, stage=stage, rps=rate, seed=seed, valid=valid, passed=passed,
                      variant=self.args.variant, image=self.args.image, prime=prime,
                      warmup_seconds=warmup, warmup_rps=warm_rate, measure_seconds=seconds, driver_preflight_redirects=getattr(self.args,"driver_preflight_redirects",2), warmup=pre, measure=measure,
                      db_stored=stored, hit_audit=audit, collector_stats=collector_stats, counter_metrics=metrics, counter_ok=counter_ok, container_states=states,
                      elapsed_sec=round(time.monotonic() - phase_begin, 2))
        self.trials.append(result)
        file_json(out / "trial.json", result)
        file_json(self.out / "trials.json", self.trials)
        cpu = {
            slot: {
                "seconds": round((after[name]["usage_usec"] - before[name]["usage_usec"]) / 1e6, 3),
                "throttled_periods": after[name]["nr_throttled"] - before[name]["nr_throttled"],
                "periods": after[name]["nr_periods"] - before[name]["nr_periods"],
            }
            for slot, name in zip(("db", "app_a", "app_b", "collector"), self.container_names)
            if name in after
        }
        summary = dict(index=index, stage=stage, rate=rate, valid=valid, passed=passed, cpu=cpu,
                       variant=self.args.variant, prime=prime,
                       hit_audit=audit, collector_stats=collector_stats, counter_metrics=metrics, counter_ok=counter_ok, db_stored=stored, container_states=states, **measure)
        print("TRIAL " + json.dumps(summary, separators=(",", ":")), flush=True)
        return result

    def valid_trial(self, rate, stage, seed=None, evidence=None):
        for _ in range(self.args.retry_invalid + 1):
            result = self.trial(rate, stage, seed)
            if evidence is not None:
                evidence.append(result)
            if result["valid"]:
                break
        return result

    def explore(self):
        low, high = None, None
        invalid = []
        for rate in self.args.coarse:
            result = self.valid_trial(rate, "coarse")
            if not result["valid"]:
                invalid.append(rate)
                continue
            if not result["passed"]:
                high = rate
                if low is None:
                    for previous in (3600, 3200, 2800, 2400, 1500, 800, 450, 300, 200):
                        if previous >= rate:
                            continue
                        lower = self.valid_trial(previous, "coarse")
                        if lower["valid"] and lower["passed"]:
                            low = previous
                            break
                        if lower["valid"]:
                            high = previous
                break
            low = rate
        upper = high if high is not None else min((v for v in invalid if low is not None and v > low), default=None)
        visited = set(invalid)
        tries = 0
        while low is not None and upper is not None and upper - low > self.args.grid and tries < self.args.max_refine:
            middle_grid = range(((low // self.args.grid) + 1) * self.args.grid, upper, self.args.grid)
            remaining = [rate for rate in middle_grid if rate not in visited]
            if not remaining:
                break
            middle = min(remaining, key=lambda rate: abs(rate - (low + upper) / 2))
            visited.add(middle)
            tries += 1
            result = self.valid_trial(middle, "refine")
            if result["valid"] and result["passed"]:
                low = middle
            elif result["valid"]:
                upper = middle
                high = middle
            else:
                invalid.append(middle)
        return low, high, invalid

    def confirm(self, candidate, neighbor):
        if candidate is None:
            return {}
        levels = [candidate] if neighbor is None or neighbor <= candidate else [candidate, neighbor]
        results = {value: [] for value in levels}
        for repeat in range(self.args.repeats):
            seed = self.design.randrange(2**32)
            order = levels if repeat % 2 == 0 else levels[::-1]
            for rate in order:
                self.valid_trial(rate, "confirm", seed, results[rate])
        def fully_passed(rate):
            valid = [row for row in results[rate] if row["valid"]]
            return len(valid) == self.args.repeats and all(row["passed"] for row in valid)
        while (not self.args.verify_only and candidate >= 200
               and not any(fully_passed(rate) for rate in results) and len(results) < 4):
            candidate -= self.args.grid
            results[candidate] = []
            for _ in range(self.args.repeats):
                self.valid_trial(candidate, "confirm", evidence=results[candidate])
        if (not self.args.verify_only and neighbor is not None and neighbor in results
                and fully_passed(neighbor) and len(results) < 4):
            above = neighbor + self.args.grid
            results[above] = []
            for _ in range(self.args.repeats):
                self.valid_trial(above, "confirm", evidence=results[above])
        return {rate: {"pass": sum(row["passed"] for row in runs), "valid": sum(row["valid"] for row in runs),
                       "runs": len(runs), "indices": [row["index"] for row in runs]} for rate, runs in results.items()}

    def clean(self):
        call(["docker", "rm", "-fv", *self.container_names], check=False)
        call(["docker", "network", "rm", self.net], check=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True)
    parser.add_argument("--go-image", required=True)
    parser.add_argument("--rust-image", required=True)
    parser.add_argument("--variant-order", required=True)
    parser.add_argument("--profile-mode", choices=("mixed", "shorten"))
    parser.add_argument("--variant", default="candidate")
    parser.add_argument("--prime-cache", action="store_true")
    parser.add_argument("--baseline-image")
    parser.add_argument("--baseline-source")
    parser.add_argument("--pair-order", choices=("ab", "ba"), default="ab")
    parser.add_argument("--allow-store-change", action="store_true")
    parser.add_argument("--app-cpu-limit", choices=("0.6", "0.65", "0.7", "0.8", "1.0"), default="0.7")
    parser.add_argument("--db-cpu-limit", choices=("0.95", "0.75", "0.35"), default="0.95")
    parser.add_argument("--db-image", required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--k6", default="k6")
    parser.add_argument("--cpus", help="ordered app A, app B, DB and one or more client CPUs")
    parser.add_argument("--explore-warmup", type=int, default=22)
    parser.add_argument("--explore-measure", type=int, default=24)
    parser.add_argument("--warmup", type=int, default=40)
    parser.add_argument("--measure", type=int, default=75)
    parser.add_argument("--repeats", type=int, default=4)
    parser.add_argument("--rate", type=int, help="run one discovery trial instead of the full study")
    parser.add_argument("--trial-seed", type=int, help="preassigned independent confirmation seed")
    parser.add_argument("--verify-rates", help="confirm one or two specified RPS values")
    parser.add_argument("--explore-rates", help="comma-separated ascending discovery RPS values")
    parser.add_argument("--explore-only", action="store_true")
    parser.add_argument("--grid", type=int, default=GRID)
    parser.add_argument("--warmup-rate", type=int, default=0)
    parser.add_argument("--retry-invalid", type=int, default=0)
    parser.add_argument("--max-refine", type=int, default=16)
    parser.add_argument("--bridge", action="store_true")
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--redirect-inflight", type=int, default=850)
    parser.add_argument("--shorten-inflight", type=int, default=125)
    parser.add_argument("--scheduled-latency", action="store_true")
    args = parser.parse_args()
    args.collector_image = args.image
    args.language_images = {"node":args.image,"go":args.go_image,"rust":args.rust_image}
    order=args.variant_order.split(",")
    if sorted(order)!=["go","node","rust"] or not args.rate:
        raise ValueError("Require exactly three matched variants at a fixed rate")
    if (args.app_cpu_limit, args.db_cpu_limit) not in (("0.6", "0.95"), ("0.65", "0.95"), ("0.7", "0.95"), ("0.8", "0.75"), ("1.0", "0.35")):
        raise ValueError("Keep the total app+DB+collector CPU quota at or below the original allocation")
    args.coarse = CLOSEST_RPS
    if args.explore_rates:
        args.coarse = tuple(int(value) for value in args.explore_rates.split(","))
        if tuple(sorted(set(args.coarse))) != args.coarse or not all(100 <= rate <= 20000 for rate in args.coarse):
            raise ValueError("Use distinct ascending discovery rates between 100 and 20000")
    lab = Lab(args)
    try:
        lab.start()
        if args.language_images:
            seed=args.trial_seed if args.trial_seed is not None else lab.design.randrange(2**32)
            for variant in order:
                args.variant, args.image=variant, args.language_images[variant]
                lab.legacy_check(variant)
                lab.trial(args.rate,"probe",seed)
            result={t["variant"]:{"pass":t["passed"],"valid":t["valid"],"index":t["index"]} for t in lab.trials}
            file_json(lab.out/"result.json",result)
            print("RESULT "+json.dumps(result,separators=(",",":")),flush=True)
        elif args.baseline_image:
            if not args.rate or not args.baseline_source:
                raise ValueError("Paired study requires rate and baseline source")
            candidate = args.image
            variants = [("baseline", args.baseline_image), ("candidate", candidate)]
            if args.pair_order == "ba":
                variants.reverse()
            seed = args.trial_seed if args.trial_seed is not None else lab.design.randrange(2**32)
            for variant, image in variants:
                args.variant, args.image = variant, image
                lab.trial(args.rate, "probe", seed)
            result = {t["variant"]: {"pass": t["passed"], "valid": t["valid"], "index": t["index"]} for t in lab.trials}
            file_json(lab.out / "result.json", result)
            print("RESULT " + json.dumps(result, separators=(",", ":")), flush=True)
        elif args.rate:
            lab.trial(args.rate, "probe", args.trial_seed)
        else:
            if args.verify_rates:
                rates = sorted(set(int(rate) for rate in args.verify_rates.split(",")))
                if len(rates) not in (1, 2) or not all(100 <= rate <= 20000 for rate in rates):
                    raise ValueError("Provide one or two RPS values between 100 and 20000")
                low, neighbor = (rates[0], rates[1] if len(rates) == 2 else None)
                high, invalid = None, []
            else:
                low, high, invalid = lab.explore()
                neighbor = high if high is not None and low is not None and high > low else None
                if neighbor is None and low is not None:
                    neighbor = min((value for value in invalid if value > low), default=None)
            if args.explore_only:
                result = dict(grid_rps=args.grid, exploration_pass=low, exploration_slo_fail=high,
                              exploration_invalid=invalid, verify_neighbor=neighbor)
                file_json(lab.out / "result.json", result)
                print("DISCOVERY " + json.dumps(result, separators=(",", ":")), flush=True)
                return
            results = lab.confirm(low, neighbor)
            winners = [rate for rate, result in results.items() if result["pass"] == result["valid"] == args.repeats]
            result = dict(grid_rps=args.grid, exploration_pass=low, exploration_slo_fail=high,
                          exploration_invalid=invalid, confirmed=max(winners, default=None), confirmation=results)
            file_json(lab.out / "result.json", result)
            print("RESULT " + json.dumps(result, separators=(",", ":")), flush=True)
    finally:
        lab.clean()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(SystemExit(143)))
    main()
