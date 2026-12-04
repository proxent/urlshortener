const SECURITY: [(&str,&str);12] = [
    ("content-security-policy","default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests"),
    ("cross-origin-opener-policy","same-origin"),("cross-origin-resource-policy","same-origin"),("origin-agent-cluster","?1"),("referrer-policy","no-referrer"),("strict-transport-security","max-age=31536000; includeSubDomains"),("x-content-type-options","nosniff"),("x-dns-prefetch-control","off"),("x-download-options","noopen"),("x-frame-options","SAMEORIGIN"),("x-permitted-cross-domain-policies","none"),("x-xss-protection","0")];
use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response, Router,
};
use std::sync::{atomic::{AtomicU64, Ordering::Relaxed}, Arc};
use tokio::signal::unix::{signal, SignalKind};

struct Fixture {
    redirects: Vec<HeaderMap>,
    headers: HeaderMap,
    reads: AtomicU64,
    writes: AtomicU64,
    bad: AtomicU64,
}
fn json(status: StatusCode, headers: &HeaderMap, body: String) -> Response {
    let mut r = Response::new(Body::from(body));
    *r.status_mut() = status;
    *r.headers_mut() = headers.clone();
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    r
}
async fn respond(State(f): State<Arc<Fixture>>, req: Request) -> Response {
    let path = req.uri().path();
    if req.method() == Method::GET && path == "/healthz" {
        return json(StatusCode::OK, &f.headers, r#"{"status":"ok"}"#.into());
    }
    if req.method() == Method::GET {
        if let Some(i) = path.strip_prefix("/r/").filter(|s| s.len()==8 && s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<usize>().ok()).and_then(|n| n.checked_sub(1)) {
            if let Some(headers) = f.redirects.get(i) {
                f.reads.fetch_add(1, Relaxed);
                let mut r = Response::new(Body::empty());
                *r.status_mut() = StatusCode::FOUND;
                *r.headers_mut() = headers.clone();
                return r;
            }
        }
    } else if req.method() == Method::POST && path == "/shorten" {
        if let Ok(bytes) = to_bytes(req.into_body(), 4096).await {
            if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                if let Some(url) = value.get("url").and_then(|v|v.as_str()).filter(|v|v.starts_with("https://bench.invalid/new/")) {
                    let id = f.writes.fetch_add(1, Relaxed) + 1;
                    return json(StatusCode::CREATED, &f.headers, serde_json::json!({
                        "id":id, "code":"F1xture_", "originalUrl":url, "hitCount":0, "createdAt":"2026-12-04T00:00:00.000Z"
                    }).to_string());
                }
            }
        }
    }
    f.bad.fetch_add(1, Relaxed);
    json(StatusCode::BAD_REQUEST, &f.headers, "{}".into())
}
#[tokio::main(flavor="multi_thread",worker_threads=1)]
async fn main() {
    let mut headers = HeaderMap::new();
    for &(name,value) in SECURITY.iter() { headers.insert(name, HeaderValue::from_static(value)); }
    let redirects = (1..=20_000).map(|n| {
        let mut h = headers.clone();
        h.insert(header::LOCATION, HeaderValue::from_str(&format!("https://bench.invalid/seed/{n:08}")).unwrap());
        h.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
        h
    }).collect();
    let state = Arc::new(Fixture { redirects, headers, reads:0.into(), writes:0.into(), bad:0.into() });
    if std::env::args().nth(1).as_deref() == Some("--selftest") {
        assert_eq!(state.redirects.len(), 20_000);
        println!("Axum calibration fixture ready");
        return;
    }
    let app = Router::new().fallback(respond).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind(("0.0.0.0",3000)).await.unwrap();
    let mut term = signal(SignalKind::terminate()).unwrap();
    axum::serve(listener,app).with_graceful_shutdown(async move { term.recv().await; }).await.unwrap();
    println!("FIXTURE_RESULT {}",serde_json::json!({"redirect":state.reads.load(Relaxed),"shorten":state.writes.load(Relaxed),"bad":state.bad.load(Relaxed)}));
}
