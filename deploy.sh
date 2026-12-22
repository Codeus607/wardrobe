#!/usr/bin/env bash
# Deploy the web app to wardrobe.simonsmind.com. Needs the `simonsmind` SSH alias.
# The login password is shared with the fitness app (AUTH_FILE in config.php).
# On the first deploy it writes config.php with a fresh WORKER_TOKEN: put that token in the
# worker's .env on the home server (see README).
set -euo pipefail
cd "$(dirname "$0")"
HOST=simonsmind
WEB=domains/simonsmind.com/public_html/wardrobe
DATA=wardrobe-data
AUTH=fitness-data/auth.json
TZ_NAME=$(timedatectl show -p Timezone --value)

ssh "$HOST" "mkdir -p $WEB $DATA && chmod 700 $DATA && \
  [ -f $WEB/config.php ] || { umask 077; echo '<?php define(\"DATA_DIR\", \"'\$HOME/$DATA'\"); define(\"AUTH_FILE\", \"'\$HOME/$AUTH'\"); define(\"TIMEZONE\", \"$TZ_NAME\"); define(\"WORKER_TOKEN\", \"'\$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')'\");' > $WEB/config.php; chmod 644 $WEB/config.php; echo 'wrote config.php with a new WORKER_TOKEN'; }"
# bump the service-worker cache so phones pick up the new version
V=$(date +%s)
sed -i "s/const CACHE = 'wardrobe-[^']*'/const CACHE = 'wardrobe-$V'/" public/sw.js
# versioned URLs: a new deploy can never be hidden behind a cached app.js / style.css
sed -i -E "s/(app\.js|style\.css)(\?v=[0-9]+)?\"/\1?v=$V\"/g" public/index.html
rsync -a --delete --exclude config.php public/ "$HOST:$WEB/"
echo "Deployed to https://wardrobe.simonsmind.com"
