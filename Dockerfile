FROM node:18-alpine

WORKDIR /app

# Test tooling: `npm test` (test:collab) installs collab's Deltos git dependency inside the container.
# The checkout is mounted at /app and its .git file points to a host path, so git must not look above /app
# (test:collab runs the install from /app/collab for that reason).
RUN apk add --no-cache git
ENV GIT_CEILING_DIRECTORIES=/app

COPY package*.json ./

RUN npm install

COPY . .

EXPOSE 9000

CMD ["npm", "start"]