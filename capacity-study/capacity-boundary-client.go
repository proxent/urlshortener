package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const marker = "https://bench.invalid/seed/"

var (
	localOrigin = regexp.MustCompile("^http://(127[.]0[.]0[.]1:[1-9][0-9]*|172[.]30[.]252[.]([2-9]|1[0-4]):3000)$")
	codePattern = regexp.MustCompile("^[A-Za-z0-9_-]{8}$")
)

type sample struct {
	started bool
	good    bool
	late    bool
	lag     time.Duration
	elapsed time.Duration
}

type scenario struct {
	name    string
	rate    int
	results []sample
	tokens  chan struct{}
	request func(int) bool
	pos     int
	sloP95  float64
	sloP99  float64
}

type metrics map[string]map[string]any

func number(name string, low, high int) int {
	value, err := strconv.Atoi(os.Getenv(name))
	if err != nil || value < low || value > high {
		panic("invalid benchmark value for " + name)
	}
	return value
}

func loadCodes() []string {
	raw, err := os.ReadFile(os.Getenv("SEED_FILE"))
	check(err)
	var codes []string
	check(json.Unmarshal(raw, &codes))
	if len(codes) != 20000 {
		panic("expected 20,000 deterministic synthetic seed codes")
	}
	seen := make(map[string]bool, len(codes))
	for _, code := range codes {
		if !codePattern.MatchString(code) || seen[code] {
			panic("invalid synthetic seed code")
		}
		seen[code] = true
	}
	return codes
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "version" {
		fmt.Printf("capacity-go 3 (%s %s/%s)\n", runtime.Version(), runtime.GOOS, runtime.GOARCH)
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "prime" {
		os.Exit(prime())
	}
	os.Exit(run())
}

// Prime every deterministic synthetic key on both replicas, inside the same private lab.
func prime() int {
	origins := strings.Split(os.Getenv("TARGET"), ",")
	if len(origins) != 2 || origins[0] == origins[1] {
		panic("two distinct isolated lab origins required")
	}
	for _, origin := range origins {
		if !localOrigin.MatchString(origin) {
			panic("priming must stay on the isolated lab bridge or loopback")
		}
	}
	codes := loadCodes()
	transport := &http.Transport{MaxIdleConns: 64, MaxIdleConnsPerHost: 16}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	type result struct { count, failed int }
	results := make(chan result, 2)
	begin := time.Now()
	for _, origin := range origins {
		go func(origin string) {
			ch := make(chan string, 64)
			var wg sync.WaitGroup
			parts := make(chan result, 16)
			for i:=0; i<16; i++ {
				wg.Add(1)
				go func(){
					defer wg.Done()
					part:=result{}
					for code := range ch {
						resp, err := client.Get(origin+"/r/"+code)
						if err != nil { part.failed++; continue }
						_, err = io.Copy(io.Discard, resp.Body)
						resp.Body.Close()
						if err != nil || resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != marker+code {
							part.failed++
						} else { part.count++ }
					}
					parts<-part
				}()
			}
			for _, code := range codes { ch <- code }
			close(ch); wg.Wait(); close(parts)
			total:=result{}
			for p:=range parts { total.count+=p.count; total.failed+=p.failed }
			results<-total
		}(origin)
	}
	total:=result{}
	for i:=0;i<2;i++ { r:=<-results; total.count+=r.count;total.failed+=r.failed }
	fmt.Printf("{\"completed\":%d,\"failed\":%d,\"elapsed_seconds\":%.3f}\n", total.count, total.failed, time.Since(begin).Seconds())
	if total.failed != 0 || total.count != 40000 { return 99 }
	return 0
}

/* Open and retain a bounded HTTP/1.1 connection pool before the scheduled window.
   Health requests are setup traffic, not redirects or link creation. Each response
   body is held until all headers arrive, preventing reuse before every connection
   has been established. */
func preconnect(client *http.Client, origins []string) {
	const perOrigin = 16
	release := make(chan struct{})
	ready := make(chan bool, perOrigin*len(origins))
	var wg sync.WaitGroup
	for _, origin := range origins {
		for i := 0; i < perOrigin; i++ {
			wg.Add(1)
			go func(origin string) {
				defer wg.Done()
				r, err := client.Get(origin+"/healthz")
				if err != nil {
					ready <- false
					return
				}
				ready <- r.StatusCode == http.StatusOK
				<-release
				io.Copy(io.Discard, r.Body)
				r.Body.Close()
			}(origin)
		}
	}
	ok:=true
	for i:=0;i<perOrigin*len(origins);i++ { if !<-ready { ok=false } }
	close(release)
	wg.Wait()
	if !ok { panic("Failed to prime isolated HTTP connection pool") }
	fmt.Printf("preconnected %d HTTP requests across two isolated replicas\n", perOrigin*len(origins))
}


// The optimized reader is deliberately limited to the synthetic benchmark's
// two validated local origins and seed codes. There is never an outbound redirect.
type seedSocket struct {
	conn net.Conn
	reader *bufio.Reader
	last time.Time
}
type seedPool struct {
	addr string
	idle chan *seedSocket
	wire [][]byte
}
func newSeedPool(origin string, codes []string) *seedPool {
	if !localOrigin.MatchString(origin) { panic("seed pool requires isolated origin") }
	p := &seedPool{addr: strings.TrimPrefix(origin, "http://"), idle: make(chan *seedSocket, 600), wire: make([][]byte,len(codes))}
	for i,code:=range codes {
		p.wire[i]=[]byte("GET /r/"+code+" HTTP/1.1\r\nHost: "+p.addr+"\r\nUser-Agent: Go-http-client/1.1\r\nAccept-Encoding: gzip\r\n\r\n")
	}
	return p
}
func(p *seedPool) dial() (*seedSocket,error) {
	c,err:=net.DialTimeout("tcp",p.addr,3*time.Second)
	if err!=nil{return nil,err}
	return &seedSocket{conn:c,reader:bufio.NewReaderSize(c,4096),last:time.Now()},nil
}
func(p *seedPool) put(s *seedSocket) {
	s.last=time.Now()
	select {case p.idle<-s: default:s.conn.Close()}
}
func(p *seedPool) warm() {
	// The same number of total persistent connections as the previous driver,
	// split into 112 GET and 16 POST-capable HTTP transport connections.
	for i:=0;i<112;i++ { s,err:=p.dial();if err!=nil{panic(err)};p.put(s) }
}
func(p *seedPool) close() {
	for {select{case s:=<-p.idle:s.conn.Close();default:return}}
}
func(p *seedPool) request(i int, code string) (good bool) {
	var s *seedSocket
	select {case s=<-p.idle: default:}
	if s!=nil && time.Since(s.last)>4*time.Second {s.conn.Close();s=nil}
	if s==nil {var err error;s,err=p.dial();if err!=nil{return false}}
	reuse:=false
	defer func(){if reuse{p.put(s)}else{s.conn.Close()}}()
	if s.conn.SetDeadline(time.Now().Add(10*time.Second))!=nil{return false}
	if n,err:=s.conn.Write(p.wire[i]);err!=nil||n!=len(p.wire[i]){return false}
	status,err:=s.reader.ReadSlice('\n')
	if err!=nil{return false}
	if !bytes.HasPrefix(status,[]byte("HTTP/1.1 "))||len(status)<13{return false}
	ok:=bytes.Equal(status[9:12],[]byte("302"))
	match:=false
	closeConn:=false
	chunked:=false
	length:=-1
	for n:=0;n<128;n++{
		line,e:=s.reader.ReadSlice('\n');if e!=nil{return false}
		if bytes.Equal(line,[]byte("\r\n")){
			if chunked {
				if _,e=io.Copy(io.Discard,io.LimitReader(httputil.NewChunkedReader(s.reader),1<<20));e!=nil{return false}
				// The three synthetic redirect implementations use length 0;
				// when chunked, discard this connection rather than assuming
				// no trailing fields.
				closeConn=true
			}else if length>=0 {
				if length>1<<20{return false}
				if _,e=s.reader.Discard(length);e!=nil{return false}
			}else if closeConn {
				if _,e=io.Copy(io.Discard,io.LimitReader(s.reader,1<<20));e!=nil{return false}
			}else{return false}
			reuse=!closeConn
			return ok&&match
		}
		key,val,found:=bytes.Cut(line,[]byte(":"));if !found{return false};val=bytes.TrimSpace(val)
		switch{
		case bytes.EqualFold(key,[]byte("Location")):
			match=len(val)==len(marker)+len(code)&&bytes.Equal(val[:len(marker)],[]byte(marker))&&bytes.Equal(val[len(marker):],[]byte(code))
		case bytes.EqualFold(key,[]byte("Content-Length")):
			v,e:=strconv.Atoi(string(val));if e!=nil||v<0{return false};length=v
		case bytes.EqualFold(key,[]byte("Connection")):
			closeConn=bytes.EqualFold(val,[]byte("close"))
		case bytes.EqualFold(key,[]byte("Transfer-Encoding")):
			if !bytes.EqualFold(val,[]byte("chunked")){return false};chunked=true
		}
	}
	return false
}

func run() int {
	if len(os.Args) < 2 || os.Args[1] != "run" {
		panic("expected run or version")
	}
	var out string
	for i := 2; i+1 < len(os.Args); i++ {
		if os.Args[i] == "--summary-export" {
			out = os.Args[i+1]
			break
		}
	}
	if out == "" {
		panic("missing summary export")
	}
	phase := os.Getenv("BENCHMARK_PHASE")
	if phase != "measure" && phase != "warmup" {
		panic("invalid phase")
	}
	origins := strings.Split(os.Getenv("TARGET"), ",")
	if len(origins) != 2 || origins[0] == origins[1] {
		panic("two distinct isolated lab origins are required")
	}
	for _, origin := range origins {
		if !localOrigin.MatchString(origin) {
			panic("load must stay on loopback or the fixed internal lab bridge")
		}
		if _, err := url.ParseRequestURI(origin); err != nil {
			panic(err)
		}
	}
	codes := loadCodes()
	seed := uint32(number("BENCHMARK_SEED", 0, math.MaxUint32))
	var salt uint32
	if phase == "warmup" {
		salt = 0x66756a3b
	}
	duration := number("BENCHMARK_SECONDS", 1, 900)
	redirectRPS := number("REDIRECT_RPS", 1, 80000)
	shortenRPS := number("SHORTEN_RPS", 1, 20000)
	redirectVUs := number("REDIRECT_VUS", 1, 12000)
	shortenVUs := number("SHORTEN_VUS", 1, 5000)

	transport := &http.Transport{
		DialContext:  (&net.Dialer{Timeout: 3 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		MaxIdleConns: 1024, MaxIdleConnsPerHost: 600, IdleConnTimeout: 65 * time.Second,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport, Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	pools:=[]*seedPool{newSeedPool(origins[0],codes),newSeedPool(origins[1],codes)}
	for _,p:=range pools{defer p.close();p.warm()}
	if !pools[0].request(0,codes[0]) || !pools[1].request(len(codes)-1,codes[len(codes)-1]) {
		panic("target did not return the expected synthetic seed links")
	}
	redirectOp := scenario{
		name: "redirect", rate: redirectRPS, results: make([]sample, duration*redirectRPS),
		tokens: make(chan struct{}, redirectVUs), sloP95: 100, sloP99: 250,
		request: func(i int) bool {
			x := seed ^ salt ^ uint32(i+1)*0x9e3779b1 ^ 2
			x = (x ^ (x >> 16)) * 0x7feb352d
			x = (x ^ (x >> 15)) * 0x846ca68b
			x ^= x >> 16
			selected := 200 + int((uint64(x)*19800)>>32)
			return pools[i%2].request(selected,codes[selected])
		},
	}
	shortenOp := scenario{
		name: "shorten", rate: shortenRPS, results: make([]sample, duration*shortenRPS),
		tokens: make(chan struct{}, shortenVUs), sloP95: 300, sloP99: 800,
		request: func(i int) bool {
			original := fmt.Sprintf("https://bench.invalid/new/%s/%d/%d", phase, seed, i)
			payload := bytes.NewBufferString(fmt.Sprintf("{\"url\":%q}", original))
			resp, err := client.Post(origins[i%2]+"/shorten", "application/json", payload)
			if err != nil {
				return false
			}
			defer resp.Body.Close()
			var parsed struct {
				OriginalURL string
				Code        string
			}
			err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&parsed)
			_, drainError := io.Copy(io.Discard, resp.Body)
			return resp.StatusCode == http.StatusCreated && err == nil && drainError == nil &&
				parsed.OriginalURL == original && codePattern.MatchString(parsed.Code)
		},
	}

	report := metrics{}
	scheduledLatency := os.Getenv("CAPACITY_LATENCY_CLOCK") == "scheduled"
	runtime.GC()
	preconnect(client, origins)
	time.Sleep(250*time.Millisecond)
	gate := schedule(&redirectOp, &shortenOp, phase, out, report, scheduledLatency)
	encoded, err := json.MarshalIndent(map[string]any{"metrics": report}, "", "  ")
	check(err)
	check(os.WriteFile(out, encoded, 0644))
	if gate {
		return 0
	}
	return 99
}

func schedule(a, b *scenario, phase, out string, report metrics, scheduledLatency bool) bool {
	maxLate := 20 * time.Millisecond
	if scheduledLatency {
		maxLate = 250 * time.Millisecond
	}
	check(os.WriteFile(out+".arrival-start", []byte("ready\n"), 0644))
	start := time.Now().Add(50 * time.Millisecond)
	var wg sync.WaitGroup
	next := func(s *scenario) time.Duration {
		if s.pos == len(s.results) {
			return time.Duration(math.MaxInt64)
		}
		return time.Duration(int64(s.pos) * int64(time.Second) / int64(s.rate))
	}
	for a.pos < len(a.results) || b.pos < len(b.results) {
		op := a
		if next(b) < next(a) {
			op = b
		}
		planned := start.Add(next(op))
		if wait := time.Until(planned); wait > 0 {
			time.Sleep(wait)
		}
		slot := op.pos
		op.pos++
		lag := time.Since(planned)
		if lag > maxLate {
			op.results[slot] = sample{lag: lag, late: true}
			continue
		}
		select {
		case op.tokens <- struct{}{}:
			wg.Add(1)
			go func(s *scenario, i int, target time.Time) {
				begin := time.Now()
				lag := begin.Sub(target)
				if lag > maxLate {
					s.results[i] = sample{lag: lag, late: true}
				} else {
					good := s.request(i)
					elapsed := time.Since(begin)
					if scheduledLatency {
						elapsed += lag
					}
					s.results[i] = sample{started: true, good: good, lag: lag, elapsed: elapsed}
				}
				<-s.tokens
				wg.Done()
			}(op, slot, planned)
		default:
			op.results[slot] = sample{lag: lag}
		}
	}
	wg.Wait()

	check(saveSamples(out+".samples.tsv.gz", a, b))
	allLags := make([]float64, 0, len(a.results)+len(b.results))
	dropped, late := 0, 0
	pass := true
	for _, op := range []*scenario{a, b} {
		times := make([]float64, 0, len(op.results))
		passes := 0
		for _, entry := range op.results {
			allLags = append(allLags, float64(entry.lag)/float64(time.Millisecond))
			if entry.started {
				times = append(times, float64(entry.elapsed)/float64(time.Millisecond))
			} else {
				dropped++
			}
			if entry.good {
				passes++
			}
			if entry.late {
				late++
			}
		}
		sort.Float64s(times)
		p95, p99 := quantile(times, .95), quantile(times, .99)
		prefix := "benchmark_" + op.name
		report[prefix+"_completed"] = map[string]any{"count": len(times)}
		report[prefix+"_success"] = map[string]any{"passes": passes, "fails": len(times) - passes}
		report[prefix+"_latency_ms"] = map[string]any{"p(95)": p95, "p(99)": p99}
		pass = pass && len(times) == len(op.results) && float64(passes) > .99*float64(len(times))
		if phase == "measure" {
			pass = pass && p95 < op.sloP95 && p99 < op.sloP99
		}
	}
	sort.Float64s(allLags)
	p99 := quantile(allLags, .99)
	p999 := quantile(allLags, .999)
	report["dropped_iterations"] = map[string]any{"count": dropped}
	report["generator_lag_ms"] = map[string]any{"p(99)": p99, "p(99.9)": p999, "unscheduled": late,
		"scheduled_latency": scheduledLatency}
	fmt.Printf("scheduler p99=%.3fms p99.9=%.3fms late=%d dropped=%d\n", p99, p999, late, dropped)
	return pass && p99 < 5 && late == 0 && (!scheduledLatency || p999 < 20)
}

func quantile(ordered []float64, p float64) float64 {
	if len(ordered) == 0 {
		return 1e9
	}
	place := p * float64(len(ordered)-1)
	i := int(place)
	if i == len(ordered)-1 {
		return ordered[i]
	}
	return ordered[i] + (place-float64(i))*(ordered[i+1]-ordered[i])
}

func saveSamples(name string, scenarios ...*scenario) error {
	f, err := os.Create(name)
	if err != nil {
		return err
	}
	z, err := gzip.NewWriterLevel(f, gzip.BestSpeed)
	if err != nil {
		f.Close()
		return err
	}
	w := bufio.NewWriterSize(z, 1<<16)
	fmt.Fprintln(w, "endpoint\tindex\tschedule_lag_us\tlatency_us\tsuccess\tstarted\tlate")
	var line []byte
	for _, scenario := range scenarios {
		for i, value := range scenario.results {
			line = append(line[:0], scenario.name...)
			line = strconv.AppendInt(append(line, '\t'), int64(i), 10)
			line = strconv.AppendInt(append(line, '\t'), value.lag.Microseconds(), 10)
			line = strconv.AppendInt(append(line, '\t'), value.elapsed.Microseconds(), 10)
			line = strconv.AppendBool(append(line, '\t'), value.good)
			line = strconv.AppendBool(append(line, '\t'), value.started)
			line = strconv.AppendBool(append(line, '\t'), value.late)
			w.Write(append(line, '\n'))
		}
	}
	return errors.Join(w.Flush(), z.Close(), f.Close())
}
