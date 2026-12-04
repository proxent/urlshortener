package main

import (
 "bytes"
 "container/list"
 "context"
 "crypto/rand"
 "crypto/subtle"
 "encoding/json"
 "errors"
 "fmt"
 "io"
 "log"
 "net"
 "net/http"
 "net/url"
 "os"
 "os/signal"
 "strconv"
 "strings"
 "sync"
 "syscall"
 "time"
 "unicode/utf16"

 "github.com/jackc/pgx/v5"
 "github.com/jackc/pgx/v5/pgconn"
 "github.com/jackc/pgx/v5/pgxpool"
 whatwg "github.com/nlnwa/whatwg-url/url"
 "github.com/prometheus/client_golang/prometheus"
 "github.com/prometheus/client_golang/prometheus/promhttp"
 "golang.org/x/sync/singleflight"
)

const codeAlphabet = "_-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
const batchLimit = 1024
const updateSQL = `WITH locked AS MATERIALIZED (SELECT id FROM "Url" WHERE code = ANY (ARRAY(SELECT jsonb_object_keys($1::jsonb))) ORDER BY id FOR NO KEY UPDATE) UPDATE "Url" AS link SET "hitCount" = link."hitCount" + ($1::jsonb ->> link.code)::integer WHERE link.id = ANY (ARRAY(SELECT id FROM locked))`

var securityHeaders = [][2]string{
 {"Content-Security-Policy", "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests"},
 {"Cross-Origin-Opener-Policy", "same-origin"}, {"Cross-Origin-Resource-Policy", "same-origin"}, {"Origin-Agent-Cluster", "?1"}, {"Referrer-Policy", "no-referrer"}, {"Strict-Transport-Security", "max-age=31536000; includeSubDomains"}, {"X-Content-Type-Options", "nosniff"}, {"X-DNS-Prefetch-Control", "off"}, {"X-Download-Options", "noopen"}, {"X-Frame-Options", "SAMEORIGIN"}, {"X-Permitted-Cross-Domain-Policies", "none"}, {"X-XSS-Protection", "0"},
}

