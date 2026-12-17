FROM node:22-slim
WORKDIR /app
RUN npm init -y && npm install --no-audit --no-fund @aws-sdk/client-s3
COPY merge-container.mjs .
EXPOSE 8080
CMD ["node", "merge-container.mjs"]
