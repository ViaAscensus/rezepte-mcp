FROM node:22-alpine
RUN apk add --no-cache git python3 py3-pip py3-pillow
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY server.js pocketbase.js repo.js scripts.js images.js github.js protokoll.js state.js nutrition.js ./
EXPOSE 3000
CMD ["node", "server.js"]
