# syntax=docker/dockerfile:1

# Kali Rolling is Debian-based and packages the assessment tools we rely on
# (nmap/ffuf/nuclei/sqlmap), so the toolset no longer depends on Strix's
# sandbox image. Override BASE_IMAGE to pin a digest or use another distro.
ARG BASE_IMAGE=kalilinux/kali-rolling:latest
FROM ${BASE_IMAGE}

ARG DEBIAN_FRONTEND=noninteractive

LABEL org.opencontainers.image.title="attackgraph-toolset" \
      org.opencontainers.image.description="AttackGraph sandbox tools and tool catalog" \
      org.opencontainers.image.base.name="kalilinux/kali-rolling:latest"

# Pinned so a rebuild always scans with the same template set.
ARG NUCLEI_TEMPLATES_VERSION=v10.5.2

USER root

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl wget jq git unzip \
      nmap libcap2-bin ffuf nuclei sqlmap \
      netcat-openbsd bind9-dnsutils whois openssl \
      python3 python3-pip \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --shell /bin/bash pentester \
 && mkdir -p /workspace /opt/attackgraph \
 && chown -R pentester:pentester /workspace /opt/attackgraph

# Download templates at build time so scanning works without network access to
# GitHub at runtime. The tarball is pinned; a failed download fails the build.
# Keep this before the COPY layers so catalog edits reuse the cached download.
RUN mkdir -p /opt/attackgraph/nuclei-templates \
 && curl -fsSL "https://codeload.github.com/projectdiscovery/nuclei-templates/tar.gz/refs/tags/${NUCLEI_TEMPLATES_VERSION}" \
    | tar -xz --strip-components=1 -C /opt/attackgraph/nuclei-templates \
 && test -n "$(find /opt/attackgraph/nuclei-templates -name '*.yaml' -print -quit)" \
 && chmod -R a+rX /opt/attackgraph/nuclei-templates

COPY --chown=pentester:pentester wordlists/ /opt/attackgraph/wordlists/
COPY --chown=pentester:pentester tools.json /opt/attackgraph/tools.json

# Task containers do not keep the image's bounding capabilities, so nmap needs
# explicit file capabilities for connect/SYN scans.
RUN setcap cap_net_raw,cap_net_bind_service=ep "$(readlink -f "$(command -v nmap)")"

USER pentester
WORKDIR /workspace

# The host supplies `sleep infinity` as the container command.
ENTRYPOINT []
