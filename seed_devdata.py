"""Seed throwaway planner data for devserver.sh.

Invented players, invented IDs, no email addresses that go anywhere. The point is
a board in the one state production is almost never in when you need to look at
it: schedule finalized, times emailed (`notifiedAt` set), assignments in place —
which is the only state where the confirm-your-time landing does anything.

    python3 seed_devdata.py

It overwrites submissions.json and data/ in the current directory — the very
files the live deployment keeps real player data in, under exactly those names.
So the guard is not "does this look like a checkout" (the live path is a git repo
too, and 12 real submissions would go with it); it is "is every submission
already here one I wrote". Real data is never seed data, so a live directory
fails that check on the first player. --force is the deliberate override.
"""

import json
import os
import sys
import time

# Every seeded player ID starts with this. Real Kingshot IDs do not.
DEV_ID_PREFIX = "9000000"
LIVE_PATH = os.environ.get("KVK_LIVE_PATH", "/srv/kvk_day4_planner")

# Slot numbering matches server.slot_to_utc_str: 48 half-hour slots from 00:00 UTC.
PLAYERS = [
    # (player id, name, alliance, TC, speedup days, general days, timezone,
    #  availability, assigned slot, confirmation status)
    ("900000001", "NightOwl", "GBM", "TG5", 31, 40, "America/Chicago",
     [(0, 6), (20, 24)], 4, None),
    ("900000002", "DawnPatrol", "BFF", "TG4", 22, 18, "Europe/London",
     [(5, 12)], 12, "confirmed"),
    ("900000003", "MidwatchMara", "TSR", "TG3", 14, 9, "Asia/Manila",
     [(9, 17)], 22, "unavailable"),
    ("900000004", "TopOfTheDay", "KNR", "TG5", 40, 55, "UTC",
     [(0, 3), (12, 18)], 0, None),
    ("900000005", "LateShift", "GBM", "TG2", 8, 4, "Australia/Sydney",
     [(6, 14)], 30, None),
    # Submitted, never scheduled: the "slots filled up" wording is for them.
    ("900000006", "Unlucky", "BFF", "TG1", 2, 1, "America/New_York",
     [(18, 22)], None, None),
]

NOW = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def refuse_reason():
    """Why this directory must not be seeded, or None if it is safe."""
    if os.path.realpath(os.getcwd()) == os.path.realpath(LIVE_PATH):
        return "this is the live deployment at " + LIVE_PATH

    if not os.path.exists('submissions.json'):
        return None
    try:
        with open('submissions.json', encoding='utf-8') as f:
            existing = json.load(f)
    except Exception:
        # Unreadable is not provably seed data, so it is treated as real.
        return "submissions.json is here and could not be read"
    real = [pid for pid in existing if not str(pid).startswith(DEV_ID_PREFIX)]
    if real:
        return ("submissions.json holds %d submission(s) this script did not "
                "write (e.g. %s)" % (len(real), real[0]))
    return None


def main():
    force = '--force' in sys.argv[1:]
    reason = refuse_reason()
    if reason and not force:
        print("refusing to seed: %s\nPass --force only if you are certain."
              % reason, file=sys.stderr)
        return 1

    submissions, assignments, confirmations = {}, {}, {}

    for (pid, name, alliance, tc, days, gen, tz, avail, slot, status) in PLAYERS:
        submissions[pid] = {
            "playerId": pid,
            "name": name,
            "alliance": alliance,
            "tcLevel": tc,
            "speedupDays": days,
            "generalSpeedupDays": gen,
            "email": "",
            "joinRedeemer": False,
            "timeZone": tz,
            "intervals": [
                {"start": s, "end": e, "raw": "%02d:00-%02d:00" % (s, e)}
                for (s, e) in avail
            ],
        }
        if slot is None:
            continue
        assignments[name] = slot
        rec = {"token": "dev-token-" + pid, "status": status or "pending",
               "name": name, "email": "", "timeZone": tz,
               "emailedAt": NOW, "emailedSlot": slot}
        if status:
            rec["slot"] = slot
            rec["updatedAt"] = NOW
        confirmations[pid] = rec

    # --clobbered reproduces the state the live board was actually found in on
    # 2026-08-12: times emailed, then an organizer moved a slot, and the save
    # rebuilt global_schedule.json without notifiedAt. The emails are still in
    # confirmations.json, so this is the shape the self-repair has to recognize.
    schedule = {"assignments": assignments, "lastUpdated": NOW,
                "updatedBy": "seed_devdata"}
    if '--clobbered' not in sys.argv[1:]:
        schedule["notifiedAt"] = NOW

    os.makedirs(os.path.join('data', 'archives'), exist_ok=True)
    with open('submissions.json', 'w', encoding='utf-8') as f:
        json.dump(submissions, f, indent=2)
    with open(os.path.join('data', 'global_schedule.json'), 'w', encoding='utf-8') as f:
        json.dump(schedule, f, indent=2)
    with open(os.path.join('data', 'confirmations.json'), 'w', encoding='utf-8') as f:
        json.dump(confirmations, f, indent=2)

    print("seeded %d submissions, %d assignments, notifiedAt=%s"
          % (len(submissions), len(assignments), schedule.get("notifiedAt", "(clobbered)")))
    return 0


if __name__ == '__main__':
    sys.exit(main())
