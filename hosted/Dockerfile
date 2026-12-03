# The cloud companion's base image: stock node:22-bookworm-slim with the OS
# packages the bootstrap would otherwise apt-get already installed.
#
# A cloud machine's root disk starts from the image on every cold boot, so on
# the stock image every cold boot ran apt-get again before the companion
# could start. With this image boot.sh finds /etc/cma-baked and skips the
# package step entirely. The companion, the coding CLI, the logins and HOME
# all live on the machine's volume (/data), not here — nothing per-user or
# secret belongs in this image.
#
# The package list must match CloudCompanions::Config::SYSTEM_PACKAGES
# (test/services/cloud_companions/provisioner_test.rb checks it does).
# Build, push and switch over: docs/internal/cloud-companions.md, "The baked
# image". The machines' init command comes from their Fly config, so there
# is no CMD here.
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates procps bsdutils unzip xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && touch /etc/cma-baked