func env(name, fallback string) string { if v := os.Getenv(name); v != "" { return v }; return fallback }
func positive(name string, fallback int) int { n,e:=strconv.Atoi(os.Getenv(name)); if e!=nil || n<=0 {return fallback}; return n }
func validURL(value string) bool {
 if len(utf16.Encode([]rune(value))) > 2048 { return false }
 u, err := whatwg.Parse(value); return err == nil && (u.Scheme()=="http" || u.Scheme()=="https")
}
func encodeLocation(s string) string {
 hex := "0123456789ABCDEF"; isHex:=func(c byte) bool{return c>='0'&&c<='9'||c>='a'&&c<='f'||c>='A'&&c<='F'}
 safe:=func(c byte) bool{return c==0x21||c>=0x23&&c<=0x3b||c==0x3d||c>=0x3f&&c<=0x5f||c>=0x61&&c<=0x7a||c==0x7c||c==0x7e}
 var b strings.Builder; b.Grow(len(s)); for i:=0;i<len(s);i++ { c:=s[i]; if safe(c)&&(c!='%'||i+2<len(s)&&isHex(s[i+1])&&isHex(s[i+2])) {b.WriteByte(c)} else {b.WriteByte('%'); b.WriteByte(hex[c>>4]); b.WriteByte(hex[c&15])} }; return b.String()
}
func randomCode() (string,error) {var b [8]byte; if _,e:=rand.Read(b[:]);e!=nil{return "",e};for i,c:=range b {b[i]=codeAlphabet[c&63]};return string(b[:]),nil}
type config struct { port,base,dsn,collector,token,bypass,public string; cache,pending,rate,hops,connections int; flush,window time.Duration }
func configuration() (config,error) {
 c:=config{port:env("PORT","3000"),base:os.Getenv("BASE_URL"),dsn:os.Getenv("DATABASE_URL"),collector:os.Getenv("HIT_COLLECTOR_URL"),token:os.Getenv("HIT_COLLECTOR_TOKEN"),bypass:os.Getenv("LOADTEST_BYPASS_KEY"),public:env("PUBLIC_DIR","/app/public"),cache:positive("REDIRECT_CACHE_MAX_ENTRIES",50000),pending:positive("HIT_MAX_PENDING_ENTRIES",50000),rate:positive("RATE_LIMIT_MAX_SHORTEN",60),connections:3,flush:time.Duration(positive("HIT_FLUSH_INTERVAL_MS",5000))*time.Millisecond,window:time.Duration(positive("RATE_LIMIT_WINDOW_MS",60000))*time.Millisecond}
 prod:=env("NODE_ENV","development")=="production"; if c.base==""&&!prod{c.base="http://localhost:"+c.port}; if !validURL(c.base)||c.dsn=="" {return c,errors.New("BASE_URL and DATABASE_URL required")}
 u,_:=whatwg.Parse(c.base);if prod&&(u.Hostname()=="localhost"||u.Hostname()=="127.0.0.1"||u.Hostname()=="[::1]"){return c,errors.New("production base URL cannot be local")}
 if (c.collector=="")!=(c.token==""){return c,errors.New("collector URL and token must both be set")};if c.collector!="" {u,e:=url.Parse(c.collector);if e!=nil||u.Host==""||(u.Scheme!="http"&&u.Scheme!="https"){return c,errors.New("invalid collector URL")};u.Path="/batches";u.RawQuery="";u.Fragment="";c.collector=u.String()} else {c.flush=100*time.Millisecond}
 trust:=os.Getenv("TRUST_PROXY");if trust==""&&prod{trust="1"};if trust!=""&&trust!="false" { n,e:=strconv.Atoi(trust);if e!=nil||n<0{return c,errors.New("only bounded numeric TRUST_PROXY supported")};c.hops=n }
 d,e:=url.Parse(c.dsn);if e!=nil{return c,e};q:=d.Query();if schema:=q.Get("schema");schema!=""&&schema!="public"{return c,errors.New("non-public Prisma schema needs explicit migration review")};if n,e:=strconv.Atoi(q.Get("connection_limit"));e==nil&&n>0{c.connections=n};for _,k:=range []string{"schema","connection_limit","pool_timeout","pgbouncer"}{q.Del(k)};d.RawQuery=q.Encode();c.dsn=d.String();return c,nil
}

type entry struct { code,original,location string; pending int64; element *list.Element }
type stats struct { pending,sent,dropped,unconfirmed,inflight int64 }
type cache struct { mu sync.Mutex; entries map[string]*entry; recency *list.List; dirty []*entry; cap,pendingCap int; stat stats }
func newCache(capacity,pending int)*cache{return &cache{entries:make(map[string]*entry),recency:list.New(),cap:capacity,pendingCap:pending}}
func (c *cache) get(code string,count bool)*entry{c.mu.Lock();defer c.mu.Unlock();e:=c.entries[code];if e!=nil{c.recency.MoveToBack(e.element);if count {c.record(e)}};return e}
func(c *cache) put(code,original string)*entry{c.mu.Lock();defer c.mu.Unlock();if e:=c.entries[code];e!=nil{c.recency.MoveToBack(e.element);return e};e:=&entry{code:code,original:original,location:encodeLocation(original)};e.element=c.recency.PushBack(e);c.entries[code]=e;if len(c.entries)>c.cap{old:=c.recency.Front();delete(c.entries,old.Value.(*entry).code);c.recency.Remove(old)};return e}
func(c *cache) record(e *entry){if e.pending==0 {if len(c.dirty)>=c.pendingCap{c.stat.dropped++;return};c.dirty=append(c.dirty,e)};e.pending++;c.stat.pending++}
func(c *cache) count(e *entry){c.mu.Lock();c.record(e);c.mu.Unlock()}
type delta struct{code string;count int64}
func(c *cache) take(n int) ([]delta,int64){c.mu.Lock();defer c.mu.Unlock();if n>len(c.dirty){n=len(c.dirty)};if n==0{return nil,0};counts:=map[string]int64{};var total int64;for _,e:=range c.dirty[:n]{counts[e.code]+=e.pending;total+=e.pending;e.pending=0};clear(c.dirty[:n]);c.dirty=c.dirty[n:];if len(c.dirty)==0{c.dirty=nil};out:=make([]delta,0,len(counts));for k,v:= range counts{out=append(out,delta{k,v})};c.stat.pending-=total;c.stat.inflight=total;return out,total}
func(c *cache) snapshot()stats{c.mu.Lock();defer c.mu.Unlock();return c.stat}
func(c *cache) dirtyLen()int{c.mu.Lock();defer c.mu.Unlock();return len(c.dirty)}
func(c *cache) finish(accepted,dropped,unknown int64){c.mu.Lock();defer c.mu.Unlock();c.stat.sent+=accepted;c.stat.dropped+=dropped;c.stat.unconfirmed+=unknown;c.stat.inflight=0}
func(c *cache) requeue(ds []delta){c.mu.Lock();defer c.mu.Unlock();for _,d:=range ds{e:=c.entries[d.code];if e==nil{e=&entry{code:d.code}};if e.pending==0{if len(c.dirty)>=c.pendingCap{c.stat.dropped+=d.count;continue};c.dirty=append(c.dirty,e)};e.pending+=d.count;c.stat.pending+=d.count};c.stat.inflight=0}

