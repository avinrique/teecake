#!/usr/bin/env bash
# Publish the current code to an Amazon Linux 2023 server that is already set up.
# Never touches the live dishes and photos in /var/lib/teecake/data.
# Usage: TEECAKE_HOST=ec2-user@1.2.3.4 TEECAKE_KEY=/path/key.pem deploy/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${TEECAKE_HOST:?}" "${TEECAKE_KEY:?}"
npm run lint
npm run build
COPYFILE_DISABLE=1 tar --no-xattrs -czf - package.json package-lock.json server.ts image-storage.ts mongo-storage.ts tsconfig.json dist src public index.html vite.config.ts |
ssh -i "$TEECAKE_KEY" -o IdentitiesOnly=yes "$TEECAKE_HOST" '
  set -e
  sudo rm -rf /opt/teecake/next; sudo mkdir -p /opt/teecake/next
  sudo tar --no-same-owner -xzf - -C /opt/teecake/next
  cd /opt/teecake/next
  sudo npm ci --omit=dev --no-audit --no-fund
  sudo rm -rf /opt/teecake/previous
  [ ! -d /opt/teecake/app ] || sudo mv /opt/teecake/app /opt/teecake/previous
  sudo mv /opt/teecake/next /opt/teecake/app
  sudo systemctl restart teecake
  for i in $(seq 20); do curl -fs -o /dev/null http://127.0.0.1:3000/ && echo "Live." && exit 0; sleep 1; done
  echo "The new version did not start. See: sudo journalctl -u teecake"
  exit 1
'
