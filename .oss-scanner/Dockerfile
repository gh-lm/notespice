# Build image for Anthropic's OSS Scanner.
FROM rust:1-slim-bookworm

ENV CARGO_TERM_COLOR=never \
    CARGO_NET_RETRY=5

RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config libssl-dev ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY . .

RUN cargo fetch --locked \
    && cargo build --release --locked \
    && cargo test --no-run --locked
