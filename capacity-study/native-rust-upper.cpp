// Synthetic, private-bridge-only calibration client. No arbitrary URL or external traffic.
#define _GNU_SOURCE
#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <charconv>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <iomanip>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/tcp.h>
#include <sched.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unistd.h>
#include <zlib.h>
using namespace std;
using namespace std::chrono;
static uint64_t now_ns(){return duration_cast<nanoseconds>(steady_clock::now().time_since_epoch()).count();}
static constexpr uint64_t NS=1000000000ull, TIMEOUT=10*NS, MAX_LATE=NS/4;
static const string MARK="https://bench.invalid/seed/";
static string env(const char* name){const char* p=getenv(name);if(!p)throw runtime_error(string("Missing ")+name);return p;}
static uint64_t number(const char* name,uint64_t lo,uint64_t hi){auto s=env(name);size_t end;auto n=stoull(s,&end);if(end!=s.size()||n<lo||n>hi)throw runtime_error(string("Bad ")+name);return n;}
static string code_of(int n){char buf[9];snprintf(buf,sizeof(buf),"%08d",n+1);return buf;}
struct Origin{
  string name,host; sockaddr_in addr; vector<string> get;
  explicit Origin(const string& url):name(url){
    constexpr string_view pref="http://172.30.252.";
    if(url.rfind(pref,0)!=0||url.size()<pref.size()+6)throw runtime_error("Require isolated 172.30.252.0/28 bridge only");
    auto suffix=url.substr(pref.size());auto colon=suffix.find(':');
    if(colon==string::npos||suffix.substr(colon)!=":3000")throw runtime_error("Require fixture port 3000");
    auto octet=suffix.substr(0,colon);size_t end;int ip=stoi(octet,&end);
    if(end!=octet.size()||ip<2||ip>14||to_string(ip)!=octet)throw runtime_error("Require isolated lab address");
    host=url.substr(7);addr={};addr.sin_family=AF_INET;addr.sin_port=htons(3000);
    auto ipstr="172.30.252."+octet;if(inet_pton(AF_INET,ipstr.c_str(),&addr.sin_addr)!=1)throw runtime_error("IP");
    get.reserve(20000);
    for(int i=0;i<20000;i++)get.push_back("GET /r/"+code_of(i)+" HTTP/1.1\r\nHost: "+host+"\r\nUser-Agent: Go-http-client/1.1\r\nAccept-Encoding: gzip\r\n\r\n");
  }
};
struct Sample{uint64_t lag=0,lat=0; bool good=false,started=false,late=false;};
struct Scenario{
  string name;int rate;vector<Sample> data;double p95,p99;
  Scenario(string n,int r,int s,double p,double q):name(move(n)),rate(r),data(size_t(r)*s),p95(p),p99(q){}
};
struct Failure{uint64_t connect=0,write=0,read=0,framing=0,wrong=0,timeout=0,pool=0;};
struct Context{
  array<Origin,2> origins;
  Scenario get,post;
  uint32_t seed,salt;string phase;uint64_t tick_ns=0;
  atomic<uint64_t> start{0};atomic<int> ready{0},fatal{0};
  Context(string a,string b,int g,int p,int sec,uint32_t s,string ph)
    :origins{Origin(a),Origin(b)},get("redirect",g,sec,100,250),post("shorten",p,sec,300,800),seed(s),salt(ph=="warmup"?0x66756a3b:0),phase(move(ph)) {}
};
static int selection(uint32_t seed,uint32_t salt,uint64_t i){
  uint32_t x=seed^salt^uint32_t(i+1)*0x9e3779b1u^2u;
  x=(x^(x>>16))*0x7feb352du;x=(x^(x>>15))*0x846ca68bu;x^=x>>16;
  return 200+int((uint64_t(x)*19800)>>32);
}
static bool ieq(string_view a,string_view b){if(a.size()!=b.size())return false;for(size_t i=0;i<a.size();i++){auto x=a[i],y=b[i];if(x>='A'&&x<='Z')x+=32;if(y>='A'&&y<='Z')y+=32;if(x!=y)return false;}return true;}
static string_view trim(string_view a){while(!a.empty()&&(a.front()==' '||a.front()=='\t'||a.front()=='\r'||a.front()=='\n'))a.remove_prefix(1);while(!a.empty()&&(a.back()==' '||a.back()=='\t'||a.back()=='\r'||a.back()=='\n'))a.remove_suffix(1);return a;}
static bool code_ok(string_view a){if(a.size()!=8)return false;for(char c:a)if(!((c>='0'&&c<='9')||(c>='A'&&c<='Z')||(c>='a'&&c<='z')||c=='_'||c=='-'))return false;return true;}
struct JsonCursor {
  string_view s;size_t i=0;
  void ws(){while(i<s.size()&&(s[i]==' '||s[i]=='\t'||s[i]=='\n'||s[i]=='\r'))i++;}
  bool take(char c){ws();if(i>=s.size()||s[i]!=c)return false;i++;return true;}
  static bool hex(char c){return (c>='0'&&c<='9')||(c>='a'&&c<='f')||(c>='A'&&c<='F');}
  bool str(string_view& raw){
    if(!take('"'))return false;auto begin=i;
    while(i<s.size()){
      unsigned char c=s[i++];
      if(c=='"'){raw=s.substr(begin,i-begin-1);return true;}
      if(c<0x20)return false;
      if(c=='\\'){
        if(i==s.size())return false;
        char e=s[i++];if(e=='u'){if(i+4>s.size())return false;for(int j=0;j<4;j++)if(!hex(s[i+j]))return false;i+=4;}
        else if(string_view("\"\\/bfnrt").find(e)==string_view::npos)return false;
      }
    }
    return false;
  }
  bool num(){
    ws();auto start=i;if(i<s.size()&&s[i]=='-')i++;
    if(i>=s.size())return false;
    if(s[i]=='0')i++;
    else{if(!(s[i]>='1'&&s[i]<='9'))return false;while(i<s.size()&&s[i]>='0'&&s[i]<='9')i++;}
    if(i<s.size()&&s[i]=='.'){i++;auto b=i;while(i<s.size()&&s[i]>='0'&&s[i]<='9')i++;if(i==b)return false;}
    if(i<s.size()&&(s[i]=='e'||s[i]=='E')){i++;if(i<s.size()&&(s[i]=='+'||s[i]=='-'))i++;auto b=i;while(i<s.size()&&s[i]>='0'&&s[i]<='9')i++;if(i==b)return false;}
    return i>start;
  }
  bool value(int depth=0){
    ws();if(depth>16||i>=s.size())return false;
    if(s[i]=='"'){string_view raw;return str(raw);}
    if(s[i]=='{'){i++;if(take('}'))return true;do{string_view k;if(!str(k)||!take(':')||!value(depth+1))return false;if(take('}'))return true;}while(take(','));return false;}
    if(s[i]=='['){i++;if(take(']'))return true;do{if(!value(depth+1))return false;if(take(']'))return true;}while(take(','));return false;}
    for(auto lit:{string_view("true"),string_view("false"),string_view("null")})if(s.substr(i,lit.size())==lit){i+=lit.size();return true;}
    return num();
  }
};
static bool valid_creation(string_view body,string_view expected){
  JsonCursor p{body};if(!p.take('{'))return false;
  bool saw_code=false,saw_url=false;string_view code,url;
  if(p.take('}'))return false;
  do{
    string_view name;if(!p.str(name)||!p.take(':'))return false;
    if(name=="code"){if(saw_code||!p.str(code))return false;saw_code=true;}
    else if(name=="originalUrl"){if(saw_url||!p.str(url))return false;saw_url=true;}
    else if(!p.value())return false;
    if(p.take('}')){p.ws();return p.i==body.size()&&saw_code&&saw_url&&code_ok(code)&&url==expected;}
  }while(p.take(','));
  return false;
}
struct Conn{
  enum State{Closed,Idle,Connecting,Writing,Reading};
  int fd=-1,origin=0;State state=Closed;Sample* sample=nullptr;
  bool is_post=false,headers=false,location_ok=false,close_after=false,chunked=false;
  int status=0,selected=0;uint64_t planned=0,deadline=0;
  size_t sent=0,used=0,header_end=0,body_length=0,location_code=string_view::npos;
  string original,post_request;
  string_view request;
  array<char,8192> buf{};
};
// A cached GET response can be verified with two byte comparisons plus the
// requested code. Relearn the full wire shape when any other byte changes
// (including Date). POST responses always use the normal JSON decoder.
struct RedirectTemplate {
  string wire;
  size_t code_offset = 0;

