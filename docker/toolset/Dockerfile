#
# 官方源版本：
#  - apt 使用 Kali 官方源（不做镜像替换）
#  - Nuclei 模板下载走 GitHub 加速代理（如后续启用）
#  - pip 镜像已预留（如需 pip install 时使用）
#
# 可覆盖参数：BASE_IMAGE / GH_PROXY / PIP_INDEX
#

ARG BASE_IMAGE=kalilinux/kali-rolling:latest
FROM ${BASE_IMAGE}

# 在 FROM 之后重新声明 ARG，使其在当前构建阶段内生效，供后续 LABEL 使用
ARG BASE_IMAGE

ARG DEBIAN_FRONTEND=noninteractive

# GitHub 加速前缀，常见如 https://gh-proxy.com/ ；置空则直连 GitHub
ARG GH_PROXY=https://gh-proxy.com/

# PyPI 镜像（本文件当前未 pip install，留作后续使用）
ARG PIP_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple

LABEL org.opencontainers.image.title="attackgraph-tools" \
      org.opencontainers.image.description="AttackGraph sandbox tools and tool catalog (official source)" \
      org.opencontainers.image.base.name="${BASE_IMAGE}"

# Pinned so a rebuild always scans with the same template set.
ARG NUCLEI_TEMPLATES_VERSION=v10.5.2

USER root

# 1) 使用镜像自带的 Kali 官方源，直接 update + install，最后清理 apt 缓存
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl wget jq git unzip nmap libcap2-bin ffuf nuclei \
        sqlmap netcat-openbsd bind9-dnsutils whois openssl python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

# pip 全局镜像（后续若 pip install 会自动走国内源）
RUN python3 -m pip config set global.index-url "${PIP_INDEX}" || true

RUN useradd --create-home --shell /bin/bash pentester \
 && mkdir -p /workspace /opt/attackgraph \
 && chown -R pentester:pentester /workspace /opt/attackgraph

COPY --chown=pentester:pentester wordlists/ /opt/attackgraph/wordlists/
COPY --chown=pentester:pentester tools.json /opt/attackgraph/tools.json

# 赋予 nmap 底层网络探测权限（依赖上面已安装的 libcap2-bin）
RUN setcap cap_net_raw,cap_net_bind_service=ep "$(readlink -f "$(command -v nmap)")"

USER pentester
WORKDIR /workspace

# The host supplies `sleep infinity` as the container command.
ENTRYPOINT []