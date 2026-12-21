set -eu
node --check worker/index.js
mkdir -p dist/server dist/.openai dist/drizzle
cp .openai/hosting.json dist/.openai/
cp worker/index.js dist/server/
cp drizzle/*.sql dist/drizzle/