type measurements struct{reg *prometheus.Registry;httpCount *prometheus.CounterVec;httpDuration *prometheus.HistogramVec;storeCount *prometheus.CounterVec;storeDuration *prometheus.HistogramVec; attempts prometheus.Histogram;hotCount prometheus.Counter; hotDuration prometheus.Observer}
func metrics(c *cache)*measurements{r:=prometheus.NewRegistry();l:=prometheus.Labels{"service":"url-shortener"};m:=&measurements{reg:r,httpCount:prometheus.NewCounterVec(prometheus.CounterOpts{Name:"http_requests_total",Help:"Total number of HTTP requests",ConstLabels:l},[]string{"method","route","status_code"}),httpDuration:prometheus.NewHistogramVec(prometheus.HistogramOpts{Name:"http_request_duration_seconds",Help:"Duration of HTTP requests in seconds",ConstLabels:l,Buckets:[]float64{.005,.01,.025,.05,.1,.25,.5,1,2.5,5,10}},[]string{"method","route","status_code"}),storeCount:prometheus.NewCounterVec(prometheus.CounterOpts{Name:"store_operation_total",Help:"Total number of store operations",ConstLabels:l},[]string{"operation","status"}),storeDuration:prometheus.NewHistogramVec(prometheus.HistogramOpts{Name:"store_operation_duration_seconds",Help:"Duration of store operations in seconds",ConstLabels:l,Buckets:[]float64{.001,.005,.01,.025,.05,.1,.25,.5,1,2.5,5}},[]string{"operation","status"}),attempts:prometheus.NewHistogram(prometheus.HistogramOpts{Name:"store_generate_unique_code_attempts",Help:"Attempts to generate unique code",ConstLabels:l,Buckets:[]float64{1,2,3,5,10,20}})};r.MustRegister(m.httpCount,m.httpDuration,m.storeCount,m.storeDuration,m.attempts,prometheus.NewGoCollector(),prometheus.NewProcessCollector(prometheus.ProcessCollectorOpts{}));m.hotCount=m.httpCount.WithLabelValues("GET","/r/:code","302");m.hotDuration=m.httpDuration.WithLabelValues("GET","/r/:code","302");for _,k:=range []string{"sent","dropped","unconfirmed","pending","in_flight"}{key:=k;f:=func()float64{s:=c.snapshot();switch key{case "sent":return float64(s.sent);case "dropped":return float64(s.dropped);case "unconfirmed":return float64(s.unconfirmed);case "pending":return float64(s.pending);default:return float64(s.inflight)}};if k=="pending"||k=="in_flight"{r.MustRegister(prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name:"hit_count_"+k,Help:"Hit queue state",ConstLabels:l},f))}else{r.MustRegister(prometheus.NewCounterFunc(prometheus.CounterOpts{Name:"hit_count_"+k+"_total",Help:"Hit accounting",ConstLabels:l},f))}};return m}
func(m *measurements) store(op string,start time.Time,e error){s:="success";if e!=nil{s="error"};m.storeCount.WithLabelValues(op,s).Inc();m.storeDuration.WithLabelValues(op,s).Observe(time.Since(start).Seconds())}
func(m *measurements) request(method,route string,status int,start time.Time){if method=="GET"&&route=="/r/:code"&&status==302{m.hotCount.Inc();m.hotDuration.Observe(time.Since(start).Seconds());return};s:=strconv.Itoa(status);m.httpCount.WithLabelValues(method,route,s).Inc();m.httpDuration.WithLabelValues(method,route,s).Observe(time.Since(start).Seconds())}

