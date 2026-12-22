FROM node:26-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY bin ./bin
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "./bin/hookvault.ts", "start", "--config", "/data/hookvault.json", "--db", "/data/hookvault.db", "--port", "8787", "--host", "0.0.0.0"]
