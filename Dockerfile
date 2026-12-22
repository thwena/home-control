FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json server.mjs devices.mjs http-client.mjs home-assistant.mjs home-display.mjs mealie.mjs room-editor.mjs config.example.json ./
COPY --chown=node:node public ./public
USER node
ENV HOST=0.0.0.0 PORT=8080 HOME_CONTROL_DEVICE_DB=/data/devices.sqlite
EXPOSE 8080
CMD ["node", "server.mjs"]
