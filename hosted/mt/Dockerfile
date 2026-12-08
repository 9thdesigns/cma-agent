# The MetaTrader cloud machine's base image: the cloud companion's baked
# image (agent/hosted/Dockerfile) plus what a Windows MT4 terminal needs to
# run on Linux with no screen — Wine (64 and 32 bit; terminal.exe and
# metaeditor.exe are 32-bit programs), a virtual display, and fonts.
#
# UNVERIFIED: no real MT4 terminal has run on this image yet. The spike in
# docs/mt4-spikes.md has not been run (no route to MetaQuotes' download host
# from the build session), so the Wine package set below is the standard one
# for MT4 and nothing more than that. This image has not been built or
# pushed either. Run the spike on a machine made from it before switching
# the `wine` driver on for any account.
#
# The mock driver (CMA_MT_DRIVER=mock) needs none of this: it is plain Node
# and runs on the stock image, which is why the `metatrader` profile works
# before this image exists.
#
# MT4 itself is NOT in the image. It installs onto the machine's volume
# (/data) through the companion's mt.install command, with the broker
# login, the EAs and every plan file — nothing per-user or secret belongs
# here, the same rule as the companion's image.
#
# The first package list must match CloudCompanions::Config::SYSTEM_PACKAGES
# and the second CloudCompanions::Config::METATRADER_PACKAGES
# (test/services/cloud_companions/metatrader_profile_test.rb checks both).
# /etc/cma-baked tells boot.sh the companion's packages are present, so a
# cold boot skips apt-get. Build and push as "The baked image" in
# docs/internal/cloud-companions.md describes, from this directory, then set
# FLY_COMPANION_PROFILE_METATRADER_IMAGE to the pushed name. The machines'
# init command comes from their Fly config, so there is no CMD here.
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates procps bsdutils unzip xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && touch /etc/cma-baked

# wine32 only exists for i386, so that architecture is added first.
RUN dpkg --add-architecture i386 \
 && apt-get update \
 && apt-get install -y --no-install-recommends wine wine64 wine32:i386 xvfb xauth cabextract fonts-liberation fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*
