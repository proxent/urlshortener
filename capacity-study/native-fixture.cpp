// Private synthetic fixture; never forwards a request or performs database writes.
#define _GNU_SOURCE
#include <algorithm>
#include <array>
#include <cerrno>
#include <charconv>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>
#include <arpa/inet.h>
#include <netinet/tcp.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unistd.h>
using namespace std;
static volatile sig_atomic_t stop=0;
static void quit(int){stop=1;}
static const string sec=
 "Content-Security-Policy: default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests\r\n"
 "Cross-Origin-Opener-Policy: same-origin\r\nCross-Origin-Resource-Policy: same-origin\r\nOrigin-Agent-Cluster: ?1\r\nReferrer-Policy: no-referrer\r\n"
 "Strict-Transport-Security: max-age=31536000; includeSubDomains\r\nX-Content-Type-Options: nosniff\r\nX-DNS-Prefetch-Control: off\r\n"
 "X-Download-Options: noopen\r\nX-Frame-Options: SAMEORIGIN\r\nX-Permitted-Cross-Domain-Policies: none\r\nX-XSS-Protection: 0\r\n"
 "Date: Fri, 04 Dec 2026 00:00:00 GMT\r\nConnection: keep-alive\r\n";
static string code_of(int n){char b[9];snprintf(b,sizeof(b),"%08d",n+1);return b;}
static bool ieq(string_view a,string_view b){if(a.size()!=b.size())return false;for(size_t i=0;i<a.size();i++){auto x=a[i],y=b[i];if(x>='A'&&x<='Z')x+=32;if(y>='A'&&y<='Z')y+=32;if(x!=y)return false;}return true;}
static string_view trim(string_view v){while(!v.empty()&&(v.front()==' '||v.front()=='\t'||v.front()=='\r'||v.front()=='\n'))v.remove_prefix(1);while(!v.empty()&&(v.back()==' '||v.back()=='\t'||v.back()=='\r'||v.back()=='\n'))v.remove_suffix(1);return v;}
static string response(string_view status,string_view body){return "HTTP/1.1 "+string(status)+"\r\n"+sec+"Content-Type: application/json; charset=utf-8\r\nContent-Length: "+to_string(body.size())+"\r\n\r\n"+string(body);}
struct Conn{int fd;array<char,8192> buf;size_t used=0,sent=0;string dynamic;string_view reply;bool writing=false;explicit Conn(int f):fd(f){}};
int main(){
 signal(SIGTERM,quit);signal(SIGINT,quit);
 int server=socket(AF_INET,SOCK_STREAM|SOCK_NONBLOCK|SOCK_CLOEXEC,0);if(server<0)return 2;
 int yes=1;setsockopt(server,SOL_SOCKET,SO_REUSEADDR,&yes,sizeof(yes));
 sockaddr_in a{};a.sin_family=AF_INET;a.sin_port=htons(3000);a.sin_addr.s_addr=htonl(INADDR_ANY);
 if(bind(server,(sockaddr*)&a,sizeof(a))||listen(server,4096)){perror("fixture bind");return 2;}
 int ep=epoll_create1(EPOLL_CLOEXEC);if(ep<0)return 2;
 auto ctl=[&](int fd,uint32_t mask,int op){epoll_event e{};e.events=mask|EPOLLRDHUP;e.data.fd=fd;return epoll_ctl(ep,op,fd,&e)==0;};
 if(!ctl(server,EPOLLIN,EPOLL_CTL_ADD))return 2;
 vector<string> redirects;redirects.reserve(20000);
 for(int n=0;n<20000;n++)redirects.push_back("HTTP/1.1 302 Found\r\n"+sec+"Location: https://bench.invalid/seed/"+code_of(n)+"\r\nContent-Length: 0\r\n\r\n");
 string health=response("200 OK","{\"status\":\"ok\"}"),bad=response("400 Bad Request","{}");
 unordered_map<int,unique_ptr<Conn>> clients;clients.reserve(8192);
 uint64_t rg=0,rp=0,errors=0;
 auto close_conn=[&](int fd){epoll_ctl(ep,EPOLL_CTL_DEL,fd,nullptr);close(fd);clients.erase(fd);};
 auto flush=[&](Conn& x){
   while(x.sent<x.reply.size()){
     auto n=send(x.fd,x.reply.data()+x.sent,x.reply.size()-x.sent,MSG_NOSIGNAL);
     if(n>0){x.sent+=n;continue;} if(n<0&&errno==EINTR)continue;
     if(n<0&&(errno==EAGAIN||errno==EWOULDBLOCK)){if(!x.writing){x.writing=true;ctl(x.fd,EPOLLOUT,EPOLL_CTL_MOD);}return true;}
     return false;
   }
   if(x.writing){x.writing=false;ctl(x.fd,EPOLLIN,EPOLL_CTL_MOD);}
   x.used=x.sent=0;x.reply={};x.dynamic.clear();return true;
 };
 auto request=[&](Conn& x){
   string_view data(x.buf.data(),x.used);auto end=data.find("\r\n\r\n");
   if(end==string_view::npos)return 0;
   auto first=data.find("\r\n");if(first==string_view::npos)return -1;
   string_view line=data.substr(0,first);size_t bodylen=0,h=first+2;
   while(h<end){
     auto e=data.find("\r\n",h);if(e==string_view::npos||e>end)return -1;
     auto kv=data.substr(h,e-h);auto colon=kv.find(':');if(colon==string_view::npos)return -1;
     if(ieq(kv.substr(0,colon),"Content-Length")){
       auto v=trim(kv.substr(colon+1));auto n=from_chars(v.data(),v.data()+v.size(),bodylen);
       if(n.ec!=errc()||n.ptr!=v.data()+v.size()||bodylen>4096)return -1;
     }
     h=e+2;
   }
   if(data.size()<end+4+bodylen)return 0;
   if(data.size()!=end+4+bodylen)return -1; // no pipeline in this fixture
   if(line=="GET /healthz HTTP/1.1")x.reply=health;
   else if(line.size()==24&&line.substr(0,7)=="GET /r/"&&line.substr(15)==" HTTP/1.1"){
     auto code=line.substr(7,8);int n=0;auto z=from_chars(code.data(),code.data()+8,n);
     if(z.ec==errc()&&z.ptr==code.data()+8&&n>=1&&n<=20000){rg++;x.reply=redirects[n-1];}else{errors++;x.reply=bad;}
   }else if(line=="POST /shorten HTTP/1.1"){
     auto body=data.substr(end+4,bodylen);constexpr string_view pref="{\"url\":\"https://bench.invalid/new/";
     if(body.rfind(pref,0)==0&&body.size()>pref.size()+2&&body.substr(body.size()-2)=="\"}"){
       auto url=body.substr(8,body.size()-10);
       if(url.find_first_of("\"\\\r\n")==string_view::npos){
         rp++;string b="{\"id\":\"fixture\",\"code\":\"F1xture_\",\"originalUrl\":\""+string(url)+"\",\"hitCount\":0,\"createdAt\":\"2026-12-04T00:00:00.000Z\"}";
         x.dynamic=response("201 Created",b);x.reply=x.dynamic;
       }else{errors++;x.reply=bad;}
     }else{errors++;x.reply=bad;}
   }else{errors++;x.reply=bad;}
   return 1;
 };
 cerr<<"fixture ready\n";
 array<epoll_event,512> events;
 while(!stop){
   int n=epoll_wait(ep,events.data(),events.size(),100);
   if(n<0){if(errno==EINTR)continue;return 2;}
   for(int i=0;i<n;i++){
     auto fd=events[i].data.fd;auto flags=events[i].events;
     if(fd==server){
       while(true){int c=accept4(server,nullptr,nullptr,SOCK_NONBLOCK|SOCK_CLOEXEC);if(c<0){if(errno==EINTR)continue;break;}
         setsockopt(c,IPPROTO_TCP,TCP_NODELAY,&yes,sizeof(yes));clients[c]=make_unique<Conn>(c);if(!ctl(c,EPOLLIN,EPOLL_CTL_ADD)){close_conn(c);}
       }
       continue;
     }
     auto it=clients.find(fd);if(it==clients.end())continue;auto& x=*it->second;
     if(x.writing&&flags&EPOLLOUT){if(!flush(x)){close_conn(fd);continue;}}
     if(!x.writing&&flags&EPOLLIN){
       bool alive=true;
       while(x.reply.empty()){
         if(x.used==x.buf.size()){alive=false;break;}
         auto z=recv(fd,x.buf.data()+x.used,x.buf.size()-x.used,0);
         if(z>0){x.used+=z;auto p=request(x);if(p<0){alive=false;break;}if(p>0){alive=flush(x);break;}continue;}
         if(z<0&&errno==EINTR)continue;
         if(z<0&&(errno==EAGAIN||errno==EWOULDBLOCK))break;
         alive=false;break;
       }
       if(!alive){close_conn(fd);continue;}
     }
     if(flags&(EPOLLERR|EPOLLHUP|EPOLLRDHUP))close_conn(fd);
   }
 }
 cout<<"FIXTURE_RESULT {\"redirect\":"<<rg<<",\"shorten\":"<<rp<<",\"bad\":"<<errors<<"}\n";
 for(auto&[fd,x]:clients)close(fd);close(server);close(ep);return 0;
}
