FROM golang@sha256:f6751d823c26342f9506c03797d2527668d095b0a15f1862cddb4d927a7a4ced AS build
WORKDIR /build
COPY language-study/go/go.mod language-study/go/main.go language-study/go/main_test.go ./
RUN go mod tidy && gofmt -w *.go && go test ./... && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /url-shortener .
FROM debian:bookworm-slim
WORKDIR /app
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /url-shortener /app/url-shortener
COPY --from=build /build/go.mod /build/go.sum /app/build-info/
COPY public /app/public
ENV NODE_ENV=production PORT=3000
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["/app/url-shortener"]
