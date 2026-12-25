#!/usr/bin/env bash
# Set the second admin login on the live server. Asks for the password; never stores it here.
# Usage: TEECAKE_HOST=ec2-user@1.2.3.4 TEECAKE_KEY=/path/key.pem deploy/set-admin.sh
set -euo pipefail
: "${TEECAKE_HOST:?}" "${TEECAKE_KEY:?}"
read -rp "Admin email: " email
[[ "$email" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || { echo "That is not a valid email."; exit 1; }
read -rsp "Password (12 or more characters, hidden): " password; echo
read -rsp "Same password again: " again; echo
[ "$password" = "$again" ] || { echo "The passwords do not match."; exit 1; }
[ "${#password}" -ge 12 ] || { echo "Use at least 12 characters."; exit 1; }
case "$password" in *"'"*|*"\\"*) echo "Please avoid ' and \\ in the password."; exit 1;; esac

# Sent over stdin so the password never appears in a process list.
printf '%s\n%s\n' "$email" "$password" |
ssh -i "$TEECAKE_KEY" -o IdentitiesOnly=yes "$TEECAKE_HOST" '
  set -eu
  IFS= read -r email; IFS= read -r password
  env=/etc/teecake.env
  sudo grep -q "^ADMIN_1_EMAIL=." $env && sudo grep -q "^ADMIN_1_PASSWORD=." $env || { echo "The first admin is missing in $env. Nothing was changed."; exit 1; }
  if sudo grep -i "^ADMIN_1_EMAIL=" $env | grep -qiF "$email"; then echo "That email is already the first admin. Nothing was changed."; exit 1; fi
  sudo cp -p $env $env.bak
  kept=$(sudo grep -v "^ADMIN_2_" $env)
  printf "%s\nADMIN_2_EMAIL=%s\nADMIN_2_PASSWORD=\047%s\047\n" "$kept" "$email" "$password" | sudo tee $env >/dev/null
  sudo systemctl restart teecake
  for i in $(seq 20); do curl -fs -o /dev/null http://127.0.0.1:3000/ && echo "Done. Sign in at https://teecakecreations.com/login" && exit 0; sleep 1; done
  echo "The site did not restart. The previous settings are in $env.bak"
  exit 1
'
