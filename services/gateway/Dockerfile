FROM oven/bun:1-alpine AS build
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile
COPY src ./src
COPY tests ./tests
RUN bun run typecheck

FROM oven/bun:1-alpine AS runtime
RUN addgroup -S -g 10001 gateway \
 && adduser -S -D -u 10001 -G gateway gateway \
 && mkdir /data \
 && chown 10001:10001 /data
WORKDIR /app
COPY package.json ./
COPY --from=build /app/src ./src
ENV DANACO_API_GATEWAY_HOST=0.0.0.0 \
    DANACO_API_GATEWAY_PORT=8080 \
    DANACO_API_GATEWAY_DATABASE_URL=sqlite:/data/gateway.sqlite
USER 10001:10001
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["bun", "src/main.ts", "healthcheck"]
ENTRYPOINT ["bun", "src/main.ts"]
CMD ["serve"]