type quota struct{count int;until time.Time}
type app struct{cfg config;db *pgxpool.Pool;cache *cache;m *measurements;miss singleflight.Group;ratesMu sync.Mutex;rates map[string]quota;nextClean time.Time;collector *http.Client;metricsHandler http.Handler}
func(a *app) flush(ctx context.Context){remaining:=a.cache.dirtyLen();for remaining>0{n:=min(remaining,batchLimit);ds,total:=a.cache.take(n);if total==0{return};remaining-=n;if a.cfg.collector==""{p:=map[string]int64{};for _,d:=range ds{p[d.code]=d.count};b,_:=json.Marshal(p);start:=time.Now();qctx,cancel:=context.WithTimeout(ctx,2*time.Second);_,e:=a.db.Exec(qctx,updateSQL,string(b));cancel();a.m.store("flushPendingHits",start,e);if e!=nil{a.cache.requeue(ds);return};a.cache.finish(total,0,0);continue};payload:=make([][2]any,0,len(ds));for _,d:=range ds{payload=append(payload,[2]any{d.code,d.count})};body,_:=json.Marshal(payload);req,e:=http.NewRequestWithContext(ctx,"POST",a.cfg.collector,bytes.NewReader(body));if e!=nil{a.cache.finish(0,0,total);return};req.Header.Set("Authorization","Bearer "+a.cfg.token);req.Header.Set("Content-Type","application/json");r,e:=a.collector.Do(req);var receipt struct{Accepted int64 `json:"accepted"`;Dropped int64 `json:"dropped"`};if e==nil{de:=json.NewDecoder(io.LimitReader(r.Body,4096)).Decode(&receipt);r.Body.Close();if r.StatusCode!=200||de!=nil||receipt.Accepted<0||receipt.Dropped<0||receipt.Accepted+receipt.Dropped!=total{e=errors.New("invalid collector receipt")}};if e!=nil{a.cache.finish(0,0,total);return};a.cache.finish(receipt.Accepted,receipt.Dropped,0)}}
func(a *app) resolve(ctx context.Context,code string)(*entry,error){if e:=a.cache.get(code,true);e!=nil{return e,nil};v,e,_:=a.miss.Do(code,func()(any,error){if found:=a.cache.get(code,false);found!=nil{return found,nil};t:=time.Now();var original string;err:=a.db.QueryRow(ctx,`SELECT "originalUrl" FROM "Url" WHERE "code"=$1`,code).Scan(&original);if errors.Is(err,pgx.ErrNoRows){a.m.store("findRedirectTargetByCode",t,nil);return (*entry)(nil),nil};a.m.store("findRedirectTargetByCode",t,err);if err!=nil{return nil,err};return a.cache.put(code,original),nil});if e!=nil{return nil,e};found:=v.(*entry);if found!=nil{a.cache.count(found)};return found,nil}
func(a *app) clientIP(r *http.Request)string{ip,_,e:=net.SplitHostPort(r.RemoteAddr);if e!=nil{ip=r.RemoteAddr};if a.cfg.hops==0{return ip};xs:=strings.Split(r.Header.Get("X-Forwarded-For"),",");idx:=len(xs)-a.cfg.hops;if idx<0{idx=0};candidate:=strings.TrimSpace(xs[idx]);if net.ParseIP(candidate)!=nil{return candidate};return ip}
func(a *app) allowed(w http.ResponseWriter,r *http.Request)bool{if a.cfg.bypass!=""&&subtle.ConstantTimeCompare([]byte(r.Header.Get("x-loadtest-key")),[]byte(a.cfg.bypass))==1{return true};now:=time.Now();a.ratesMu.Lock();defer a.ratesMu.Unlock();if now.After(a.nextClean){for k,v:=range a.rates{if now.After(v.until){delete(a.rates,k)}};a.nextClean=now.Add(a.cfg.window)};ip:=a.clientIP(r);q:=a.rates[ip];if now.After(q.until){if len(a.rates)>=100000{return false};q=quota{until:now.Add(a.cfg.window)}};q.count++;a.rates[ip]=q;remaining:=max(0,a.cfg.rate-q.count);reset:=max(0,int(time.Until(q.until).Seconds()+.999));w.Header().Set("RateLimit-Policy",fmt.Sprintf("%d;w=%d",a.cfg.rate,int(a.cfg.window.Seconds())));w.Header().Set("RateLimit-Limit",strconv.Itoa(a.cfg.rate));w.Header().Set("RateLimit-Remaining",strconv.Itoa(remaining));w.Header().Set("RateLimit-Reset",strconv.Itoa(reset));if q.count>a.cfg.rate{w.Header().Set("Retry-After",strconv.Itoa(reset));return false};return true}
func jsonResponse(w http.ResponseWriter,status int,v any){b,e:=json.Marshal(v);if e!=nil{status=500;b=[]byte(`{"error":"An internal server error occurred."}`)};w.Header().Set("Content-Type","application/json; charset=utf-8");w.WriteHeader(status);_,_=w.Write(b)}
func fail(w http.ResponseWriter,status int,msg string)int{jsonResponse(w,status,map[string]string{"error":msg});return status}
func(a *app) shorten(w http.ResponseWriter,r *http.Request)int{if !a.allowed(w,r){return fail(w,429,"Too many requests. Please try again later.")};r.Body=http.MaxBytesReader(w,r.Body,100*1024);var raw any;dec:=json.NewDecoder(r.Body);if e:=dec.Decode(&raw);e!=nil{jsonResponse(w,500,map[string]any{"error":true,"message":"Internal Server Error"});return 500};var extra any;if dec.Decode(&extra)!=io.EOF{jsonResponse(w,500,map[string]any{"error":true,"message":"Internal Server Error"});return 500};obj,_:=raw.(map[string]any);value,ok:=obj["url"].(string);if !ok||value==""{return fail(w,400,"The url field must be a string.")};if !validURL(value){return fail(w,400,"The provided value is not a valid URL.")};start:=time.Now();for attempts:=1;attempts<=64;attempts++{t:=time.Now();code,e:=randomCode();a.m.store("generateUniqueCode",t,e);if e!=nil{a.m.store("create",start,e);return fail(w,500,"An internal server error occurred.")};var id int32;var created time.Time;var hits int32;t=time.Now();e=a.db.QueryRow(r.Context(),`INSERT INTO "Url" ("code","originalUrl") VALUES ($1,$2) RETURNING id,"createdAt","hitCount"`,code,value).Scan(&id,&created,&hits);a.m.store("insertUrl",t,e);if e!=nil{var pgerr *pgconn.PgError;if errors.As(e,&pgerr)&&pgerr.Code=="23505"{continue};a.m.store("create",start,e);return fail(w,500,"An internal server error occurred.")};a.cache.put(code,value);a.m.attempts.Observe(float64(attempts));a.m.store("create",start,nil);jsonResponse(w,201,map[string]any{"id":id,"originalUrl":value,"code":code,"shortUrl":a.cfg.base+"/r/"+code,"createdAt":created.UTC().Format("2006-01-02T15:04:05.000Z")});return 201};a.m.store("create",start,errors.New("collision limit"));return fail(w,500,"An internal server error occurred.")}
func(a *app) ServeHTTP(w http.ResponseWriter,r *http.Request){for _,h:=range securityHeaders{w.Header().Set(h[0],h[1])};start:=time.Now();path:=strings.TrimSuffix(r.URL.EscapedPath(),"/");if path==""{path="/"};method:=r.Method;read:=method=="GET"||method=="HEAD";if read&&strings.EqualFold(path,"/healthz"){jsonResponse(w,200,map[string]string{"status":"ok"});return};if read&&strings.EqualFold(path,"/readyz"){t:=time.Now();ctx,cancel:=context.WithTimeout(r.Context(),2*time.Second);e:=a.db.Ping(ctx);cancel();a.m.store("checkReadiness",t,e);if e!=nil{jsonResponse(w,503,map[string]string{"status":"not ready"})}else{jsonResponse(w,200,map[string]string{"status":"ready"})};return};if read&&strings.EqualFold(path,"/metrics"){a.metricsHandler.ServeHTTP(w,r);return};if read&&(path=="/"||strings.EqualFold(path,"/app.js")){file:="index.html";if path!="/"{file="app.js"};http.ServeFile(w,r,a.cfg.public+"/"+file);return};if method=="POST"&&strings.EqualFold(path,"/shorten"){status:=a.shorten(w,r);a.m.request(method,"/shorten",status,start);return};if read&&len(path)>3&&strings.EqualFold(path[:3],"/r/")&&!strings.Contains(path[3:],"/"){code,e:=url.PathUnescape(path[3:]);status:=404;if e==nil{target,err:=a.resolve(r.Context(),code);if err!=nil{status=fail(w,500,"An internal server error occurred.")}else if target==nil{status=fail(w,404,"No URL was found for the provided code.")}else{status=302;w.Header().Set("Location",target.location);w.Header().Set("Content-Length","0");w.WriteHeader(status)}}else{status=fail(w,400,"Invalid URL encoding")};a.m.request(method,"/r/:code",status,start);return};http.NotFound(w,r);a.m.request(method,"unmatched",404,start)}
func main(){cfg,e:=configuration();if e!=nil{log.Fatal(e)};ctx,cancel:=signal.NotifyContext(context.Background(),os.Interrupt,syscall.SIGTERM);defer cancel();pc,e:=pgxpool.ParseConfig(cfg.dsn);if e!=nil{log.Fatal("invalid database configuration")};pc.MaxConns=int32(cfg.connections);db,e:=pgxpool.NewWithConfig(ctx,pc);if e!=nil{log.Fatal("database pool initialization failed")};defer db.Close();c:=newCache(cfg.cache,cfg.pending);m:=metrics(c);a:=&app{cfg:cfg,db:db,cache:c,m:m,rates:make(map[string]quota),collector:&http.Client{Timeout:2*time.Second,CheckRedirect:func(*http.Request,[]*http.Request)error{return http.ErrUseLastResponse}},metricsHandler:promhttp.HandlerFor(m.reg,promhttp.HandlerOpts{})};done:=make(chan struct{});go func(){defer close(done);ticker:=time.NewTicker(cfg.flush);defer ticker.Stop();for{select{case <-ticker.C:a.flush(ctx);case <-ctx.Done():return}}}();s:=&http.Server{Addr:":"+cfg.port,Handler:a,ReadHeaderTimeout:65*time.Second,IdleTimeout:60*time.Second,ReadTimeout:65*time.Second,WriteTimeout:65*time.Second,MaxHeaderBytes:16*1024};go func(){<-ctx.Done();shutdown,cancel:=context.WithTimeout(context.Background(),25*time.Second);defer cancel();_ = s.Shutdown(shutdown)}();log.Printf("server on port %s",cfg.port);if e=s.ListenAndServe();e!=nil&&!errors.Is(e,http.ErrServerClosed){log.Fatal(e)};<-done;final,cancelFinal:=context.WithTimeout(context.Background(),3*time.Second);defer cancelFinal();a.flush(final)}
