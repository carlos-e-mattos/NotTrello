FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 NOTTRELLO_DATA=/data NODE_NO_WARNINGS=1
COPY package.json server.js ./
COPY db ./db
COPY scripts ./scripts
COPY seed ./seed
COPY public ./public
EXPOSE 8080
CMD ["node", "server.js"]
