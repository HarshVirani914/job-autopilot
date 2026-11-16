# Egress proxy: Squid with the allowlist baked in, so no host file is mounted.
# squid-openssl, not plain squid: peeking at the TLS SNI (ssl_bump) needs the OpenSSL build.
FROM debian:trixie-slim

RUN apt-get -o Acquire::Retries=3 update \
 && apt-get install -y --no-install-recommends squid-openssl openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY squid.conf /etc/squid/squid.conf
COPY allowlist.txt /etc/squid/allowlist.txt

# ssl-bump needs a certificate on the port even though this config only peeks at the
# ClientHello and splices or terminates; nothing is ever decrypted or signed with it.
RUN openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=job-autopilot-egress" \
      -keyout /etc/squid/bump.key -out /etc/squid/bump.crt 2>/dev/null \
 && chown proxy:proxy /etc/squid/bump.key && chmod 600 /etc/squid/bump.key \
 && squid -k parse -f /etc/squid/squid.conf

USER proxy
EXPOSE 3128
ENTRYPOINT ["squid", "-f", "/etc/squid/squid.conf", "-N"]
