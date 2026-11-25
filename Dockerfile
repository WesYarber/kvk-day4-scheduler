FROM python:3.12-slim

WORKDIR /app

# tzdata: lets zoneinfo resolve player timezones for local-time lines in emails.
# pip: python:3.12-slim ships 25.0.1, which carries 12 published advisories.
#
# BOTH CARRY A VERSION ON PURPOSE. Docker caches a RUN on the bytes of the
# layers above it, and the only thing above this one is WORKDIR — so this layer
# never re-executes on an ordinary rebuild. Named with no version there is then
# nothing anybody could edit that WOULD re-run it: the image stays on whatever
# pip published the day the layer was first built, and the repo does not record
# which day that was. A version is bytes that change when you want a new one.
#
# To bump either: change the number here and run ./deploy.sh, which reads these
# pins back out of the rebuilt container (dockerfile_pins.py) and fails if a
# cache hit left the old version in place.
RUN pip install --no-cache-dir --upgrade pip==26.2.1 tzdata==2026.4

COPY server.py .
COPY yarber_auth.py .
COPY combat_day_answers.csv .
COPY app.js .
# Shared by app.js and submit.js. Only the DATA is bind-mounted, so every source
# file has to be listed here — a missing one 404s and takes both pages down.
COPY landing.js .
COPY scheduling.js .
# The player-facing pages are translated into 14 languages. translations.js
# carries every catalog inline (no per-language fetch to 404), i18n.js picks
# the language and i18n-dom.js puts it on the page.
COPY translations.js .
COPY i18n.js .
COPY i18n-dom.js .
COPY avatars.js .
COPY index.html .
COPY styles.css .
COPY submit.css .
COPY submit.html .
COPY submit.js .
# The shared sign-in menu, vendored from yarber-shared (see vendor/sync.sh).
COPY vendor/yarber/ ./vendor/yarber/
# Outfit, vendored from Google Fonts by site-wide-tools'
# deploy/vendor-google-fonts.py --site kvk, so fonts.googleapis.com and
# fonts.gstatic.com could leave this host's CSP. The directory carries the
# upstream version: an upgrade is a NEW directory and a NEW line here, never
# an edit inside this one, because server.py serves these immutable for a year.
COPY vendor/outfit-v15/ ./vendor/outfit-v15/

# submissions.json and players_cache.json are mounted as volumes at runtime
# avatars/ directory is also a volume

EXPOSE 8090

CMD ["python3", "server.py", "8090"]
