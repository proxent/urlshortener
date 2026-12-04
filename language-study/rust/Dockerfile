FROM rust:1-bookworm AS build
WORKDIR /build
COPY language-study/rust/Cargo.toml ./Cargo.toml
COPY language-study/rust/src ./src
RUN cargo generate-lockfile && cargo test --release --locked && cargo build --release --locked
FROM debian:bookworm-slim
WORKDIR /app
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /build/target/release/urlshortener-lab /app/url-shortener
COPY --from=build /build/Cargo.lock /app/build-info/Cargo.lock
COPY public /app/public
ENV NODE_ENV=production PORT=3000
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["/app/url-shortener"]
