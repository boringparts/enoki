ARG TARGETARCH
FROM ghcr.io/tailscale/tailscale:v1.90.6@sha256:8eb8b450a85856807e8a216c4697333e15f8701cb6d344bed851bf6aa6a9605c AS tailscale
FROM ghcr.io/juanfont/headscale:0.27.1@sha256:cd37b30018575fd62f18419138d4e526bcf894e1d4e1aa1b08699cec1891ac23 AS headscale

FROM coredns/coredns:1.12.4@sha256:986f04c2e15e147d00bdd51e8c51bcef3644b13ff806be7d2ff1b261d6dfbae1 AS coredns

FROM quay.io/almalinuxorg/9-init@sha256:6de7473609dba81c4d4dd93e47deebb7fbb0fa2c5bc79f965b024b67ad8ec5b9 AS systemd
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
COPY --from=headscale /ko-app/headscale /usr/local/bin/
COPY --from=coredns /coredns /usr/local/bin/coredns
ENV container=docker TS_NO_LOGS_NO_SUPPORT=true
RUN mkdir -p /etc/headscale /var/lib/headscale && truncate -s 0 /etc/machine-id \
    && systemctl disable dnf-makecache.timer
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]

FROM busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec AS unpack
FROM unpack AS archive-amd64
ADD --checksum=sha256:7567e55ec5b6b834b2a0f27215bd6679c86fd3505c8a48398216626b586e3164 https://downloads.openwrt.org/releases/24.10.3/targets/x86/64/openwrt-24.10.3-x86-64-rootfs.tar.gz /openwrt.tar.gz
FROM unpack AS archive-arm64
ADD --checksum=sha256:50e01900be2d0bd990818eb6b04be5b9a494e47f98b042e199b3eff1f6f3d472 https://downloads.openwrt.org/releases/24.10.3/targets/armsr/armv8/openwrt-24.10.3-armsr-armv8-rootfs.tar.gz /openwrt.tar.gz
FROM archive-${TARGETARCH} AS rootfs
RUN mkdir /rootfs && tar xzf /openwrt.tar.gz -C /rootfs

FROM scratch AS openwrt
COPY --from=rootfs /rootfs/ /
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/bin/
# The scenario attaches its own network interfaces. Keep the native service
# boot sequence, with only the local log daemon enabled on the base image.
RUN find /etc/rc.d -type l ! -name S12log ! -name K89log -exec rm '{}' ';' && sed -i '/askfirst/d' /etc/inittab \
    && mkdir -p /tmp/run /tmp/lock /tmp/state /tmp/.uci /tmp/log \
    && ln -s /var/run /run \
    && printf "config system\n\toption log_size '128'\n" > /etc/config/system
ENV container=docker TS_NO_LOGS_NO_SUPPORT=true
CMD ["/sbin/procd", "-S"]

FROM tailscale AS unraid
ENV TS_NO_LOGS_NO_SUPPORT=true
COPY --chmod=755 unraid-boot.sh /sbin/unraid-boot
RUN mkdir -p /boot/config && printf '#!/bin/sh\n' > /boot/config/go \
    && printf '::sysinit:/bin/sh /boot/config/go\n' > /etc/inittab \
    && printf 'version="lab"\n' > /etc/unraid-version
CMD ["/sbin/unraid-boot"]
