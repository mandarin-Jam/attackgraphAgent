# syntax=docker/dockerfile:1

ARG BASE_IMAGE=ghcr.io/usestrix/strix-sandbox:1.3.0
FROM ${BASE_IMAGE}

LABEL org.opencontainers.image.title="attackgraph-toolset" \
      org.opencontainers.image.description="AttackGraph sandbox tools and broker manifest" \
      org.opencontainers.image.base.name="ghcr.io/usestrix/strix-sandbox:1.3.0"

# Pinned so a rebuild always scans with the same template set.
ARG NUCLEI_TEMPLATES_VERSION=v10.5.2

USER root

# Download templates at build time so scanning works without network access to
# GitHub at runtime. The tarball is pinned; a failed download fails the build.
# Keep this before the COPY layers so wrapper edits reuse the cached download.
RUN mkdir -p /opt/attackgraph/nuclei-templates \
 && curl -fsSL "https://codeload.github.com/projectdiscovery/nuclei-templates/tar.gz/refs/tags/${NUCLEI_TEMPLATES_VERSION}" \
    | tar -xz --strip-components=1 -C /opt/attackgraph/nuclei-templates \
 && test -n "$(find /opt/attackgraph/nuclei-templates -name '*.yaml' -print -quit)" \
 && chmod -R a+rX /opt/attackgraph/nuclei-templates

COPY tools.json /opt/attackgraph/tools.json
COPY agtools/ /opt/attackgraph/agtools/
COPY wordlists/ /opt/attackgraph/wordlists/

# The base image gives nmap cap_net_admin, which the task containers do not
# have in their bounding set, so exec fails outright. Keep only the two
# capabilities needed for connect/SYN scans.
RUN setcap cap_net_raw,cap_net_bind_service=ep /usr/lib/nmap/nmap

RUN chmod 0644 /opt/attackgraph/tools.json \
 && chmod 0644 /opt/attackgraph/wordlists/*.txt \
 && chmod 0755 /opt/attackgraph/agtools/*.mjs \
 && node -e "JSON.parse(require('node:fs').readFileSync('/opt/attackgraph/tools.json', 'utf8'))"

USER pentester
WORKDIR /workspace

# Clear the strix entrypoint: the host supplies `sleep infinity` as the
# container command and does not want Caido or proxy environment injection.
ENTRYPOINT []
