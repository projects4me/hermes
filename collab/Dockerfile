FROM node:18-alpine

WORKDIR /app

ENV COLLAB_PORT=1234

COPY package.json ./

# git is needed only to fetch the Deltos git dependency
RUN apk add --no-cache --virtual .git git && npm install --omit=dev && apk del .git

COPY . .

USER node

EXPOSE 1234

CMD ["node", "server.js"]
