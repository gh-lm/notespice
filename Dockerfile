# ---- Build stage: compile the release binary ----
FROM rust:1-slim-bookworm AS build
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*

COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release

FROM debian:bookworm-slim
WORKDIR /app

LABEL org.opencontainers.image.source="https://github.com/gh-lm/notespice"
LABEL org.opencontainers.image.url="https://notespice.org"
LABEL org.opencontainers.image.description="Notespice - self-hosted, database-less markdown notes"
LABEL org.opencontainers.image.licenses="GPL-3.0-only"

RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    curl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd -g 1000 notes && useradd -u 1000 -g notes -M -s /usr/sbin/nologin notes

COPY --from=build /app/target/release/notespice ./notespice
COPY static ./static

RUN mkdir -p /notes /data && chown -R notes:notes /app /notes /data
USER notes

ENV NOTES_DIR=/notes
ENV NOTES_DATA_DIR=/data
ENV NOTES_PORT=8080
EXPOSE 8080
VOLUME ["/notes", "/data"]

HEALTHCHECK --interval=120s --timeout=3s --start-period=5s --retries=3 \
    CMD curl -f "http://localhost:${NOTES_PORT}/" || exit 1

CMD ["./notespice"]
