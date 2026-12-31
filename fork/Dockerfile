# Our build on top of the matching upstream release image. The compiled app
# (.next, dist), the API spec and our public/ files (Levac TV branding) change;
# node_modules come from upstream, which is why build.sh checks that our
# dependencies match UPSTREAM_TAG, apart from a newer Next.js (fork/NEXT). public/ is copied over upstream's, so a file
# only upstream's image has stays.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
ARG SOURCE_COMMIT
ENV COMMIT_TAG=${SOURCE_COMMIT}
USER root
RUN rm -rf /app/.next /app/dist
# A newer Next.js than upstream's image has, when fork/NEXT asks for one. The
# built pages find it by its versioned folder name in .pnpm, so that name is
# linked to the folder upstream's was in.
COPY --chown=node:node next-overlay /tmp/next-overlay
RUN set -e; if [ -f /tmp/next-overlay/VERSION ]; then \
    next=$(readlink -f /app/node_modules/next); \
    env=$(readlink -f "$next/../@next/env"); \
    test -f "$next/package.json"; test -f "$env/package.json"; \
    rm -rf "$next" "$env"; \
    mv /tmp/next-overlay/next "$next"; \
    mv /tmp/next-overlay/env "$env"; \
    dir=$(basename "$(dirname "$(dirname "$next")")"); \
    ln -s "$dir" "/app/node_modules/.pnpm/next@$(cat /tmp/next-overlay/VERSION)_${dir#next@*_}"; \
    cd /app; \
    test "$(node -p "require('next/package.json').version")" = "$(cat /tmp/next-overlay/VERSION)"; \
    test "$(node -p "require('$env/package.json').version")" = "$(cat /tmp/next-overlay/VERSION)"; \
  fi; rm -rf /tmp/next-overlay
COPY --chown=node:node .next /app/.next
# Every package the pages load from node_modules has to be in the image.
RUN missing=$(find /app/.next/node_modules -type l ! -exec test -e {} \; -print); \
  test -z "$missing" || { echo "missing packages: $missing" >&2; exit 1; }
COPY --chown=node:node dist /app/dist
COPY --chown=node:node seerr-api.yml /app/seerr-api.yml
COPY --chown=node:node public /app/public
RUN printf '{"commitTag":"%s"}\n' "${SOURCE_COMMIT}" > /app/committag.json \
  && chown node:node /app/committag.json
USER node
LABEL org.opencontainers.image.revision=${SOURCE_COMMIT} \
  org.opencontainers.image.source=https://github.com/JD2005L/seerr \
  com.centurylinklabs.watchtower.enable=false
