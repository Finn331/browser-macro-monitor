FROM mcr.microsoft.com/playwright:v1.58.2-jammy

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public
COPY config ./config
COPY docs ./docs
COPY README.md ./

RUN mkdir -p /app/output/playwright/reports /app/output/playwright/screenshots /app/output/playwright/live

ENV NODE_ENV=production
ENV PORT=3001
ENV HOST=0.0.0.0

EXPOSE 3001

CMD ["npm", "run", "dashboard"]
