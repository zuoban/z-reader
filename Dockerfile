# Stage 1: Build Go backend
FROM --platform=$BUILDPLATFORM golang:1.26.12-alpine AS backend-builder

WORKDIR /app/backend

RUN apk add --no-cache ca-certificates

COPY backend/go.mod backend/go.sum ./
RUN go mod download

COPY backend/ ./
COPY docker/collect-licenses.sh /app/collect-licenses.sh
ARG TARGETOS
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH sh /app/collect-licenses.sh /app/licenses
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -tags go_json -ldflags="-w -s" -o /app/z-reader .

# Stage 2: Build Vite frontend
FROM --platform=$BUILDPLATFORM node:22-alpine AS frontend-builder

WORKDIR /app/frontend

COPY frontend/package.json frontend/package-lock.json* ./
RUN npm ci

COPY frontend/ ./
RUN npm run build && rm -rf dist/.vite

# Stage 3: Go runtime serving the API and static SPA
FROM alpine:3.23 AS final

LABEL maintainer="zuoban"
LABEL org.opencontainers.image.source="https://github.com/zuoban/z-reader"

# Install runtime dependencies
RUN apk add --no-cache ca-certificates curl tzdata su-exec && \
    addgroup -g 1000 -S zreader && \
    adduser -u 1000 -S -G zreader zreader && \
    mkdir -p /app/data /app/uploads && \
    chown zreader:zreader /app/data /app/uploads

COPY --from=backend-builder /app/licenses /app/licenses
COPY LICENSE docker/LICENSE-PDFium.txt /app/licenses/

# Copy backend binary
COPY --from=backend-builder /app/z-reader /app/z-reader
RUN machine="$(od -An -t x1 -j 18 -N 2 /app/z-reader | tr -d '[:space:]')" && \
    case "$(uname -m):$machine" in \
      x86_64:3e00|aarch64:b700) ;; \
      *) echo "Backend binary does not match image architecture" >&2; exit 1 ;; \
    esac

# Copy the static SPA served by Go.
COPY --from=frontend-builder /app/frontend/dist /app/frontend

COPY --chmod=755 docker/start.sh docker/healthcheck.sh /app/

WORKDIR /app

ENV APP_PORT=8080
ENV GIN_MODE=release
ENV UPLOAD_DIR=/app/uploads
ENV DB_PATH=/app/data/data.db
ENV RENDER_CACHE_DIR=/app/data/render-cache
ENV BACKUP_DIR=/app/data/backups
ENV TTS_CACHE_DIR=/app/data/tts-cache
ENV FRONTEND_DIR=/app/frontend

EXPOSE 8080

VOLUME ["/app/uploads", "/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["/app/healthcheck.sh"]

# Repair legacy volume ownership, then exec Go as zreader (1000:1000).
ENTRYPOINT ["/app/start.sh"]
CMD ["/app/z-reader"]
