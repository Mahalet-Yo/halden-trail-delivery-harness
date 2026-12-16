# Sandbox image: linux/amd64, entrypoint serves the front door on $PORT.
# No credentials are baked in: models, budget, git remote and workdir come from SIMHOURS_* at run time.
FROM --platform=linux/amd64 node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY checks ./checks
ENV NODE_ENV=production PORT=8080 SIMHOURS_WORKDIR=/work
RUN mkdir -p /work && chown node:node /work
USER node
EXPOSE 8080
ENTRYPOINT ["node", "src/server.js"]