  bool matches(string_view bytes, string_view expected_code) const {
    return !wire.empty() && bytes.size() == wire.size() && expected_code.size() == 8 &&
           memcmp(bytes.data(), wire.data(), code_offset) == 0 &&
           bytes.substr(code_offset, 8) == expected_code &&
           memcmp(bytes.data() + code_offset + 8, wire.data() + code_offset + 8,
                  wire.size() - code_offset - 8) == 0;
  }
  void learn(string_view bytes, size_t offset) {
    if (offset > bytes.size() || bytes.size() - offset < 8) return;
    wire.assign(bytes);
    code_offset = offset;
  }
};
static uint64_t first_request(int shard, int workers) {
  return workers == 1 || shard == 0 ? 0 : 2;
}
static uint64_t next_request(uint64_t index, int shard, int workers) {
  if (workers == 1) return index + 1;
  // Each consecutive group of six includes a GET or POST for both replicas
  // on each worker. The DB-core worker handles two and the exclusive worker four.
  if (shard == 0) return index + (index % 6 == 1 ? 5 : 1);
  return index + (index % 6 == 5 ? 3 : 1);
}
struct Worker{
  array<RedirectTemplate,2> redirects;
  Context& c;int shard,nshards,cpu,ep=-1;
  Failure fail;array<vector<Conn*>,2> idle;
  vector<unique_ptr<Conn>> sockets;vector<Conn*> recycled,retired;
  size_t active=0,opened=0,peak=0;uint64_t done=0;
  static constexpr size_t MAX_OPEN=28000;
  Worker(Context& cx,int sh,int ns,int co):c(cx),shard(sh),nshards(ns),cpu(co){}
  ~Worker(){for(auto& x:sockets)if(x->fd>=0)close(x->fd);if(ep>=0)close(ep);}
  void ctl(Conn& x,uint32_t flags,int op){epoll_event e{};e.events=flags|EPOLLRDHUP;e.data.ptr=&x;if(epoll_ctl(ep,op,x.fd,&e)<0)throw runtime_error("epoll_ctl");}
  Conn* allocate(int o){
    if(opened>=MAX_OPEN/size_t(nshards))return nullptr;
    Conn* x=nullptr;
    if(!recycled.empty()){x=recycled.back();recycled.pop_back();}else{sockets.push_back(make_unique<Conn>());x=sockets.back().get();}
    *x=Conn{};x->origin=o;
    x->fd=socket(AF_INET,SOCK_STREAM|SOCK_NONBLOCK|SOCK_CLOEXEC,0);if(x->fd<0){retired.push_back(x);return nullptr;}
    int one=1;setsockopt(x->fd,IPPROTO_TCP,TCP_NODELAY,&one,sizeof(one));opened++;peak=max(peak,opened);return x;
  }
  void retire(Conn& x){
    if(x.fd>=0){epoll_ctl(ep,EPOLL_CTL_DEL,x.fd,nullptr);close(x.fd);x.fd=-1;opened--;}
    // Remove stale references before object reuse.
    if(x.state==Conn::Idle){auto& v=idle[x.origin];auto it=find(v.begin(),v.end(),&x);if(it!=v.end()){*it=v.back();v.pop_back();}}
    x.state=Conn::Closed;x.sample=nullptr;retired.push_back(&x);
  }
  void finish(Conn& x,bool good,bool keep){
    if(!x.sample)throw runtime_error("missing outstanding sample");
    x.sample->good=good;x.sample->lat=(now_ns()-x.planned)/1000;active--;done++;x.sample=nullptr;
    if(keep){x.state=Conn::Idle;idle[x.origin].push_back(&x);}
    else retire(x);
  }
  bool initial(int o){
    auto* x=allocate(o);if(!x)return false;
    // Blocking connection establishment is setup only, before the arrival window.
    int flags=fcntl(x->fd,F_GETFL,0);fcntl(x->fd,F_SETFL,flags&~O_NONBLOCK);
    timeval tv{3,0};setsockopt(x->fd,SOL_SOCKET,SO_SNDTIMEO,&tv,sizeof(tv));
    int rc=connect(x->fd,(sockaddr*)&c.origins[o].addr,sizeof(sockaddr_in));
    fcntl(x->fd,F_SETFL,flags);
    if(rc!=0){retire(*x);return false;}
    x->state=Conn::Idle;ctl(*x,EPOLLIN,EPOLL_CTL_ADD);idle[o].push_back(x);return true;
  }
  void send_bytes(Conn& x){
    auto prior=x.state;
    if(x.sent==0){x.sample->lag=(now_ns()-x.planned)/1000;x.sample->late=x.sample->lag>MAX_LATE/1000;}
    while(x.sent<x.request.size()){
      ssize_t n=send(x.fd,x.request.data()+x.sent,x.request.size()-x.sent,MSG_NOSIGNAL);
      if(n>0){x.sent+=n;continue;}if(n<0&&(errno==EAGAIN||errno==EWOULDBLOCK)){x.state=Conn::Writing;ctl(x,EPOLLOUT,EPOLL_CTL_MOD);return;}if(n<0&&errno==EINTR)continue;
      fail.write++;finish(x,false,false);return;
    }
    x.state=Conn::Reading;if(prior!=Conn::Idle)ctl(x,EPOLLIN,EPOLL_CTL_MOD);
  }
  void assign(Scenario& s,uint64_t index,uint64_t planned,uint64_t now){
    auto& sample=s.data[index];sample.lag=(now>=planned?now-planned:0)/1000;
    if(now-planned>MAX_LATE){sample.late=true;return;}
    int o=index%2;Conn* x=nullptr;
    while(!idle[o].empty()){x=idle[o].back();idle[o].pop_back();if(x->state==Conn::Idle)break;x=nullptr;}
    bool fresh=!x;if(fresh){x=allocate(o);if(!x){fail.pool++;return;}}
    sample.started=true;x->sample=&sample;x->planned=planned;x->deadline=now+TIMEOUT;x->sent=x->used=x->header_end=x->body_length=0;
    x->headers=x->location_ok=x->close_after=x->chunked=false;x->status=0;x->location_code=string_view::npos;x->is_post=&s==&c.post;active++;
    if(x->is_post){
      x->original="https://bench.invalid/new/"+c.phase+"/"+to_string(c.seed)+"/"+to_string(index);
      string body="{\"url\":\""+x->original+"\"}";
      x->post_request="POST /shorten HTTP/1.1\r\nHost: "+c.origins[o].host+"\r\nUser-Agent: Go-http-client/1.1\r\nAccept-Encoding: gzip\r\nContent-Type: application/json\r\nContent-Length: "+to_string(body.size())+"\r\n\r\n"+body;
      x->request=x->post_request;
    }else{x->selected=selection(c.seed,c.salt,index);x->request=c.origins[o].get[x->selected];}
    if(fresh){
      auto rc=connect(x->fd,(sockaddr*)&c.origins[o].addr,sizeof(sockaddr_in));
      if(rc!=0&&errno!=EINPROGRESS){fail.connect++;finish(*x,false,false);return;}
      x->state=Conn::Connecting;ctl(*x,EPOLLIN|EPOLLOUT,EPOLL_CTL_ADD);
      if(rc==0)send_bytes(*x);
    }else send_bytes(*x);
  }
  bool headers(Conn& x){
    const string_view data(x.buf.data(),x.used);const auto end=data.find("\r\n\r\n");if(end==string_view::npos)return false;
    auto first=data.find("\r\n");if(first==string_view::npos||first<12||data.substr(0,9)!="HTTP/1.1 "){fail.framing++;finish(x,false,false);return false;}
    auto r=from_chars(data.data()+9,data.data()+12,x.status);if(r.ec!=errc()){fail.framing++;finish(x,false,false);return false;}
    bool length_found=false;size_t h=first+2;
    while(h<end){
      auto e=data.find("\r\n",h);if(e==string_view::npos||e>end){fail.framing++;finish(x,false,false);return false;}
      auto line=data.substr(h,e-h);h=e+2;auto colon=line.find(':');if(colon==string_view::npos){fail.framing++;finish(x,false,false);return false;}
      auto key=line.substr(0,colon),v=trim(line.substr(colon+1));
      if(ieq(key,"Location")){
        x.location_ok=v.size()==MARK.size()+8&&v.substr(0,MARK.size())==MARK&&v.substr(MARK.size())==x.request.substr(7,8);
        if (x.location_ok) x.location_code = size_t(v.data() - data.data()) + MARK.size();
      }else if(ieq(key,"Content-Length")){
        size_t val=0;auto a=from_chars(v.data(),v.data()+v.size(),val);if(a.ec!=errc()||a.ptr!=v.data()+v.size()||val>8192){fail.framing++;finish(x,false,false);return false;}
        x.body_length=val;length_found=true;
      }else if(ieq(key,"Connection"))x.close_after=ieq(v,"close");
      else if(ieq(key,"Transfer-Encoding"))x.chunked=ieq(v,"chunked");
    }
    if(!length_found&&!x.chunked){fail.framing++;finish(x,false,false);return false;}
    x.header_end=end+4;x.headers=true;return true;
  }
  // A bounded HTTP response decoder; chunked support validates complete body.
  bool complete(Conn& x){
    const string_view wire(x.buf.data(), x.used);
    if (!x.is_post && !x.headers && redirects[x.origin].matches(wire, x.request.substr(7,8))) {
      finish(x, true, true);
      return true;
    }
    if(!x.headers&&!headers(x))return false;
    if(x.state==Conn::Closed)return true;
    string_view data(x.buf.data()+x.header_end,x.used-x.header_end),body;
    string decoded;
    if(x.chunked){
      size_t pos=0;bool terminated=false;
      for(int n=0;n<100;n++){
        auto e=data.find("\r\n",pos);if(e==string_view::npos)return false;
        size_t len=0;auto size=data.substr(pos,e-pos);auto semi=size.find(';');if(semi!=string_view::npos)size=size.substr(0,semi);
        auto r=from_chars(size.data(),size.data()+size.size(),len,16);
        if(r.ec!=errc()||r.ptr!=size.data()+size.size()||len>8192){fail.framing++;finish(x,false,false);return true;}
        pos=e+2;if(data.size()<pos+len+2)return false;
        if(len==0){auto trailers=data.substr(pos);if(trailers.rfind("\r\n",0)!=0&&trailers.find("\r\n\r\n")==string_view::npos)return false;body=decoded;terminated=true;break;}
        if(data.substr(pos+len,2)!="\r\n"){fail.framing++;finish(x,false,false);return true;}
        decoded.append(data.substr(pos,len));pos+=len+2;
      }
      if(!terminated){fail.framing++;finish(x,false,false);return true;}
    }else{
      if(data.size()<x.body_length)return false;body=data.substr(0,x.body_length);
    }
    bool good=!x.is_post?(x.status==302&&x.location_ok):(x.status==201&&valid_creation(body,x.original));
    if (good && !x.is_post && !x.close_after && !x.chunked && x.body_length == 0 &&
        x.header_end == x.used && x.location_code != string_view::npos) {
      redirects[x.origin].learn(wire, x.location_code);
    }
    if(!good)fail.wrong++;
    finish(x,good,!x.close_after);return true;
  }
  void read_bytes(Conn& x){
    while(x.state==Conn::Reading){
      if(x.used==x.buf.size()){fail.framing++;finish(x,false,false);return;}
      ssize_t n=recv(x.fd,x.buf.data()+x.used,x.buf.size()-x.used,0);
      if(n>0){x.used+=n;if(complete(x)||x.state==Conn::Closed)return;continue;}
      if(n<0&&(errno==EAGAIN||errno==EWOULDBLOCK))return;
      if(n<0&&errno==EINTR)continue;
      fail.read++;finish(x,false,false);return;
    }
  }
  void event(epoll_event e){
    auto* x=(Conn*)e.data.ptr;if(x->state==Conn::Closed)return;
    if(x->state==Conn::Idle){retire(*x);return;}
    if(x->state==Conn::Connecting){
      int err=0;socklen_t len=sizeof(err);if(getsockopt(x->fd,SOL_SOCKET,SO_ERROR,&err,&len)<0||err){fail.connect++;finish(*x,false,false);return;}
      send_bytes(*x);
    }else if(x->state==Conn::Writing&&(e.events&EPOLLOUT))send_bytes(*x);
    if(x->state==Conn::Reading&&(e.events&(EPOLLIN|EPOLLRDHUP|EPOLLHUP|EPOLLERR)))read_bytes(*x);
    if((e.events&(EPOLLERR|EPOLLHUP|EPOLLRDHUP))&&x->state!=Conn::Closed&&x->state!=Conn::Idle){
      fail.read++;finish(*x,false,false);
    }
  }
  void recycle(){for(auto x:retired)recycled.push_back(x);retired.clear();}
  void loop(){
    cpu_set_t set;CPU_ZERO(&set);CPU_SET(cpu,&set);if(sched_setaffinity(0,sizeof(set),&set)!=0)throw runtime_error("affinity");
    ep=epoll_create1(EPOLL_CLOEXEC);if(ep<0)throw runtime_error("epoll_create");
    for(int o=0;o<2;o++)for(int i=0;i<2048/nshards;i++)if(!initial(o))throw runtime_error("initial socket setup");
    c.ready.fetch_add(1);
    while(!c.start.load()&&!c.fatal.load())this_thread::sleep_for(milliseconds(1));
    if(c.fatal.load())return;
    uint64_t start=c.start.load(),gi=first_request(shard,nshards),pi=gi,sweep=start+NS/10;
    auto target=[&](const Scenario&s,uint64_t i){return i<s.data.size()?start+i*NS/s.rate:UINT64_MAX;};
    array<epoll_event,512> events;
    uint64_t next_tick=start;
    while(gi<c.get.data.size()||pi<c.post.data.size()||active){
      if(c.tick_ns){
        // Fixed dispatch/read cadence reduces per-arrival timer and poll overhead.
        // Planned timestamps remain unchanged; all dispatch lag and receive delay
        // are included in scheduled latency. This mode is separately calibrated.
        if(now_ns()<next_tick) this_thread::sleep_until(steady_clock::time_point(nanoseconds(next_tick)));
        for(int batch=0;batch<4;batch++){
          int n=epoll_wait(ep,events.data(),events.size(),0);
          if(n<0&&errno!=EINTR)throw runtime_error("cadence poll");
          for(int i=0;i<n;i++)event(events[i]);
          recycle();
          if(n<int(events.size()))break;
        }
      }
      uint64_t now=now_ns(),next;
      for(int batch=0;batch<256;batch++){
        auto g=target(c.get,gi),p=target(c.post,pi);next=min(g,p);if(next>now)break;
        if(g<=p){assign(c.get,gi,g,now);gi=next_request(gi,shard,nshards);}else{assign(c.post,pi,p,now);pi=next_request(pi,shard,nshards);}
        now=now_ns();
      }
      if(now>=sweep){
        for(auto& up:sockets){auto& x=*up;if(x.sample&&now>x.deadline){fail.timeout++;finish(x,false,false);}}
        sweep=now+NS/10;
      }
      next=min({target(c.get,gi),target(c.post,pi),sweep});
      if(gi>=c.get.data.size()&&pi>=c.post.data.size()&&!active)break;
      if(c.tick_ns){
        uint64_t current=now_ns();
        next_tick=target(c.get,gi)<=current||target(c.post,pi)<=current?current:
          start+((current-start)/c.tick_ns+1)*c.tick_ns;
        continue;
      }
      now=now_ns();uint64_t wait=next>now?min(next-now,NS/10):0;
      timespec tm{time_t(wait/NS),long(wait%NS)};
      int count=epoll_pwait2(ep,events.data(),events.size(),&tm,nullptr);
      if(count<0&&errno==ENOSYS)count=epoll_wait(ep,events.data(),events.size(),int((wait+999999)/1000000));
      if(count<0&&errno!=EINTR)throw runtime_error("epoll wait");
      for(int i=0;i<count;i++)event(events[i]);
      recycle();
    }
  }
};
static double quant(vector<uint64_t>& ordered,double p){if(ordered.empty())return 1e9;double z=(ordered.size()-1)*p;size_t i=size_t(z);double v=ordered[i];if(i+1<ordered.size())v+=(ordered[i+1]-v)*(z-i);return v/1000;}
int main(int argc,char**argv){
  try{
    if(argc==2&&string(argv[1])=="selftest"){
      const string u="https://bench.invalid/new/measure/1/2";
      const string b="{\"id\":1,\"code\":\"F1xture_\",\"originalUrl\":\""+u+"\",\"hitCount\":0}";
      if(!valid_creation(b,u)||valid_creation(b+" garbage",u)||valid_creation("{\"code\":\"F1xture_\",\"originalUrl\":\""+u+"\",}",u)||valid_creation(b,"https://bench.invalid/different"))return 2;
      array<int,600> visits{};
      int origins[2][2]{};
      for (int shard=0; shard<2; ++shard)
        for (uint64_t i=first_request(shard,2); i<visits.size(); i=next_request(i,shard,2)) {
          ++visits[i]; ++origins[shard][i%2];
        }
      if(!all_of(visits.begin(),visits.end(),[](int n){return n==1;}) ||
         origins[0][0]!=100 || origins[0][1]!=100 || origins[1][0]!=200 || origins[1][1]!=200) return 2;
      RedirectTemplate t; t.learn("abc00000001xyz",3);
      if(!t.matches("abc00000002xyz","00000002") || t.matches("abd00000002xyz","00000002") || t.matches("abc00000002xy!","00000002") || t.matches("abc00000002xyz","00000001") || t.matches("abc00000002","00000002")) return 2;
      cout<<"response parser tests passed\n";return 0;
    }
    if(argc==2&&string(argv[1])=="version"){cout<<"capacity-native-epoll 5 (private bridge only)\n";return 0;}
    if(argc<2||string(argv[1])!="run")throw runtime_error("Only run/version; calibration client");
    string out;for(int i=2;i+1<argc;i++)if(string(argv[i])=="--summary-export")out=argv[i+1];if(out.empty())throw runtime_error("summary export required");
    auto targets=env("TARGET");auto comma=targets.find(',');if(comma==string::npos||targets.find(',',comma+1)!=string::npos)throw runtime_error("two origins only");
    string a=targets.substr(0,comma),b=targets.substr(comma+1);if(a==b)throw runtime_error("distinct origins");
    string phase=env("BENCHMARK_PHASE");if(phase!="warmup"&&phase!="measure")throw runtime_error("phase");
    if(env("CAPACITY_LATENCY_CLOCK")!="scheduled")throw runtime_error("scheduled latency only");
    int sec=number("BENCHMARK_SECONDS",1,90),g=number("REDIRECT_RPS",1,115000),p=number("SHORTEN_RPS",1,5000);
    if(g+p>115000||p!=int(double(g+p)*.02+.5))throw runtime_error("fixed 98/2 synthetic traffic and safety cap");
    auto seed=number("BENCHMARK_SEED",0,UINT32_MAX);Context c(a,b,g,p,sec,seed,phase);
    if(getenv("GENERATOR_TICK_US")){
      auto tick=number("GENERATOR_TICK_US",0,200);if(tick!=0&&tick!=100&&tick!=200)throw runtime_error("tick must be 0, 100 or 200 microseconds");
      c.tick_ns=tick*1000;
    }
    cpu_set_t set;CPU_ZERO(&set);if(sched_getaffinity(0,sizeof(set),&set)!=0)throw runtime_error("affinity");
    vector<int> cpus;for(int i=0;i<CPU_SETSIZE;i++)if(CPU_ISSET(i,&set))cpus.push_back(i);if(cpus.empty()||cpus.size()>2)throw runtime_error("requires one or two dedicated client cores");
    vector<unique_ptr<Worker>> workers;vector<thread> threads;
    for(size_t i=0;i<cpus.size();i++){
      workers.push_back(make_unique<Worker>(c,i,cpus.size(),cpus[i]));
      auto* w=workers.back().get();threads.emplace_back([&c,w](){try{w->loop();}catch(const exception&e){cerr<<e.what()<<"\n";c.fatal.store(1);c.ready.fetch_add(1);}});
    }
    while(c.ready.load()<int(cpus.size())&&!c.fatal.load())this_thread::sleep_for(milliseconds(10));
    if(!c.fatal.load()){ofstream mark(out+".arrival-start");mark<<"ready\n";mark.close();c.start.store(now_ns()+NS/20);}
    else c.start.store(1);
    for(auto& t:threads)t.join();if(c.fatal.load())throw runtime_error("worker failed");
    Failure fail;size_t peak=0;
    for(auto&w:workers){fail.connect+=w->fail.connect;fail.write+=w->fail.write;fail.read+=w->fail.read;fail.framing+=w->fail.framing;fail.wrong+=w->fail.wrong;fail.timeout+=w->fail.timeout;fail.pool+=w->fail.pool;peak+=w->peak;}
    gzFile f=gzopen((out+".samples.tsv.gz").c_str(),"wb1");if(!f)throw runtime_error("sample file");
    gzbuffer(f,1<<20);gzputs(f,"endpoint\tindex\tschedule_lag_us\tlatency_us\tsuccess\tstarted\tlate\n");
    vector<uint64_t> lags;lags.reserve(c.get.data.size()+c.post.data.size());
    uint64_t dropped=0,late=0;bool pass=true;
    ofstream report(out);report<<setprecision(12)<<"{\"metrics\":{";bool first=true;
    for(auto*s:{&c.get,&c.post}){
      vector<uint64_t> times;times.reserve(s->data.size());uint64_t success=0;
      for(size_t i=0;i<s->data.size();i++){auto& x=s->data[i];lags.push_back(x.lag);if(x.started)times.push_back(x.lat);else dropped++;success+=x.good;late+=x.late;
        char line[128];int n=snprintf(line,sizeof(line),"%s\t%zu\t%llu\t%llu\t%s\t%s\t%s\n",s->name.c_str(),i,(unsigned long long)x.lag,(unsigned long long)x.lat,x.good?"true":"false",x.started?"true":"false",x.late?"true":"false");if(gzwrite(f,line,n)!=n)throw runtime_error("samples write");}
      sort(times.begin(),times.end());double q95=quant(times,.95),q99=quant(times,.99);
      if(!first)report<<",";first=false;string key="benchmark_"+s->name;
      report<<"\""<<key<<"_completed\":{\"count\":"<<times.size()<<"},\""<<key<<"_success\":{\"passes\":"<<success<<",\"fails\":"<<times.size()-success<<"},\""<<key<<"_latency_ms\":{\"p(95)\":"<<q95<<",\"p(99)\":"<<q99<<"}";
      pass=pass&&times.size()==s->data.size()&&double(success)>.99*double(times.size())&&(phase!="measure"||(q95<s->p95&&q99<s->p99));
    }
    if(gzclose(f)!=Z_OK)throw runtime_error("samples close");
    sort(lags.begin(),lags.end());double q99=quant(lags,.99),q999=quant(lags,.999);
    report<<",\"dropped_iterations\":{\"count\":"<<dropped<<"},\"generator_lag_ms\":{\"p(99)\":"<<q99<<",\"p(99.9)\":"<<q999<<",\"unscheduled\":"<<late<<",\"scheduled_latency\":true},\"generator_diagnostics\":{\"pool_exhausted\":"<<fail.pool<<",\"connect_failed\":"<<fail.connect<<",\"write_failed\":"<<fail.write<<",\"read_failed\":"<<fail.read<<",\"framing_failed\":"<<fail.framing<<",\"wrong_response\":"<<fail.wrong<<",\"timeout\":"<<fail.timeout<<",\"peak_connections\":"<<peak<<"}}}\n";
    report.close();cout<<"scheduler p99="<<q99<<"ms p99.9="<<q999<<"ms late="<<late<<" dropped="<<dropped<<" pool="<<fail.pool<<"\n";
    return pass&&q99<5&&q999<20&&late==0&&fail.pool==0?0:99;
  }catch(const exception&e){cerr<<e.what()<<"\n";return 2;}
}
