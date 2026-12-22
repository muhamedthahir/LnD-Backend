#!/bin/bash
set -euo pipefail
PISTON_SSH_USER=$(/opt/elasticbeanstalk/bin/get-config environment -k PISTON_SSH_USER || true)
[[ "$PISTON_SSH_USER" == czcompiler ]] || exit 0
PISTON_SSH_HOST=$(/opt/elasticbeanstalk/bin/get-config environment -k PISTON_SSH_HOST)
PISTON_SSH_KEY=$(/opt/elasticbeanstalk/bin/get-config environment -k PISTON_SSH_KEY)
[[ "$PISTON_SSH_HOST" == 65.0.143.239 && "$PISTON_SSH_KEY" == /etc/campuszen-compiler/id_ed25519 ]]

# Use the instance role, never the application upload credentials.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
install -d -m 0750 -o root -g webapp /etc/campuszen-compiler
tmp=$(mktemp /etc/campuszen-compiler/.identity.XXXXXXXX)
trap 'rm -f "$tmp"' EXIT
aws ssm get-parameter --region ap-south-1 --name /campuszen/compiler/health-ssh \
  --with-decryption --query Parameter.Value --output text > "$tmp"
chown webapp:webapp "$tmp"
chmod 0400 "$tmp"
runuser -u webapp -- env PISTON_SSH_HOST="$PISTON_SSH_HOST" PISTON_SSH_USER="$PISTON_SSH_USER" PISTON_SSH_KEY="$tmp" node -e '
  const service = require("./services/DockerExecutionService");
  const args = service.buildSshArgs();
  const result = require("node:child_process").execFileSync("ssh", [...args, "runtimes"], {timeout: 15000});
  const runtimes = JSON.parse(result);
  if (!Array.isArray(runtimes) || !runtimes.some(item => item.language === "python")) process.exit(1);
  console.log("Compiler SSH verified with", runtimes.length, "runtimes");
'
mv -f "$tmp" "$PISTON_SSH_KEY"
