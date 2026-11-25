# KvK Day 4 Scheduler

A web tool for scheduling a Kingshot alliance's **KvK Day 4, Combat Day**, the
day each player gets a 30-minute window to train troops. Players submit their
own availability and speedup budget. Organizers then build a 24-hour UTC
schedule from those submissions. When the times have been emailed out, the site
switches into a confirmation mode where each player confirms or declines their
slot.

![The organizer's schedule builder](docs/schedule-builder.png)

## What it does

- **Player portal** (`/submit.html`): a player enters their Player ID, which is
  checked against the game to confirm it belongs to your kingdom. They then mark
  the hours they can be online and give their training and general speedups.
- **Organizer dashboard** (`/`): a Gantt chart of every player's availability
  in 30-minute slots, with:
  - assignment by drag and drop, and conflict detection
  - coverage statistics and a points calculator
  - **Auto Schedule**, which fills the slots most-constrained player first and
    can keep a *free appointment window* (18:00–24:00 UTC by default) open for
    walk-ups
  - undo and redo, a revision history, and CSV and JSON export
- **Confirmation round**: an organizer emails each player their time. A player
  who then opens the site sees their own slot (or is asked for their Player ID)
  and confirms or declines it there.
- **14 languages** on every page a player sees. The language is picked from the
  device, with the visitor's country as a fallback, and a switcher sits in the
  header. The organizer-only controls are in English.

<img src="docs/phone-spanish.png" alt="The dashboard on a phone, in Spanish" width="320">

## How it is built

- **Backend:** `server.py` uses only Python's standard library (`http.server`).
  It has no dependencies apart from `tzdata` in the container.
- **Frontend:** vanilla JavaScript with no build step. The scheduling logic is
  in `scheduling.js` and is unit-tested on its own.
- **Data:** plain JSON files in `submissions.json`, `players_cache.json` and
  `data/`. Back up those files and you have backed up the whole deployment.
- **Static file allowlist:** the server only hands out the files the pages
  actually load, so a request for the source code or a data file returns 404.

## Running it

With Docker:

```bash
cp docker-compose.example.yml docker-compose.yml
echo '[]' > submissions.json && echo '{}' > players_cache.json && mkdir -p avatars data
docker compose up -d --build
# http://localhost:8090
```

Without Docker, for development (this uses seeded fake players and never touches real data):

```bash
./devserver.sh          # http://<host>:8542
```

### Configuration

Everything is set through environment variables. All of them are optional.

| Variable | What it does |
| --- | --- |
| `PUBLIC_BASE_URL` | The address players use. Confirm links in emails are built from it. |
| `KINGDOM_ID` | Your kingdom. Player IDs are verified against it. |
| `VIEWER_PASSWORD` | Puts a password on the organizer dashboard. Empty means no password. |
| `ADMIN_EMAILS` | Comma-separated emails of organizers who can edit once signed in. |
| `YARBER_ID_ISSUER`, `YARBER_ID_CLIENT_ID`, `YARBER_ID_CLIENT_SECRET` | The OIDC sign-in for organizers. Without a client secret, sign-in is turned off. |
| `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Gmail SMTP, using an App Password, for sending the confirmation emails. |
| `REDEEMER_URL` | Optional: a gift-code redeemer service that new players are signed up to. |

## Tests

```bash
python3 -m unittest discover -p 'test_*.py'   # server, auth, confirm round, allowlist
bun test ./*.test.js                          # scheduling core, i18n, page logic
```

`mutation_sweep.py` checks whether the tests have teeth. It deletes or flips
each important decision in the code one at a time and confirms a test fails
for every mutation.

## License

[AGPL-3.0](LICENSE).
