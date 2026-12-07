FROM node:22-alpine

WORKDIR /app

# تثبيت أدوات البناء الأساسية في Alpine لو احتاجتها حزم Baileys
RUN apk add --no-cache python3 make g++ git

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 8080
CMD ["node", "server.js"]
