import http.server
import mimetypes
import re
import socketserver
import urllib.request
import urllib.parse
import urllib.error
import http.cookies
import sys
import ssl
import json
import os
import csv
import threading
import time
import secrets
import html as html_lib
import smtplib
from email.message import EmailMessage

# Empty means the dashboard has no viewer password. Set one in the environment;
# a default here would be a password published with the source.
PASSWORD_LOCK = os.environ.get("VIEWER_PASSWORD", "")
PORT = 8080

# ---------------------------------------------------------------------------
# WHAT THE STATIC FILE SERVER IS ALLOWED TO HAND OUT
# ---------------------------------------------------------------------------
# This app is a SimpleHTTPRequestHandler, so anything not claimed by a route
# above falls through to "read it out of the working directory and send it".
# The working directory is /app, which holds the SOURCE and the bind-mounted
# data directory. Measured on the live site, 2026-09-15:
#
#   GET /data/confirmations.json   ->  200, 95 players, 36 real email addresses
#                                      and all 95 confirm tokens, which are the
#                                      ONLY thing authorizing /confirm?pid&k
#   GET /data/sessions.json        ->  200, every signed-in user's email/name
#   GET /data/editors.json         ->  200, the edit allowlist
#   GET /data/                     ->  200, an index of all of the above
#   GET /server.py                 ->  200, the whole application
#
# None of that is behind the viewer password or a session: it was public to
# anyone who guessed a filename. So the fall-through is an ALLOWLIST now.
#
# An allowlist, not a denylist of /data/ and *.py, on purpose. A denylist is
# only correct for the files that exist the day it is written -- the next data
# file, backup or note dropped in this directory is public again, silently,
# with nothing to notice it. The list below is the set of files the two pages
# actually load, so a NEW asset 404s loudly in development instead of a new
# secret leaking quietly in production.
#
# Keep it in step with the Dockerfile's COPY lines: those say what is IN the
# image, this says what may leave it. test_static_allowlist.py fails if a file
# the pages reference is missing from here.
STATIC_FILES = frozenset({
    "index.html",
    "submit.html",
    "styles.css",
    "submit.css",
    "app.js",
    "submit.js",
    "landing.js",
    "scheduling.js",
    "translations.js",
    "i18n.js",
    "i18n-dom.js",
    "avatars.js",
    # Public by design and fetched by app.js on every dashboard load: the
    # combat-day answers the whole board is built from. Two names because the
    # original spreadsheet export is still what the live volume holds.
    "combat_day_answers.csv",
    "1522 KvK 4 Combat Day  (Answers) - Answers.csv",
})

# Directories served wholesale, each pinned to the extensions it legitimately
# holds -- so a stray .json or .py dropped into one of them is still refused.
STATIC_DIRS = (
    ("avatars/", (".png",)),        # /avatars/<playerId>.png, one per player
    ("vendor/", (".css", ".js", ".woff2")),  # yarber-shared widget + vendored fonts
)

# Vendored assets whose directory carries the upstream version, e.g.
# /vendor/outfit-v11/font.css. The bytes at such a path never change -- an
# upgrade is a NEW directory, never an edit -- so they are the only thing here
# that may be cached, and end_headers() gives exactly these a year. Everything
# else this app serves stays no-store, which is what it has always been.
IMMUTABLE_VENDOR_RE = re.compile(r"^vendor/[a-z0-9-]+-v\d+/")

# python 3.12's mimetypes table has no entry for .woff2 (3.13 added one), so
# without this the container serves a vendored font as application/octet-stream.
# Registered explicitly rather than relied on, so the type does not depend on
# which interpreter the image happens to be built against.
mimetypes.add_type("font/woff2", ".woff2")


def static_relpath(path, root=None):
    """The requested path as a '/'-joined path relative to the served root.

    Resolution is delegated to SimpleHTTPRequestHandler's own translate_path,
    which is what will actually open the file: it strips the query string,
    percent-decodes, and collapses '..' BEFORE we look at the result. Deciding
    from the raw request line instead would let '/x/../data/sessions.json' or
    '/%64ata/sessions.json' walk straight past the allowlist while the file
    server resolved them to the real thing.

    The result is always inside the root, and there is deliberately no check
    here for one that is not: translate_path drops every '..' and '.' component
    outright rather than resolving it, so no spelling of the request line can
    produce one. That was measured, not assumed -- '/../../etc/passwd',
    '/%2e%2e/%2e%2e/etc/passwd' and '/a/../../../../etc/passwd' all arrive here
    as 'etc/passwd', which the allowlist then refuses for the ordinary reason.
    A guard for the escaping case would be a branch no request can reach, which
    is worse than none: it reads as the thing standing between this app and
    traversal, and it is not.
    """
    root = os.getcwd() if root is None else root
    resolved = http.server.SimpleHTTPRequestHandler.translate_path(
        _PathOnly(root), path)
    return os.path.relpath(resolved, root).replace(os.sep, "/")


class _PathOnly:
    """The two attributes translate_path reads, and nothing else.

    translate_path is written as a method but uses only `self.directory`, so
    borrowing it needs an object rather than a whole request handler. That
    keeps static_relpath a plain function a test can call.
    """

    def __init__(self, directory):
        self.directory = directory


def static_allowed(rel):
    """May the file server hand out this path?

    `rel` is what static_relpath returned: a path relative to the served root,
    already resolved. startswith, not `in`: a directory is allowed at the ROOT
    of the tree only, so 'data/archives/avatars/x.png' is not public merely
    because 'avatars/' appears somewhere inside it.
    """
    if rel in (".", ""):
        return True  # the directory root, which resolves to index.html
    if rel in STATIC_FILES:
        return True
    for prefix, suffixes in STATIC_DIRS:
        if rel.startswith(prefix) and rel.endswith(suffixes):
            return True
    return False

# --- Auth / persistence config ---
# Persistent state lives in a bind-mounted data dir so it survives image rebuilds.
DATA_DIR = os.environ.get("DATA_DIR", "data")
ARCHIVE_DIR = os.path.join(DATA_DIR, "archives")
EDITORS_PATH = os.path.join(DATA_DIR, "editors.json")
ROSTER_PATH = os.path.join(DATA_DIR, "roster.json")
GLOBAL_SCHEDULE_PATH = os.path.join(DATA_DIR, "global_schedule.json")
SCHEDULE_HISTORY_PATH = os.path.join(DATA_DIR, "schedule_history.json")
CONFIRMATIONS_PATH = os.path.join(DATA_DIR, "confirmations.json")
# Maps a Google-verified account email -> the player ID they submitted, so a
# player signing in with Google on any device gets their own info back.
ACCOUNT_LINKS_PATH = os.path.join(DATA_DIR, "account_links.json")

# Public base URL used to build confirm/decline links in emails.
PUBLIC_BASE_URL = os.environ.get("PUBLIC_BASE_URL", "http://localhost:8090").rstrip("/")

# Internal URL of the proxytable-server (same docker network). Only used now for the
# LEGACY pt_session fallback below - the planner signs people in itself since the
# yarber-id cutover on 2026-08-07.
PROXYTABLE_URL = os.environ.get("PROXYTABLE_URL", "http://proxytable-server:8200")

# --- yarber-id, the shared login (id.wesyarber.net) ---
# The planner is a relying party now: it runs its own OIDC round trip and mints its own
# host-only cookie on kvk.wesyarber.net, rather than borrowing ProxyTable's
# `.wesyarber.net` pt_session. See yarber_auth.py.
YARBER_ID_ISSUER = os.environ.get("YARBER_ID_ISSUER", "")
YARBER_ID_CLIENT_ID = os.environ.get("YARBER_ID_CLIENT_ID", "kvk-planner")
YARBER_ID_CLIENT_SECRET = os.environ.get("YARBER_ID_CLIENT_SECRET", "")
YARBER_ID_REDIRECT_URI = os.environ.get("YARBER_ID_REDIRECT_URI", PUBLIC_BASE_URL + "/auth/callback")
# Back-channel calls (discovery, token exchange, introspection) go straight to the
# container on the compose network rather than out through Cloudflare and back. Set it
# empty to force everything over the public issuer.
YARBER_ID_INTERNAL_URL = os.environ.get("YARBER_ID_INTERNAL_URL", "http://yarber-id:8210")
SESSIONS_PATH = os.path.join(DATA_DIR, "sessions.json")

# Keep resolving a ProxyTable pt_session cookie for anyone who was already signed in
# when this shipped. Without it the cutover signs the whole roster out on the afternoon
# it deploys. Those sessions age out on their own; set LEGACY_PT_SESSION=0 to retire
# the path once they have.
LEGACY_PT_SESSION = os.environ.get("LEGACY_PT_SESSION", "1") != "0"

from yarber_auth import AuthRoutes, JsonSessionStore, YarberAuthClient, google_verified

auth_client = None
if YARBER_ID_CLIENT_SECRET:
    auth_client = YarberAuthClient(
        issuer=YARBER_ID_ISSUER,
        client_id=YARBER_ID_CLIENT_ID,
        client_secret=YARBER_ID_CLIENT_SECRET,
        redirect_uri=YARBER_ID_REDIRECT_URI,
        store=JsonSessionStore(SESSIONS_PATH),
        cookie_name="kvk_session",
        internal_base=YARBER_ID_INTERNAL_URL,
    )
    print("yarber-id: signing in as client %r against %s" % (YARBER_ID_CLIENT_ID, YARBER_ID_ISSUER))
else:
    # Loud, because the symptom otherwise is "nobody can sign in" with no explanation.
    print("yarber-id: YARBER_ID_CLIENT_SECRET is not set - sign-in is DISABLED "
          "(legacy pt_session still resolves)" if LEGACY_PT_SESSION else
          "yarber-id: YARBER_ID_CLIENT_SECRET is not set - sign-in is DISABLED")


def session_user_from(cookie_header):
    """Who is making this request? Returns {id,email,name,googleVerified} or None.

    Two session shapes resolve, and both must:

      new     `kvk_session` - this app's own cookie, minted by its own OIDC round trip
              against yarber-id, stored hashed in data/sessions.json.
      legacy  `pt_session`  - ProxyTable's shared `.wesyarber.net` cookie, resolved by
              asking proxytable-server. This is what carries every session that existed
              before the 2026-08-07 cutover; without it, shipping the cutover signs the
              whole roster out the same afternoon.

    The legacy rows age out on their own and LEGACY_PT_SESSION=0 retires the path.
    """
    if auth_client:
        claims = auth_client.session_from(cookie_header)
        if claims:
            return {
                'id': claims.get('sub'),
                'email': claims.get('email'),
                'name': claims.get('name'),
                'googleVerified': google_verified(claims),
            }

    if not LEGACY_PT_SESSION or 'pt_session=' not in (cookie_header or ''):
        return None
    try:
        jar = http.cookies.SimpleCookie()
        jar.load(cookie_header)
    except Exception:
        return None
    if 'pt_session' not in jar:
        return None
    try:
        req = urllib.request.Request(
            PROXYTABLE_URL + "/auth/me",
            headers={'Cookie': 'pt_session=' + jar['pt_session'].value}
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        return data.get('user')
    except Exception as e:
        print(f"Error resolving legacy pt_session via proxytable: {e}")
        return None


def auth_me_user(cookie_header):
    """Who the in-page menu is told you are. Both session shapes, not just this app's
    own cookie: somebody still on a pre-cutover `pt_session` is signed in, and a menu
    that says "sign in" to them is telling them something untrue."""
    user = session_user_from(cookie_header)
    if not user:
        return None
    return {'sub': user.get('id'), 'email': user.get('email'), 'name': user.get('name')}


# Every /auth/* route, including the ones that keep signing in inside the page: the
# popup's landing page, /auth/me, and the menu's own widget.js and widget.css.
auth_routes = AuthRoutes(
    auth_client,
    PUBLIC_BASE_URL,
    account_url=YARBER_ID_ISSUER + "/account",
    asset_dir=os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor", "yarber"),
    resolve_user=auth_me_user,
)

# Internal URL of the ks-redeemer service (auto gift-code redeemer). Its /signup
# route adds a player only if not already registered (kingdom-1522 verified).
REDEEMER_URL = os.environ.get("REDEEMER_URL", "http://ks-redeemer:8091")

def try_join_redeemer(player_id):
    """Best-effort: register the player with the auto gift-code redeemer. Its
    add_player is idempotent, so this only adds new IDs. Runs in a bg thread."""
    try:
        data = urllib.parse.urlencode({"fid": str(player_id)}).encode("utf-8")
        req = urllib.request.Request(REDEEMER_URL + "/signup", data=data, method="POST")
        with urllib.request.urlopen(req, timeout=15) as resp:
            print(f"Redeemer signup for {player_id}: HTTP {resp.status}")
    except Exception as e:
        print(f"Redeemer signup for {player_id} failed: {e}")

# Bootstrap admins (always editors, and the only ones who can manage the allowlist).
ADMIN_EMAILS = set(
    e.strip().lower()
    for e in os.environ.get("ADMIN_EMAILS", "").split(",")
    if e.strip()
)

# --- Email (Gmail SMTP) config ---
SMTP_HOST = os.environ.get("SMTP_HOST", "smtp.gmail.com")
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587"))
SMTP_USER = os.environ.get("SMTP_USER", "").strip()   # the Gmail address to send from
# Gmail shows App Passwords grouped as "abcd efgh ijkl mnop"; strip whitespace so a
# copy-pasted value with spaces still authenticates (they carry no meaning).
SMTP_PASS = "".join(os.environ.get("SMTP_PASS", "").split())
SMTP_FROM = os.environ.get("SMTP_FROM", "") or SMTP_USER

def email_configured():
    return bool(SMTP_USER and SMTP_PASS)

def send_bulk_emails(messages):
    """messages: list of (to_addr, subject, text_body, html_body_or_None).
    Sends over one SMTP connection. Returns (sent, failed). Runs in a bg thread."""
    if not email_configured():
        print("Email not configured; skipping send of", len(messages), "messages")
        return 0, len(messages)
    sent, failed = 0, 0
    try:
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=20) as s:
            s.starttls()
            s.login(SMTP_USER, SMTP_PASS)
            for item in messages:
                to_addr, subject, text_body = item[0], item[1], item[2]
                html_body = item[3] if len(item) > 3 else None
                try:
                    import email.utils
                    domain = SMTP_USER.split("@")[-1] if "@" in SMTP_USER else None
                    msg = EmailMessage()
                    msg["From"] = SMTP_FROM
                    msg["To"] = to_addr
                    msg["Subject"] = subject
                    # Deliverability headers (present Date/Message-ID/Reply-To/unsubscribe)
                    msg["Date"] = email.utils.formatdate(localtime=True)
                    msg["Message-ID"] = email.utils.make_msgid(domain=domain)
                    msg["Reply-To"] = SMTP_FROM
                    msg["List-Unsubscribe"] = f"<mailto:{SMTP_USER}?subject=unsubscribe>"
                    msg["Auto-Submitted"] = "auto-generated"
                    msg.set_content(text_body)
                    if html_body:
                        msg.add_alternative(html_body, subtype="html")
                    s.send_message(msg)
                    sent += 1
                except Exception as e:
                    failed += 1
                    print(f"Email send failed to {to_addr}: {e}")
    except Exception as e:
        print(f"SMTP connection/login failed: {e}")
        failed += (len(messages) - sent)
    print(f"Email batch complete: {sent} sent, {failed} failed")
    return sent, failed

def slot_to_utc_str(slot):
    """30-minute slot index (0..47) -> ('HH:MM','HH:MM') UTC start/end."""
    start_min = slot * 30
    end_min = (slot + 1) * 30
    return (f"{start_min // 60:02d}:{start_min % 60:02d}",
            f"{end_min // 60 % 24:02d}:{end_min % 60:02d}")

def slot_local_str(slot, time_zone):
    """Returns 'HH:MM - HH:MM' in the given IANA tz, or '' if unavailable."""
    if not time_zone:
        return ""
    try:
        import datetime
        from zoneinfo import ZoneInfo
        today = datetime.datetime.now(datetime.timezone.utc).date()
        start_utc = datetime.datetime(today.year, today.month, today.day,
                                      (slot * 30) // 60, (slot * 30) % 60,
                                      tzinfo=datetime.timezone.utc)
        end_utc = start_utc + datetime.timedelta(minutes=30)
        z = ZoneInfo(time_zone)
        return f"{start_utc.astimezone(z).strftime('%H:%M')} - {end_utc.astimezone(z).strftime('%H:%M')}"
    except Exception as e:
        print(f"Timezone convert failed for {time_zone}: {e}")
        return ""

def _email_shell(inner_html):
    return (
        '<!DOCTYPE html><html><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1"></head>'
        '<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;">'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 12px;">'
        '<tr><td align="center">'
        '<table role="presentation" cellpadding="0" cellspacing="0" width="480" style="max-width:480px;width:100%;">'
        f'{inner_html}'
        '</table></td></tr></table></body></html>'
    )

def _time_block(su, eu, local, time_zone, accent_bg, accent_text):
    local_html = ""
    if local:
        local_html = (f'<div style="font-size:14px;color:{accent_text};margin-top:6px;">'
                      f'{local} your local time ({html_lib.escape(time_zone or "")})</div>')
    return (
        f'<div style="background:{accent_bg};border-radius:12px;padding:18px 20px;margin:0 0 18px;">'
        f'<div style="font-size:12px;letter-spacing:0.04em;color:{accent_text};margin-bottom:6px;">YOUR TIME SLOT</div>'
        f'<div style="font-size:24px;font-weight:bold;color:{accent_text};">{su} &ndash; {eu} UTC</div>'
        f'{local_html}</div>'
    )

def build_notification_email(name, slot, time_zone, confirm_url, decline_url):
    su, eu = slot_to_utc_str(slot)
    local = slot_local_str(slot, time_zone)
    safe_name = html_lib.escape(name or "there")
    subject = "Your KvK 1522 Combat Day training time — please confirm"

    local_text = f"\n  {local}  (your local time — {time_zone})" if local else ""
    text = (
        f"Hi {name},\n\n"
        f"Your troop-training time slot for the upcoming KvK Combat Day has been scheduled:\n\n"
        f"  {su} - {eu} UTC{local_text}\n\n"
        f"IMPORTANT: this time is NOT confirmed or locked in until you confirm below.\n\n"
        f"Confirm this time:   {confirm_url}\n"
        f"I can't make it:     {decline_url}\n\n"
        f"Once you confirm, you'll get a follow-up email confirming your time is locked in.\n"
        f"Please set an alarm ahead of this time so you don't miss your training window.\n\n"
        f"— 1522 KvK Scheduling"
    )

    inner = (
        '<tr><td style="padding:0 4px 12px;color:#334155;font-size:14px;font-weight:bold;">KvK 1522 Scheduling</td></tr>'
        '<tr><td style="background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">'
        f'<div style="font-size:15px;color:#0f172a;margin-bottom:14px;">Hi {safe_name},</div>'
        '<div style="font-size:15px;color:#475569;line-height:1.6;margin-bottom:16px;">'
        'Your troop-training time slot for the upcoming KvK Combat Day has been scheduled.</div>'
        + _time_block(su, eu, local, time_zone, "#eef2ff", "#4338ca") +
        '<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:12px 14px;margin:0 0 18px;'
        'font-size:14px;color:#92400e;line-height:1.5;">'
        '<strong>Your slot is not locked in yet.</strong> It only becomes confirmed once you click '
        '&ldquo;Confirm this time&rdquo; below.</div>'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:0 0 10px;">'
        f'<a href="{confirm_url}" style="display:block;text-align:center;background:#10b981;color:#ffffff;'
        'text-decoration:none;font-size:15px;font-weight:bold;padding:13px 16px;border-radius:10px;">'
        '&#10003;&nbsp; Confirm this time</a></td></tr>'
        '<tr><td>'
        f'<a href="{decline_url}" style="display:block;text-align:center;background:#ffffff;color:#b91c1c;'
        'text-decoration:none;font-size:15px;font-weight:bold;padding:12px 16px;border-radius:10px;border:1px solid #fca5a5;">'
        'I can&rsquo;t make this time</a></td></tr></table>'
        '<div style="font-size:13px;color:#64748b;line-height:1.6;margin-top:18px;">'
        'You&rsquo;ll get a follow-up email once your time is confirmed. Set an alarm ahead of your slot so you don&rsquo;t miss it.</div>'
        '<div style="border-top:1px solid #e2e8f0;margin-top:20px;padding-top:14px;font-size:12px;color:#94a3b8;">'
        '1522 KvK Scheduling &middot; Combat Day coordination</div>'
        '</td></tr>'
    )
    return subject, text, _email_shell(inner)

def build_confirmation_email(name, slot, time_zone):
    su, eu = slot_to_utc_str(slot)
    local = slot_local_str(slot, time_zone)
    safe_name = html_lib.escape(name or "there")
    subject = "Confirmed: your KvK Combat Day time slot is locked in"

    local_text = f"\n  {local}  (your local time — {time_zone})" if local else ""
    text = (
        f"Hi {name},\n\n"
        f"You're confirmed! Your troop-training time slot is now locked in:\n\n"
        f"  {su} - {eu} UTC{local_text}\n\n"
        f"Set an alarm so you don't miss it. See you on Combat Day!\n\n"
        f"— 1522 KvK Scheduling"
    )

    inner = (
        '<tr><td style="padding:0 4px 12px;color:#334155;font-size:14px;font-weight:bold;">KvK 1522 Scheduling</td></tr>'
        '<tr><td style="background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">'
        '<div style="text-align:center;font-size:28px;color:#10b981;margin-bottom:6px;">&#10003;</div>'
        '<div style="text-align:center;font-size:18px;font-weight:bold;color:#0f172a;margin-bottom:16px;">You&rsquo;re confirmed &amp; locked in</div>'
        f'<div style="font-size:15px;color:#0f172a;margin-bottom:14px;">Hi {safe_name},</div>'
        '<div style="font-size:15px;color:#475569;line-height:1.6;margin-bottom:16px;">'
        'Thanks for confirming. Your troop-training time slot is now locked in:</div>'
        + _time_block(su, eu, local, time_zone, "#ecfdf5", "#047857") +
        '<div style="font-size:13px;color:#64748b;line-height:1.6;">Set an alarm so you don&rsquo;t miss it. See you on Combat Day!</div>'
        '<div style="border-top:1px solid #e2e8f0;margin-top:20px;padding-top:14px;font-size:12px;color:#94a3b8;">'
        '1522 KvK Scheduling &middot; Combat Day coordination</div>'
        '</td></tr>'
    )
    return subject, text, _email_shell(inner)

for _d in (DATA_DIR, ARCHIVE_DIR):
    try:
        os.makedirs(_d, exist_ok=True)
    except Exception as _e:
        print(f"Error creating data dir {_d}: {_e}")

# Thread-safe caching setup
cache_lock = threading.Lock()
schedule_lock = threading.Lock()
editors_lock = threading.Lock()
roster_lock = threading.Lock()

def load_editors():
    with editors_lock:
        if os.path.exists(EDITORS_PATH):
            try:
                with open(EDITORS_PATH, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    return set(str(e).strip().lower() for e in data.get("editors", []) if str(e).strip())
            except Exception as e:
                print(f"Error loading editors.json: {e}")
        return set()

def save_editors(editor_set):
    with editors_lock:
        try:
            with open(EDITORS_PATH, "w", encoding="utf-8") as f:
                json.dump({"editors": sorted(editor_set)}, f, indent=2)
        except Exception as e:
            print(f"Error saving editors.json: {e}")

def load_roster():
    with roster_lock:
        if os.path.exists(ROSTER_PATH):
            try:
                with open(ROSTER_PATH, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception as e:
                print(f"Error loading roster.json: {e}")
        return {}

def save_roster(roster):
    with roster_lock:
        try:
            with open(ROSTER_PATH, "w", encoding="utf-8") as f:
                json.dump(roster, f, indent=2)
        except Exception as e:
            print(f"Error saving roster.json: {e}")

def player_has_submitted(pid):
    """Has this player ever filled in the availability form?

    The confirm-your-time landing asks a stranger for their Player ID, so it will
    be handed IDs that were never part of this KvK. Those must not be answered
    with "the slots filled up with players who had more speedups" — that reads as
    a rejection to someone who simply never signed up, and the fix they need is
    the opposite one (go submit). Only submissions.json counts: the roster and
    confirmations carry players from previous cycles.
    """
    if not pid:
        return False
    try:
        if os.path.exists('submissions.json'):
            with open('submissions.json', 'r', encoding='utf-8') as f:
                return str(pid) in json.load(f)
    except Exception as e:
        print(f"Error checking submission for {pid}: {e}")
    return False


def build_my_slot_payload(pid, name, email, time_zone, slot, confirm_rec,
                          notified, submitted):
    """The answer to "what is my time slot, and have I answered about it yet?".

    Pulled out of the route so the one piece of judgment in it is testable: a
    stored confirmation only counts when it was made for the slot the player
    holds *now*. Organizers reshuffle the board after emails go out, and a
    'confirmed' left over from the old slot would tell the player they were done
    with a time they have never seen.
    """
    rec = confirm_rec or {}
    status = rec.get('status') if (slot is not None and rec.get('slot') == slot) else None
    out = {
        "found": True,
        "playerId": pid,
        "name": name,
        "timeZone": time_zone,
        "slot": slot,
        "status": status,
        "hasEmail": bool(email),
        "notified": bool(notified),
        "submitted": bool(submitted),
    }
    if slot is not None:
        su, eu = slot_to_utc_str(int(slot))
        out["utc"] = f"{su} - {eu}"
        out["local"] = slot_local_str(int(slot), time_zone)
    return out


def next_schedule_doc(existing, assignments, timestamp, editor_name):
    """The global_schedule.json to write after an organizer edits the board.

    It MERGES into whatever is already on disk instead of rewriting the file
    from three keys, because one of the keys it would otherwise drop —
    notifiedAt — is what tells the whole site that the confirm-your-time round
    is open, and it is written by a completely different route (the bulk email).
    Rebuilding the document meant the first slot an organizer moved after
    emailing the times silently switched the confirm prompt off for every
    player. That is exactly what happened to the live board on 2026-08-12:
    times went out at 00:41Z, two players were re-slotted at 00:46Z and 01:29Z,
    and notifiedAt was gone by morning.
    """
    doc = dict(existing or {})
    doc["assignments"] = assignments
    doc["lastUpdated"] = timestamp
    doc["updatedBy"] = editor_name
    return doc


def derive_notified_at(assignments, confirmations, name_for_pid, fallback=""):
    """When the confirm round opened, inferred from the emails that were sent.

    notifiedAt is the flag, but a flag can be lost — and it was. The evidence
    cannot be: a confirmation record carrying `emailedSlot` is a record that
    this player was emailed that time, and if it is still the slot they hold,
    the round that email belongs to is the round open right now.

    Scoping the match to the CURRENT assignments is what stops this being true
    forever -- but only as far as the next board. A confirmation record keeps
    its token across KvKs, and it used to keep last cycle's `emailedSlot` with
    it: an empty board retires that value only until an organizer builds the
    next schedule, and then any player landing on the same slot NUMBER reopens a
    round nobody was emailed about. One in 48 per player, ~49 players. So
    archive-reset now strips the answer off every record and leaves the
    identity (see retire_round_answers), and this scoping is the second line of
    defense rather than the only one.

    Returns the earliest emailedAt among the matches, so the stamp names when
    players actually started being told. Evidence with no usable timestamp still
    counts as evidence: it falls back rather than reporting the round closed.
    """
    # An absent board is an empty one, not a crash: this is read on every visit
    # to the public landing, and global_schedule.json is allowed to be missing,
    # empty, or carry a null `assignments` between KvKs.
    assignments = assignments or {}
    found = False
    earliest = ""
    for pid, rec in (confirmations or {}).items():
        emailed_slot = (rec or {}).get("emailedSlot")
        if emailed_slot is None:
            continue
        current = assignments.get(name_for_pid(pid))
        if current is None:
            continue
        try:
            if int(current) != int(emailed_slot):
                continue
        except (TypeError, ValueError):
            continue
        found = True
        stamp = (rec.get("emailedAt") or "").strip()
        if stamp and (not earliest or stamp < earliest):
            earliest = stamp
    if not found:
        return ""
    return earliest or fallback or "1970-01-01T00:00:00Z"


confirm_lock = threading.Lock()

def load_confirmations():
    with confirm_lock:
        if os.path.exists(CONFIRMATIONS_PATH):
            try:
                with open(CONFIRMATIONS_PATH, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception as e:
                print(f"Error loading confirmations.json: {e}")
        return {}

def save_confirmations(data):
    with confirm_lock:
        try:
            with open(CONFIRMATIONS_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
        except Exception as e:
            print(f"Error saving confirmations.json: {e}")


# The keys on a confirmation record that belong to ONE KvK. Everything else on
# the record -- token, name, email, timeZone -- is the player's identity and
# outlives any number of cycles.
ROUND_ANSWER_FIELDS = ("status", "slot", "updatedAt", "emailedAt", "emailedSlot",
                       "manualBy")


def retire_round_answers(confirmations):
    """confirmations.json with last KvK's answers taken off it, identities kept.

    confirmations.json was the one data file archive-reset deliberately left
    alone, because it carries each player's confirm token and a token has to
    survive a cycle. But it carries their ANSWER too, and an answer outlives the
    question it was given to: `status`, `slot`, `emailedAt` and `emailedSlot`
    all describe a board that has just been archived.

    Both confirm-round decisions read those stale values against the NEW board
    and match on nothing more than a slot NUMBER, so a collision is ordinary
    rather than exotic -- 48 slots and ~49 players means roughly one player per
    cycle lands on the number they held last time:

    - `derive_notified_at` reads a stale `emailedSlot` as proof that this
      round's emails have gone out, so the site flips into confirm mode the
      moment an organizer finishes auto-scheduling -- asking players to confirm
      a time nobody has been told -- and `schedule_notified_at` writes that
      belief onto global_schedule.json where every later reader agrees with it.
    - `build_my_slot_payload` reads a stale `confirmed` as this round's answer,
      so the player it hits never sees the prompt at all. That is the exact
      failure Wes reported on 2026-08-12: "any account that opens this page
      until I archive it receives this pop up."

    The archive is the honest place to retire them, because archiving is how Wes
    closes a round -- a new schedule built WITHOUT archiving is the same round
    continuing, and last week's answers still apply to it.
    """
    out = {}
    for pid, rec in (confirmations or {}).items():
        if not isinstance(rec, dict):
            # Junk in, junk out -- but not a crash and not silently dropped:
            # this runs on the way to overwriting the live file.
            out[pid] = rec
            continue
        kept = {k: v for k, v in rec.items() if k not in ROUND_ANSWER_FIELDS}
        # Stated rather than left absent, so the file says what it means and a
        # fresh player and a retired one have the same shape.
        kept["status"] = "pending"
        out[pid] = kept
    return out


def build_archive_snapshot(label, timestamp, archived_by, submissions, schedule,
                           csv_text, confirmations):
    """The past-KvK snapshot written before anything is cleared.

    It carries the confirmations because retiring them is now part of the reset:
    a snapshot that kept the schedule but not the answers to it would be the
    only copy of who actually turned up, thrown away.
    """
    return {
        "label": label,
        "archivedAt": timestamp,
        "archivedBy": archived_by,
        "submissions": submissions,
        "schedule": schedule,
        "csv": csv_text,
        "confirmations": confirmations,
    }


def player_name_lookup(confirmations=None):
    """A pid -> in-game name function, over one read of each source.

    The schedule keys players by NAME while everything else keys them by ID, so
    anything asking "what slot does this player hold" has to cross that bridge.
    Same precedence the confirm pages use: this cycle's submission first, then
    the remembered roster, then whatever the confirmation record recorded.
    """
    subs = {}
    try:
        if os.path.exists('submissions.json'):
            with open('submissions.json', 'r', encoding='utf-8') as f:
                subs = json.load(f)
    except Exception as e:
        print(f"Error loading submissions for name lookup: {e}")
    roster = load_roster()
    confs = load_confirmations() if confirmations is None else confirmations

    def name_for(pid):
        key = str(pid)
        for source in (subs, roster, confs):
            entry = source.get(key)
            if isinstance(entry, dict) and entry.get('name'):
                return entry['name']
        return key

    return name_for


def read_global_schedule():
    """global_schedule.json as a dict, or {} if it is missing or unreadable."""
    try:
        if os.path.exists(GLOBAL_SCHEDULE_PATH):
            with open(GLOBAL_SCHEDULE_PATH, 'r', encoding='utf-8') as f:
                data = json.load(f)
                return data if isinstance(data, dict) else {}
    except Exception as e:
        print(f"Error reading global schedule: {e}")
    return {}


# A two-letter ISO country code, or '' if nothing on this request knows one.
#
# The only reason the server is in the language business at all: it can see
# where a request came from and the browser cannot. Cloudflare puts the country
# on every request it proxies as CF-IPCountry, and nginx forwards request
# headers through untouched, so it reaches us intact on kvk.wesyarber.net.
#
# Every other deployment has no such header — a LAN visit, the dev harness, a
# direct hit on the container — and gets '' rather than a guess. '' is a fully
# supported answer: the front end simply keeps the language the device asked
# for, which is the better signal anyway.
#
# Two of Cloudflare's real answers are NOT countries and must not be treated as
# one: 'XX' when the address cannot be located at all, and 'T1' for traffic
# arriving over Tor. Neither says anything about what the reader speaks, and
# both would otherwise be looked up as if they were places.
CF_NON_COUNTRIES = {'XX', 'T1'}


def country_from_headers(headers):
    """The visitor's country from the CDN headers, or '' when it is unknowable."""
    if not headers:
        return ''
    for name in ('CF-IPCountry', 'X-Country-Code'):
        raw = headers.get(name)
        if not raw:
            continue
        code = str(raw).strip().upper()
        # Exactly two ASCII letters. Anything else is a header we do not
        # understand, and inventing a country from it is worse than admitting
        # we do not know.
        if len(code) == 2 and code.isalpha() and code not in CF_NON_COUNTRIES:
            return code
    return ''


def schedule_notified_at():
    """When assigned times were emailed, or '' if the round is not open yet.

    This is the one switch behind the confirm-your-time landing, so it repairs
    itself rather than trusting a single key: if notifiedAt is missing but the
    emails prove the round is open, it is stamped back onto the file so every
    later reader agrees. Confirmations are loaded before the schedule lock is
    taken — the two locks are never held together anywhere else, and this is not
    the place to start.
    """
    confirmations = load_confirmations()
    name_for = player_name_lookup(confirmations)
    with schedule_lock:
        sched = read_global_schedule()
        stamped = (sched.get('notifiedAt') or '').strip()
        if stamped:
            return stamped
        derived = derive_notified_at(
            sched.get('assignments') or {}, confirmations, name_for,
            fallback=(sched.get('lastUpdated') or ''))
        if derived:
            sched['notifiedAt'] = derived
            try:
                with open(GLOBAL_SCHEDULE_PATH, 'w', encoding='utf-8') as f:
                    json.dump(sched, f, indent=2)
            except Exception as e:
                print(f"Error restoring notifiedAt: {e}")
        return derived


account_links_lock = threading.Lock()

def load_account_links():
    with account_links_lock:
        if os.path.exists(ACCOUNT_LINKS_PATH):
            try:
                with open(ACCOUNT_LINKS_PATH, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception as e:
                print(f"Error loading account_links.json: {e}")
        return {}

def save_account_links(data):
    with account_links_lock:
        try:
            with open(ACCOUNT_LINKS_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2)
        except Exception as e:
            print(f"Error saving account_links.json: {e}")

def link_account(email, player_id):
    """Associate a Google-verified account email with a player ID."""
    email_l = email.strip().lower() if isinstance(email, str) else ''
    player_id = str(player_id).strip()
    if not email_l or not player_id:
        return
    links = load_account_links()
    if links.get(email_l) == player_id:
        return
    links[email_l] = player_id
    save_account_links(links)

def get_linked_player_id(email):
    email_l = email.strip().lower() if isinstance(email, str) else ''
    if not email_l:
        return None
    return load_account_links().get(email_l)

def csv_file_path():
    legacy = '1522 KvK 4 Combat Day  (Answers) - Answers.csv'
    return legacy if os.path.exists(legacy) else 'combat_day_answers.csv'

def load_csv_rows():
    """Parse the availability CSV into player dicts (best-effort)."""
    path = csv_file_path()
    players = []
    if not os.path.exists(path):
        return players
    try:
        with open(path, 'r', encoding='utf-8') as f:
            reader = csv.reader(f)
            header = next(reader, [])
            idx = {'name': 1, 'pid': 2, 'alliance': 3, 'tc': 4, 'pref': 6, 'pref_fmt': None}
            for i, col in enumerate(header):
                lc = col.lower()
                if 'player id' in lc:
                    idx['pid'] = i
                elif 'in-game name' in lc:
                    idx['name'] = i
                elif lc.strip() == 'alliance':
                    idx['alliance'] = i
                elif 'town center' in lc:
                    idx['tc'] = i
                elif 'formatted utc' in lc:
                    idx['pref_fmt'] = i
                elif 'preferred time' in lc:
                    idx['pref'] = i
            for row in reader:
                if len(row) <= idx['pid']:
                    continue
                pid = (row[idx['pid']] or '').strip()
                if not pid or not pid.isdigit():
                    continue
                pref = ''
                if idx['pref_fmt'] is not None and len(row) > idx['pref_fmt'] and row[idx['pref_fmt']].strip():
                    pref = row[idx['pref_fmt']].strip()
                elif len(row) > idx['pref'] and row[idx['pref']].strip():
                    pref = row[idx['pref']].strip()
                players.append({
                    'playerId': pid,
                    'name': row[idx['name']].strip() if len(row) > idx['name'] else '',
                    'alliance': row[idx['alliance']].strip() if len(row) > idx['alliance'] else '',
                    'tcLevel': row[idx['tc']].strip() if len(row) > idx['tc'] else '',
                    'rawPref': pref,
                })
    except Exception as e:
        print(f"Error loading CSV rows: {e}")
    return players

def get_or_create_confirm_token(player_id, meta=None):
    """Stable per-player secret used to authorize confirm/decline links so a bad
    actor can't confirm/reject someone else's slot. Optionally stores contact meta
    (name/email/timeZone) so confirmations work even if the submission changes."""
    player_id = str(player_id)
    data = load_confirmations()
    rec = data.get(player_id) or {}
    if not rec.get("token"):
        rec["token"] = secrets.token_urlsafe(24)
        rec.setdefault("status", "pending")
    if meta:
        for k in ("name", "email", "timeZone"):
            if meta.get(k):
                rec[k] = meta[k]
    data[player_id] = rec
    save_confirmations(data)
    return rec["token"]

# Ensure avatars directory exists
if not os.path.exists('avatars'):
    try:
        os.makedirs('avatars')
    except Exception as e:
        print(f"Error creating avatars directory: {e}")

def load_players_cache():
    with cache_lock:
        if os.path.exists('players_cache.json'):
            try:
                with open('players_cache.json', 'r', encoding='utf-8') as f:
                    return json.load(f)
            except Exception as e:
                print(f"Error loading players_cache.json: {e}")
        return {}

def save_players_cache(cache):
    with cache_lock:
        try:
            with open('players_cache.json', 'w', encoding='utf-8') as f:
                json.dump(cache, f, indent=2)
        except Exception as e:
            print(f"Error saving players_cache.json: {e}")

invalid_lock = threading.Lock()
avatar_scan_event = threading.Event()
# Set after a data reset to force-refresh remembered roster avatars (catch updates)
roster_refresh_event = threading.Event()

def load_invalid_players():
    with invalid_lock:
        if os.path.exists('invalid_players.json'):
            try:
                with open('invalid_players.json', 'r', encoding='utf-8') as f:
                    return set(json.load(f))
            except Exception as e:
                print(f"Error loading invalid_players.json: {e}")
        return set()

def save_invalid_players(invalid_set):
    with invalid_lock:
        try:
            with open('invalid_players.json', 'w', encoding='utf-8') as f:
                json.dump(list(invalid_set), f, indent=2)
        except Exception as e:
            print(f"Error saving invalid_players.json: {e}")

def fetch_kingshot_player_info(player_id):
    url = f"https://kingshot.net/api/player-info?playerId={player_id}"
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
    context = ssl._create_unverified_context()
    try:
        with urllib.request.urlopen(req, timeout=8, context=context) as response:
            if response.status == 200:
                res_data = json.loads(response.read().decode('utf-8'))
                if res_data.get("status") == "success" and "data" in res_data:
                    return res_data["data"]
    except Exception as e:
        print(f"Error fetching from Kingshot API for player {player_id}: {e}")
    return None


# ─── Player verification (the fallback for when player-info is down) ──────────
#
# kingshot.net's /api/player-info goes down for long stretches - on 2026-08-11 it
# answered every lookup with PLAYER_API_UNAVAILABLE. That endpoint used to be the
# ONLY thing that could confirm a player who is not already in our CSV, cache or
# roster, so while it was down the submission form told every new player "Invalid
# Player ID" and nobody could sign up.
#
# The redemption endpoint validates the player BEFORE it validates the gift code,
# so posting a code that cannot possibly exist asks "is this player real?" without
# redeeming anything and without depending on player-info:
#
#     GIFT_CODE_NOT_FOUND       -> the player was accepted; only the code was bad
#     PLAYER_OR_KINGDOM_INVALID -> this player ID + kingdom is not a real account
#
# The same technique keeps signup working in ks-redeemer (see its redeemer.py).

KINGDOM_ID = int(os.environ.get("KINGDOM_ID", "1522"))
KINGSHOT_REDEEM_URL = "https://kingshot.net/api/gift-codes/redeem"
SENTINEL_GIFT_CODE = "ZZ0PROBE0ZZ"

# How long a verification verdict is trusted before we ask upstream again. The
# probe is a redemption attempt, so a page that re-checks the same ID must not
# hammer it.
VERIFY_CACHE_TTL = 900

# errorKey -> what the response tells us about the PLAYER (never about the code).
# Anything absent from this map tells us nothing, and "nothing" must never be
# reported to a player as "your ID is wrong".
PLAYER_VERDICT_BY_ERROR_KEY = {
    # The API judged the code, which means it already accepted the player.
    "GIFT_CODE_NOT_FOUND": "exists",
    "INVALID_CODE": "exists",
    "GIFT_CODE_EXPIRED": "exists",
    "CODE_EXPIRED": "exists",
    "GIFT_CODE_ALREADY_REDEEMED": "exists",
    "ALREADY_REDEEMED": "exists",
    "GIFT_CODE_MAX_USE_REACHED": "exists",
    "MAX_USE_REACHED": "exists",
    # The API rejected the player itself.
    "PLAYER_OR_KINGDOM_INVALID": "missing",
    "PLAYER_NOT_FOUND": "missing",
    # Deliberately unmapped, because they are OUR bug and say nothing about the
    # player: MISSING_PLAYER_ID, MISSING_GIFT_CODE, MISSING_KINGDOM_ID. Likewise
    # PLAYER_API_UNAVAILABLE and RATE_LIMITED, which are upstream being upstream.
}

_verify_cache = {}
_verify_lock = threading.Lock()


def player_verdict_from_redeem(payload):
    """What a redemption response says about the PLAYER: 'exists', 'missing' or
    'unknown'. Keyed off meta.errorKey, which is stable; the human-readable
    message is not consulted at all, because PLAYER_OR_KINGDOM_INVALID and
    GIFT_CODE_NOT_FOUND both mention the player ID."""
    if not isinstance(payload, dict):
        return "unknown"
    if str(payload.get("status") or "").lower() == "success":
        # A code that cannot exist should never redeem, but if upstream says it
        # did, the player is certainly real.
        return "exists"
    error_key = str((payload.get("meta") or {}).get("errorKey") or "").upper()
    return PLAYER_VERDICT_BY_ERROR_KEY.get(error_key, "unknown")


def resolve_player_lookup(details, player_id, verify=None):
    """Finish a /api/kingshot-player answer, verifying upstream when we have no
    record of the player.

    A player we have never seen is not known-bad - we simply have nothing on
    file - so we ask upstream rather than turning them away. The three answers
    stay apart in `lookupStatus`, because the form may only say "wrong ID" for
    'missing'; 'unknown' means we learned nothing and must ask them to retry."""
    verify = verify_player_exists if verify is None else verify
    details["kingdomId"] = KINGDOM_ID

    if details.get("found"):
        details["lookupStatus"] = "exists"
        return details

    verdict = verify(player_id)
    details["lookupStatus"] = verdict
    if verdict == "exists":
        # Real, but player-info gave us no name or town center level, so the
        # form's defaults stand and the player fills them in themselves.
        details["found"] = True
        details["detailsUnavailable"] = True
    return details


def player_info_rejects_player(payload):
    """Did /api/player-info actually judge this player and say no? Only a
    player-specific errorKey counts. PLAYER_API_UNAVAILABLE - which is what the
    endpoint returns for everyone while it is down - deliberately does not."""
    if not isinstance(payload, dict):
        return False
    if str(payload.get("status") or "").lower() == "success":
        return False
    error_key = str((payload.get("meta") or {}).get("errorKey") or "").upper()
    return PLAYER_VERDICT_BY_ERROR_KEY.get(error_key) == "missing"


def probe_player_once(player_id, kingdom):
    """One sentinel redemption against upstream. Returns 'exists'/'missing'/'unknown'."""
    payload = json.dumps({
        "giftCode": SENTINEL_GIFT_CODE,
        "playerId": str(player_id),
        "kingdomId": int(kingdom),
    }).encode('utf-8')
    req = urllib.request.Request(
        KINGSHOT_REDEEM_URL,
        data=payload,
        method='POST',
        headers={
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                           '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'),
        },
    )
    context = ssl._create_unverified_context()
    try:
        with urllib.request.urlopen(req, timeout=15, context=context) as response:
            body = response.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        # A rejected player comes back as HTTP 400 with the verdict in the body,
        # so the body matters more than the status code.
        try:
            body = e.read().decode('utf-8', 'replace')
        except Exception:
            print(f"Player probe for {player_id}: HTTP {e.code}, unreadable body")
            return "unknown"
    except Exception as e:
        print(f"Player probe for {player_id} failed: {e}")
        return "unknown"

    try:
        return player_verdict_from_redeem(json.loads(body))
    except Exception:
        print(f"Player probe for {player_id}: unparseable response {body[:200]!r}")
        return "unknown"


def verify_player_exists(player_id, kingdom=None, attempts=2, now=None):
    """Is this player ID real? 'exists', 'missing', or 'unknown' when upstream
    could not tell us. A blip here turns a real player away at the door, so an
    inconclusive answer is retried once and then reported honestly as 'unknown'
    rather than being rounded down to 'missing'."""
    player_id = str(player_id).strip()
    kingdom = KINGDOM_ID if kingdom is None else kingdom
    now = time.time() if now is None else now
    key = (player_id, int(kingdom))

    with _verify_lock:
        cached = _verify_cache.get(key)
        if cached and cached[1] > now:
            return cached[0]

    verdict = "unknown"
    for attempt in range(max(1, attempts)):
        if attempt:
            time.sleep(1.5 * attempt)
        verdict = probe_player_once(player_id, kingdom)
        if verdict != "unknown":
            break

    # Only a definitive answer is worth remembering; caching "unknown" would keep
    # serving an outage back to players after upstream recovered.
    if verdict != "unknown":
        with _verify_lock:
            _verify_cache[key] = (verdict, now + VERIFY_CACHE_TTL)
    return verdict

def download_image(url, filepath):
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
        context = ssl._create_unverified_context()
        with urllib.request.urlopen(req, timeout=10, context=context) as response:
            with open(filepath, 'wb') as f:
                f.write(response.read())
        return True
    except Exception as e:
        print(f"Error downloading image from {url}: {e}")
        return False

def process_player_avatar_download(player_id, force=False):
    player_id = str(player_id).strip()

    # Skip if marked invalid
    invalid_pids = load_invalid_players()
    if player_id in invalid_pids:
        return False

    avatar_filename = f"{player_id}.png"
    filepath = os.path.join("avatars", avatar_filename)
    # force=True re-fetches even when a cached avatar exists (to catch updates)
    if os.path.exists(filepath) and not force:
        return True

    url = f"https://kingshot.net/api/player-info?playerId={player_id}"
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
    context = ssl._create_unverified_context()
    
    data = None
    # True only when upstream actually judged this player and said no. An outage
    # must never reach the blacklist below: an ID written into invalid_players.json
    # is skipped forever after, so one bad afternoon would permanently strand every
    # player who happened to load the form during it.
    player_rejected = False
    try:
        with urllib.request.urlopen(req, timeout=8, context=context) as response:
            body = response.read().decode('utf-8', 'replace')
            res_data = json.loads(body)
            if res_data.get("status") == "success" and "data" in res_data:
                data = res_data["data"]
            else:
                player_rejected = player_info_rejects_player(res_data)
    except urllib.error.HTTPError as e:
        try:
            player_rejected = player_info_rejects_player(json.loads(e.read().decode('utf-8', 'replace')))
        except Exception:
            player_rejected = False
        print(f"Error fetching from Kingshot API for player {player_id}: {e}")
    except Exception as e:
        print(f"Error fetching from Kingshot API for player {player_id}: {e}")

    if data:
        cache = load_players_cache()
        cache[player_id] = {
            "name": data.get("name"),
            "tcLevel": data.get("levelRendered"),
            "kingdom": data.get("kingdom"),
            "profilePhoto": data.get("profilePhoto"),
            "lastUpdated": data.get("timestamp", "")
        }
        save_players_cache(cache)
        
        photo_url = data.get("profilePhoto")
        if photo_url:
            success = download_image(photo_url, filepath)
            if success:
                return True
    elif player_rejected:
        print(f"Player ID {player_id} is invalid. Adding to invalid_players.json")
        invalid_pids.add(player_id)
        save_invalid_players(invalid_pids)

    return False

def reconcile_alliance(alliance_str):
    if not alliance_str:
        return "OTHER"
    lower_all = alliance_str.strip().lower()
    if 'tsl' in lower_all or 'tsr' in lower_all:
        return 'TSR'
    elif 'bpm' in lower_all or 'bff' in lower_all:
        return 'BFF'
    elif 'gbm' in lower_all:
        return 'GBM'
    elif 'knr' in lower_all:
        return 'KNR'
    return 'OTHER'

def get_player_details(player_id):
    player_id = str(player_id).strip()
    
    # 1. Start with defaults
    details = {
        "found": False,
        "playerId": player_id,
        "name": f"Warrior_{player_id[-4:] if len(player_id) >= 4 else player_id}",
        "alliance": "GBM",
        "tcLevel": "TG1",
        "speedupDays": 0,
        "generalSpeedupDays": 0,
        "kingdom": "1522",
        "avatarUrl": f"/api/avatar-proxy?seed={player_id}"
    }
    
    # 2. Check if in CSV (for alliance, speedups, name/tc fallback)
    csv_path = '1522 KvK 4 Combat Day  (Answers) - Answers.csv' if os.path.exists('1522 KvK 4 Combat Day  (Answers) - Answers.csv') else 'combat_day_answers.csv'
    if os.path.exists(csv_path):
        try:
            with open(csv_path, 'r', encoding='utf-8') as f:
                reader = csv.reader(f)
                header = next(reader)
                player_id_idx = 2
                general_idx = -1
                for idx, col in enumerate(header):
                    lc = col.lower()
                    if 'player id' in lc:
                        player_id_idx = idx
                    # Dedicated "General Speedups" column only — the training column
                    # mentions "general" parenthetically, so exclude anything with "training".
                    if 'general' in lc and 'speedup' in lc and 'training' not in lc:
                        general_idx = idx

                for row in reader:
                    if len(row) > player_id_idx and row[player_id_idx].strip() == player_id:
                        details["found"] = True
                        if len(row) > 1:
                            details["name"] = row[1]
                        if len(row) > 3:
                            details["alliance"] = reconcile_alliance(row[3])
                        if len(row) > 4:
                            details["tcLevel"] = row[4]
                        if len(row) > 5:
                            try:
                                details["speedupDays"] = float(row[5])
                            except:
                                details["speedupDays"] = 0
                        if general_idx >= 0 and len(row) > general_idx:
                            try:
                                details["generalSpeedupDays"] = float(row[general_idx])
                            except:
                                details["generalSpeedupDays"] = 0
                        raw_pref = ""
                        if len(row) > 8 and row[8].strip():
                            raw_pref = row[8].strip()
                        elif len(row) > 6 and row[6].strip():
                            raw_pref = row[6].strip()
                        details["rawPrefTime"] = raw_pref
                        break
        except Exception as e:
            print(f"Error parsing CSV in lookup: {e}")
            
    # 3. Check if cached from Kingshot API
    cache = load_players_cache()
    if player_id in cache:
        cache_data = cache[player_id]
        details["found"] = True
        if cache_data.get("name"):
            details["name"] = cache_data["name"]
        if cache_data.get("tcLevel"):
            details["tcLevel"] = cache_data["tcLevel"]
        if cache_data.get("kingdom"):
            details["kingdom"] = str(cache_data["kingdom"])
        
        # Check if downloaded avatar exists
        avatar_filename = f"{player_id}.png"
        avatar_path = os.path.join("avatars", avatar_filename)
        if os.path.exists(avatar_path):
            details["avatarUrl"] = f"/avatars/{avatar_filename}"
        else:
            if cache_data.get("profilePhoto"):
                details["avatarUrl"] = f"/api/avatar-proxy?seed={player_id}"

    # 4. Remembered roster (survives data clears) — fills alliance/name/TC so the
    # submission form pre-populates a returning player's last-known alliance.
    roster = load_roster()
    if player_id in roster:
        r = roster[player_id]
        details["found"] = True
        if r.get("alliance"):
            details["alliance"] = r["alliance"]
        # Only fall back to remembered name/TC if nothing better was found above
        if r.get("name") and details["name"].startswith("Warrior_"):
            details["name"] = r["name"]
        if r.get("tcLevel") and not details.get("tcLevel"):
            details["tcLevel"] = r["tcLevel"]
        # Remembered availability/slot so the submit form can pre-fill their previous
        # times (they confirm or change them). Speedups are intentionally NOT remembered.
        if r.get("intervals"):
            details["rememberedIntervals"] = r["intervals"]
        if r.get("timeZone"):
            details["rememberedTimeZone"] = r["timeZone"]
        if r.get("rawPref") and not details.get("rawPrefTime"):
            details["rawPrefTime"] = r["rawPref"]

    return details

def perform_archive_reset(label, archived_by):
    """Close the current KvK: snapshot everything, then clear it.

    The most destructive thing this app does, so it is a function rather than a
    route body -- a route body needs an admin session and a socket to test, and
    this needed testing. The route above is now auth, a label and a response.

    Order matters and is the whole safety argument: the snapshot is WRITTEN
    before a single live file is touched, so a crash anywhere below leaves the
    archive on disk and the live data intact. Nothing here deletes; every clear
    is an overwrite with the empty shape that file is allowed to have.
    """
    submissions = {}
    if os.path.exists('submissions.json'):
        try:
            with open('submissions.json', 'r', encoding='utf-8') as f:
                submissions = json.load(f)
        except Exception as e:
            print(f"Error loading submissions in archive-reset: {e}")

    schedule = {}
    with schedule_lock:
        if os.path.exists(GLOBAL_SCHEDULE_PATH):
            try:
                with open(GLOBAL_SCHEDULE_PATH, 'r', encoding='utf-8') as f:
                    schedule = json.load(f)
            except Exception as e:
                print(f"Error loading schedule in archive-reset: {e}")

    confirmations = load_confirmations()

    # Read the legacy CSV so it's preserved in the archive, then cleared.
    csv_text = ''
    try:
        with open(csv_file_path(), 'r', encoding='utf-8') as f:
            csv_text = f.read()
    except Exception:
        pass

    timestamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    # 1) Write the archive snapshot (keeps everything as a past KvK)
    snapshot = build_archive_snapshot(label, timestamp, archived_by, submissions,
                                      schedule, csv_text, confirmations)
    fname = "kvk_" + time.strftime('%Y%m%d_%H%M%S', time.gmtime()) + ".json"
    with open(os.path.join(ARCHIVE_DIR, fname), 'w', encoding='utf-8') as f:
        json.dump(snapshot, f, indent=2)

    # 2) Remember each player (id/name/alliance/timezone/availability) but NOT
    #    their speedups OR their scheduled slot — those are cleared and must be
    #    re-entered. Players stay hidden from the scheduler until they re-submit.
    roster = load_roster()
    for pid, sub in submissions.items():
        pid = str(pid)
        prev = roster.get(pid, {})
        roster[pid] = {
            "name": sub.get('name') or prev.get('name', ''),
            "alliance": sub.get('alliance') or prev.get('alliance', ''),
            "tcLevel": sub.get('tcLevel') or prev.get('tcLevel', ''),
            "timeZone": sub.get('timeZone') or prev.get('timeZone'),
            "intervals": sub.get('intervals', []),
            "lastSeen": timestamp,
        }
    # CSV-only players (never submitted via the portal): remember what we have
    for p in load_csv_rows():
        pid = str(p['playerId'])
        prev = roster.get(pid, {})
        if prev.get('intervals'):  # prefer richer submission data
            continue
        roster[pid] = {
            "name": p['name'] or prev.get('name', ''),
            "alliance": p['alliance'] or prev.get('alliance', ''),
            "tcLevel": p['tcLevel'] or prev.get('tcLevel', ''),
            "timeZone": prev.get('timeZone'),
            "intervals": prev.get('intervals', []),
            "rawPref": p['rawPref'] or prev.get('rawPref', ''),
            "lastSeen": timestamp,
        }
    save_roster(roster)

    # 3) Reset current data. Avatars kept. The CSV is cleared to a header row
    #    so those legacy players no longer show until they re-submit.
    with open('submissions.json', 'w', encoding='utf-8') as f:
        json.dump({}, f, indent=2)
    try:
        header_line = (csv_text.splitlines()[0] + "\n") if csv_text.strip() else ""
        with open(csv_file_path(), 'w', encoding='utf-8') as f:
            f.write(header_line)
    except Exception as e:
        print(f"Error clearing CSV in archive-reset: {e}")
    with schedule_lock:
        # Written from scratch on purpose — this is the one place
        # that SHOULD drop notifiedAt, because archiving is how Wes
        # closes the confirm round and stops the site prompting.
        with open(GLOBAL_SCHEDULE_PATH, 'w', encoding='utf-8') as f:
            json.dump({"assignments": {}, "lastUpdated": timestamp, "updatedBy": archived_by or 'admin'}, f, indent=2)
        with open(SCHEDULE_HISTORY_PATH, 'w', encoding='utf-8') as f:
            json.dump([], f, indent=2)

    # 4) Retire last round's ANSWERS, keeping every token and contact detail.
    #    Emptying the assignments used to be argued as enough, and it is not:
    #    it only stops the stale slot numbers matching until the NEXT board is
    #    built. See retire_round_answers.
    save_confirmations(retire_round_answers(confirmations))

    # Ask the avatar downloader to re-check roster avatars for updates
    roster_refresh_event.set()
    avatar_scan_event.set()

    return {"success": True, "archive": fname, "rosterCount": len(roster),
            "confirmationsRetired": len(confirmations)}


class ProxyHandler(http.server.SimpleHTTPRequestHandler):
    def get_session_user(self):
        """Who is making this request? See `session_user_from` - it lives at module
        level so the /auth/* routes can resolve the same two session shapes."""
        return session_user_from(self.headers.get('Cookie', ''))

    def get_authz(self):
        """Authorization summary for the current request. Editor/admin rights
        require a Google-VERIFIED session (via_google) whose email is allowlisted,
        so a plain email/password session cannot impersonate an allowlisted email."""
        user = self.get_session_user() or {}
        email = user.get('email')
        google_verified = bool(user.get('googleVerified'))
        email_l = email.strip().lower() if isinstance(email, str) else None
        trusted = google_verified and bool(email_l)
        is_admin = bool(trusted and email_l in ADMIN_EMAILS)
        is_editor = bool(is_admin or (trusted and email_l in load_editors()))
        # A player who signed in with Google gets their previously-submitted
        # player ID back (associated by account), regardless of edit rights.
        linked_player_id = get_linked_player_id(email_l) if trusted else None
        return {
            'email': email if trusted else None,
            'name': user.get('name'),
            'googleVerified': google_verified,
            'isAdmin': is_admin,
            'isEditor': is_editor,
            'linkedPlayerId': linked_player_id,
            'loggedIn': bool(user),
            'emailConfigured': email_configured(),
        }

    def send_head(self):
        """Refuse anything the allowlist does not name, before it is opened.

        This overrides the base class rather than guarding the `else:` branch of
        do_GET, because do_HEAD does NOT go through do_GET -- it calls send_head
        directly. Guarding only do_GET would leave HEAD /data/sessions.json
        answering 200 with a Content-Length, which confirms the file and its
        size to anyone probing.

        404, not 403: a request for a file that exists but may not be served and
        one for a file that does not exist should be indistinguishable, or the
        status code is itself an index of the directory.
        """
        if not static_allowed(static_relpath(self.path, self.directory)):
            self.send_error(404, "File not found")
            return None
        return super().send_head()

    def _send_json(self, obj, status=200):
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps(obj).encode('utf-8'))

    def _send_html(self, html_str, status=200):
        self.send_response(status)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.end_headers()
        self.wfile.write(html_str.encode('utf-8'))

    def _confirm_page(self, heading, body_html, accent="#4338ca"):
        return (
            '<!DOCTYPE html><html><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1">'
            '<title>KvK Combat Day</title></head>'
            '<body style="margin:0;background:#0b0f19;font-family:Arial,Helvetica,sans-serif;color:#e2e8f0;">'
            '<div style="max-width:460px;margin:0 auto;padding:48px 20px;">'
            '<div style="background:#151b2b;border:1px solid #263043;border-radius:16px;padding:32px 28px;text-align:center;">'
            f'<div style="font-size:13px;letter-spacing:0.08em;color:#64748b;margin-bottom:16px;">KVK 1522 SCHEDULING</div>'
            f'<div style="font-size:22px;font-weight:bold;color:{accent};margin-bottom:14px;">{heading}</div>'
            f'<div style="font-size:15px;color:#cbd5e1;line-height:1.6;">{body_html}</div>'
            '</div></div></body></html>'
        )

    def _current_assignment_for(self, name):
        """The player's currently-scheduled 30m slot (by name), or None."""
        if not name:
            return None
        try:
            with schedule_lock:
                if os.path.exists(GLOBAL_SCHEDULE_PATH):
                    with open(GLOBAL_SCHEDULE_PATH, 'r', encoding='utf-8') as f:
                        assignments = json.load(f).get('assignments', {})
                    slot = assignments.get(name)
                    return int(slot) if slot is not None else None
        except Exception as e:
            print(f"Error reading current assignment: {e}")
        return None

    def _resolve_contact(self, pid):
        """Best-known name/email/timezone for a player: submission > roster > confirm rec."""
        name, email, tz = pid, "", None
        rec = load_confirmations().get(pid) or {}
        name = rec.get('name') or name
        email = (rec.get('email') or '').strip()
        tz = rec.get('timeZone')
        r = load_roster().get(pid) or {}
        name = r.get('name') or name
        try:
            if os.path.exists('submissions.json'):
                with open('submissions.json', 'r', encoding='utf-8') as f:
                    sub = json.load(f).get(pid, {})
                if sub:
                    name = sub.get('name') or name
                    email = (sub.get('email') or '').strip() or email
                    tz = sub.get('timeZone') or tz
        except Exception as e:
            print(f"Error resolving contact: {e}")
        return name, email, tz

    def _schedule_notified(self):
        """True once assigned times have been emailed (schedule finalized)."""
        return bool(schedule_notified_at())

    def _slot_html(self, slot, time_zone):
        su, eu = slot_to_utc_str(int(slot))
        local = slot_local_str(int(slot), time_zone)
        h = (f'<div style="background:#0f1628;border:1px solid #263043;border-radius:12px;padding:14px;margin:16px 0;">'
             f'<div style="font-size:22px;font-weight:bold;color:#e2e8f0;">{su} &ndash; {eu} UTC</div>')
        if local:
            h += f'<div style="font-size:13px;color:#94a3b8;margin-top:4px;">{local} your local time</div>'
        return h + '</div>'

    def handle_confirm_link(self, query):
        pid = (query.get('pid', [None])[0] or '').strip()
        token = (query.get('k', [None])[0] or '').strip()
        action = (query.get('a', [''])[0] or '').strip().lower()
        slot_param = query.get('s', [None])[0]

        data = load_confirmations()
        rec = data.get(pid)
        if not pid or not rec or not token or token != rec.get('token'):
            self._send_html(self._confirm_page(
                "Link not valid",
                "This link is invalid or has expired. Use the most recent link from your submission "
                "confirmation, or contact your KvK organizer.",
                accent="#f87171"), status=400)
            return

        # Resolve name / email / timezone from the current submission, falling back
        # to the metadata stored on the confirmation record (survives data changes).
        name = rec.get('name') or pid
        email = (rec.get('email') or '').strip()
        time_zone = rec.get('timeZone')
        try:
            if os.path.exists('submissions.json'):
                with open('submissions.json', 'r', encoding='utf-8') as f:
                    sub = json.load(f).get(pid, {})
                if sub:
                    name = sub.get('name') or name
                    email = (sub.get('email') or '').strip() or email
                    time_zone = sub.get('timeZone') or time_zone
        except Exception as e:
            print(f"Error reading submission in confirm: {e}")

        current_slot = self._current_assignment_for(name)
        safe_name = html_lib.escape(name)
        base_link = f"{PUBLIC_BASE_URL}/confirm?" + urllib.parse.urlencode({'pid': pid, 'k': token})

        # --- View mode (bookmarkable "My Slot" page): no/unknown action ---
        if action not in ('confirm', 'decline'):
            if current_slot is None:
                if self._schedule_notified():
                    body = ("You weren't assigned a time slot this KvK. The available slots filled up "
                            "with players who had more speedups. If you think this is a mistake or your "
                            "speedups have changed, re-submit your info or contact your KvK organizer.")
                    self._send_html(self._confirm_page("No slot assigned", body, accent="#f59e0b"))
                else:
                    body = ("You don't have a time slot assigned yet. Once the organizers finalize the "
                            "schedule, come back to this same link to see your time and confirm it."
                            "<div style='font-size:12px;color:#64748b;margin-top:16px;'>Bookmark this page &mdash; "
                            "it's your personal link to confirm your slot later.</div>")
                    self._send_html(self._confirm_page(f"Hi {safe_name}", body))
                return
            status = rec.get('status')
            status_note = ""
            if status == 'confirmed' and rec.get('slot') == current_slot:
                status_note = '<div style="color:#34d399;font-weight:bold;margin-bottom:10px;">✓ You have confirmed this time.</div>'
            elif status == 'unavailable' and rec.get('slot') == current_slot:
                status_note = '<div style="color:#f87171;font-weight:bold;margin-bottom:10px;">✕ You marked yourself not available. You can still confirm below if that changes.</div>'
            q = urllib.parse.urlencode({'pid': pid, 'k': token, 's': current_slot})
            confirm_url = f"{PUBLIC_BASE_URL}/confirm?{q}&a=confirm"
            decline_url = f"{PUBLIC_BASE_URL}/confirm?{q}&a=decline"
            buttons = (
                f'<a href="{confirm_url}" style="display:block;text-align:center;background:#10b981;color:#04120c;'
                'text-decoration:none;font-size:15px;font-weight:bold;padding:13px;border-radius:10px;margin-bottom:10px;">'
                '&#10003; Confirm this time</a>'
                f'<a href="{decline_url}" style="display:block;text-align:center;background:transparent;color:#fca5a5;'
                'text-decoration:none;font-size:15px;font-weight:bold;padding:12px;border-radius:10px;border:1px solid #7f1d1d;">'
                'I can&rsquo;t make this time</a>'
            )
            body = (f"{status_note}Here is your scheduled troop-training time slot:"
                    f"{self._slot_html(current_slot, time_zone)}"
                    "Your slot isn't locked in until you confirm it below.<div style='margin-top:16px;'></div>"
                    f"{buttons}")
            self._send_html(self._confirm_page(f"Hi {safe_name}", body))
            return

        # --- Act mode: confirm / decline the current (or emailed) slot ---
        #
        # Between KvKs there is nothing to answer. A player who digs up last
        # cycle's email after an archive would otherwise write a fresh
        # 'confirmed' back onto their record for the slot the OLD link carries
        # in ?s= -- re-creating, one player at a time, exactly the stale answer
        # that retire_round_answers exists to clear. No board and no emails is
        # the one state where that is unambiguous, so it is the only state this
        # refuses in: a player holding no slot during an OPEN round still falls
        # through to the ?s= fallback below, which is what covers a name the
        # schedule no longer matches.
        if current_slot is None and not self._schedule_notified():
            body = ("There's no schedule to confirm right now &mdash; the last KvK is closed. "
                    "Once the organizers finalize the next one, come back to this same link to "
                    "see your time and confirm it.")
            self._send_html(self._confirm_page(f"Hi {safe_name}", body))
            return
        slot = current_slot
        if slot is None:
            try:
                slot = int(slot_param) if slot_param is not None else rec.get('slot')
            except (TypeError, ValueError):
                slot = rec.get('slot')

        status = 'confirmed' if action == 'confirm' else 'unavailable'
        rec['status'] = status
        rec['slot'] = slot
        rec['name'] = name
        rec['updatedAt'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        data[pid] = rec
        save_confirmations(data)

        slot_html = self._slot_html(slot, time_zone) if slot is not None else ""
        back_link = f'<div style="margin-top:18px;"><a href="{base_link}" style="color:#94a3b8;font-size:13px;">View my slot page</a></div>'

        if status == 'confirmed':
            if email:
                try:
                    subject, tbody, hbody = build_confirmation_email(name, int(slot), time_zone)
                    threading.Thread(target=send_bulk_emails,
                                     args=([(email, subject, tbody, hbody)],), daemon=True).start()
                except Exception as e:
                    print(f"Error queuing confirmation email: {e}")
            self._send_html(self._confirm_page(
                "You're confirmed &amp; locked in ✓",
                f"Thanks, {safe_name}! Your time slot is now confirmed:{slot_html}"
                "Set an alarm so you don't miss it — see you on Combat Day!" + back_link,
                accent="#10b981"))
        else:
            self._send_html(self._confirm_page(
                "Marked as not available",
                f"Got it, {safe_name}. We've noted that you <strong>can't make</strong> this time:{slot_html}"
                "An organizer will adjust the schedule. Thanks for letting us know!" + back_link,
                accent="#f59e0b"))

    def _redirect(self, location, set_cookies=()):
        self.send_response(302)
        self.send_header('Location', location)
        self.send_header('Cache-Control', 'no-store')
        for cookie in set_cookies:
            self.send_header('Set-Cookie', cookie)
        self.end_headers()

    def _send_auth(self, res):
        """Write out an AuthResponse from yarber_auth.AuthRoutes."""
        self.send_response(res.status)
        for name, value in res.headers:
            self.send_header(name, value)
        self.end_headers()
        if res.body and self.command != 'HEAD':
            self.wfile.write(res.body)

    def _try_auth_routes(self, method, parsed_url, body=b""):
        """Answer if this is one of the shared /auth/* routes. See yarber_auth.AuthRoutes."""
        res = auth_routes.handle(method, parsed_url.path, parsed_url.query,
                                 self.headers.get('Cookie', ''), body,
                                 host=self.headers.get('Host', ''))
        if res is None:
            return False
        self._send_auth(res)
        return True

    def do_GET(self):
        # Parse path
        parsed_url = urllib.parse.urlparse(self.path)

        # --- yarber-id sign-in (the shared login at id.wesyarber.net) ---
        # /auth/start, /auth/callback, /auth/me, /auth/signout, /auth/done and the
        # menu's own widget.js and widget.css, all from one handler.
        if self._try_auth_routes('GET', parsed_url):
            return

        # API Route: Auth Status
        if parsed_url.path == '/api/auth-status':
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            required = bool(PASSWORD_LOCK)
            self.wfile.write(json.dumps({"required": required}).encode('utf-8'))
            return

        # API Route: Kingshot Player Lookup
        elif parsed_url.path == '/api/kingshot-player':
            query = urllib.parse.parse_qs(parsed_url.query)
            player_id = query.get('playerId', [None])[0]
            
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            
            if not player_id:
                self.wfile.write(json.dumps({
                    "found": False,
                    "lookupStatus": "missing",
                    "message": "Missing playerId",
                }).encode('utf-8'))
                return

            player_id = str(player_id).strip()
            
            # Check if avatar file doesn't exist locally, fetch it
            avatar_filename = f"{player_id}.png"
            avatar_path = os.path.join("avatars", avatar_filename)
            if not os.path.exists(avatar_path):
                # Try downloading on-demand (handles caching and rate limits)
                try:
                    process_player_avatar_download(player_id)
                except Exception as e:
                    print(f"Error downloading avatar on-demand for {player_id}: {e}")
                    
            # Load merged player details (from cache, CSV, and defaults)
            player_details = resolve_player_lookup(get_player_details(player_id), player_id)
            self.wfile.write(json.dumps(player_details).encode('utf-8'))
            return

        # API Route: Avatar Proxy
        elif parsed_url.path == '/api/avatar-proxy':
            query = urllib.parse.parse_qs(parsed_url.query)
            seed = query.get('seed', [''])[0]
            
            self.send_response(200)
            self.send_header('Content-Type', 'image/svg+xml')
            self.end_headers()
            
            try:
                # Fetch from Dicebear
                url = f"https://api.dicebear.com/7.x/bottts-neutral/svg?seed={urllib.parse.quote(seed)}&backgroundColor=b6e3f4,c0aede,d1c4e9"
                req = urllib.request.Request(
                    url, 
                    headers={'User-Agent': 'Mozilla/5.0'}
                )
                context = ssl._create_unverified_context()
                with urllib.request.urlopen(req, timeout=10, context=context) as response:
                    content = response.read()
                self.wfile.write(content)
            except Exception as e:
                # Fallback to local default SVG silhouette
                fallback_svg = """<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100%' height='100%' fill='#1e293b'/><circle cx='50' cy='35' r='20' fill='#64748b'/><path d='M20 85c0-10 10-15 30-15s30 5 30 15' fill='#64748b'/></svg>"""
                self.wfile.write(fallback_svg.encode('utf-8'))
            return

        # API Route: Submissions (GET)
        elif parsed_url.path == '/api/submissions':
            query = urllib.parse.parse_qs(parsed_url.query)
            player_id = query.get('playerId', [None])[0]
            
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            
            submissions = {}
            if os.path.exists('submissions.json'):
                try:
                    with open('submissions.json', 'r', encoding='utf-8') as f:
                        submissions = json.load(f)
                except Exception as e:
                    print(f"Error loading submissions.json: {e}")

            # Return the raw alliance (incl. custom "Other" tags); the frontend
            # derives its own alliance grouping key while preserving the tag.
            if player_id:
                player_id = str(player_id).strip()
                self.wfile.write(json.dumps(submissions.get(player_id, {})).encode('utf-8'))
            else:
                self.wfile.write(json.dumps(submissions).encode('utf-8'))
            return

        # API Route: Current user's authorization summary
        elif parsed_url.path == '/api/me':
            self._send_json(self.get_authz())
            return

        # Public: confirmation statuses for the scheduler indicators (no tokens leaked)
        elif parsed_url.path == '/api/confirmations':
            data = load_confirmations()
            out = {}
            for pid, rec in data.items():
                out[pid] = {
                    "status": rec.get("status", "pending"),
                    "slot": rec.get("slot"),
                    "updatedAt": rec.get("updatedAt", ""),
                    "emailedAt": rec.get("emailedAt", ""),
                    "emailedSlot": rec.get("emailedSlot"),
                }
            self._send_json(out)
            return

        # Public: player clicks Confirm / Can't-make-it link from their email
        elif parsed_url.path == '/confirm':
            self.handle_confirm_link(urllib.parse.parse_qs(parsed_url.query))
            return

        # Public: is the confirm-your-time round open? One question, one answer,
        # no roster and no CSV behind it. The dashboard used to work this out
        # from its own schedule load, which sits at the end of a long chain that
        # parses every player — so anything that threw in there took the confirm
        # prompt down with it, silently, for everyone.
        elif parsed_url.path == '/api/confirm-round':
            stamp = schedule_notified_at()
            self._send_json({"open": bool(stamp), "notifiedAt": stamp})
            return

        # Public: where this request came from, so the portal can guess a
        # language for a player whose phone is in English but who is not.
        #
        # It is asked for AFTER the page has drawn itself from the browser's own
        # languages, never before — waiting on this to decide what language to
        # render in would cost every visitor a blank page for a round trip. It
        # can only ever improve on what is already on screen; see i18n.js.
        elif parsed_url.path == '/api/locale':
            self._send_json({"country": country_from_headers(self.headers)})
            return

        # Public: a player looks up their own scheduled slot + confirmation status by ID
        elif parsed_url.path == '/api/my-slot':
            query = urllib.parse.parse_qs(parsed_url.query)
            pid = (query.get('playerId', [None])[0] or '').strip()
            if not pid:
                self._send_json({"found": False, "message": "Missing player ID"})
                return
            name, email, tz = self._resolve_contact(pid)
            self._send_json(build_my_slot_payload(
                pid, name, email, tz,
                self._current_assignment_for(name),
                load_confirmations().get(pid),
                self._schedule_notified(),
                player_has_submitted(pid),
            ))
            return

        # API Route: Editor allowlist (admin only)
        elif parsed_url.path == '/api/editors':
            authz = self.get_authz()
            if not authz['isAdmin']:
                self._send_json({"error": "forbidden"}, status=403)
                return
            self._send_json({"editors": sorted(load_editors()), "admins": sorted(ADMIN_EMAILS)})
            return

        # API Route: List archived past-KvK snapshots (admin only)
        elif parsed_url.path == '/api/admin/archives':
            authz = self.get_authz()
            if not authz['isAdmin']:
                self._send_json({"error": "forbidden"}, status=403)
                return
            archives = []
            try:
                for fn in sorted(os.listdir(ARCHIVE_DIR), reverse=True):
                    if fn.endswith('.json'):
                        fp = os.path.join(ARCHIVE_DIR, fn)
                        meta = {"file": fn, "size": os.path.getsize(fp)}
                        try:
                            with open(fp, 'r', encoding='utf-8') as f:
                                snap = json.load(f)
                            meta["label"] = snap.get("label", fn)
                            meta["archivedAt"] = snap.get("archivedAt", "")
                            meta["submissionCount"] = len(snap.get("submissions", {}))
                        except Exception:
                            pass
                        archives.append(meta)
            except Exception as e:
                print(f"Error listing archives: {e}")
            self._send_json({"archives": archives})
            return

        elif parsed_url.path == '/api/global-schedule':
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()

            schedule = {}
            with schedule_lock:
                if os.path.exists(GLOBAL_SCHEDULE_PATH):
                    try:
                        with open(GLOBAL_SCHEDULE_PATH, 'r', encoding='utf-8') as f:
                            schedule = json.load(f)
                    except Exception as e:
                        print(f"Error loading global schedule: {e}")

            if "assignments" not in schedule:
                schedule = {"assignments": {}, "lastUpdated": "", "updatedBy": ""}

            self.wfile.write(json.dumps(schedule).encode('utf-8'))
            return

        elif parsed_url.path == '/api/schedule-history':
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()

            history = []
            with schedule_lock:
                if os.path.exists(SCHEDULE_HISTORY_PATH):
                    try:
                        with open(SCHEDULE_HISTORY_PATH, 'r', encoding='utf-8') as f:
                            history = json.load(f)
                    except Exception as e:
                        print(f"Error loading schedule history: {e}")

            self.wfile.write(json.dumps(history[-50:]).encode('utf-8'))
            return
        else:
            # Add CORS headers to normal file server responses as well
            # Call superclass do_GET
            super().do_GET()

    def do_POST(self):
        content_length = int(self.headers['Content-Length'])
        post_data = self.rfile.read(content_length)
        parsed_url = urllib.parse.urlparse(self.path)

        # --- yarber-id, handled BEFORE the blanket 200 below ---
        # Everything after this point commits to "200, application/json, no cookies" as
        # its very first act, so any route needing its own status or a Set-Cookie has to
        # be answered here.
        if self._try_auth_routes('POST', parsed_url, post_data):
            return

        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()

        # API Route: Verify Password
        if parsed_url.path == '/api/verify-password':
            try:
                data = json.loads(post_data.decode('utf-8'))
                entered = data.get('password', '')
                if PASSWORD_LOCK and entered == PASSWORD_LOCK:
                    self.wfile.write(json.dumps({"success": True, "token": "viewer_approved"}).encode('utf-8'))
                else:
                    self.wfile.write(json.dumps({"success": False, "message": "Incorrect password"}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))
                
        # API Route: Submissions (POST)
        elif parsed_url.path == '/api/submissions':
            try:
                submission = json.loads(post_data.decode('utf-8'))
                player_id = str(submission.get('playerId', ''))
                if not player_id:
                    self.wfile.write(json.dumps({"success": False, "message": "Missing Player ID"}).encode('utf-8'))
                    return
                
                submissions = {}
                if os.path.exists('submissions.json'):
                    try:
                        with open('submissions.json', 'r', encoding='utf-8') as f:
                            submissions = json.load(f)
                    except Exception as e:
                        print(f"Error loading submissions.json in post: {e}")
                
                # Save/Update
                submissions[player_id] = submission

                with open('submissions.json', 'w', encoding='utf-8') as f:
                    json.dump(submissions, f, indent=2)

                # Mint (or reuse) the player's personal confirm token so the portal can
                # show them a bookmarkable "my slot" link — works without email.
                token = get_or_create_confirm_token(player_id, {
                    'name': submission.get('name'),
                    'email': submission.get('email'),
                    'timeZone': submission.get('timeZone'),
                })

                # If this submission comes from a Google-signed-in user, remember
                # the association so they get their info back on any device.
                sess_user = self.get_session_user() or {}
                if sess_user.get('googleVerified') and sess_user.get('email'):
                    link_account(sess_user.get('email'), player_id)

                # Opt-in: also register them with the auto gift-code redeemer.
                if submission.get('joinRedeemer') and player_id.isdigit():
                    threading.Thread(target=try_join_redeemer, args=(player_id,), daemon=True).start()

                self.wfile.write(json.dumps({"success": True, "confirmToken": token, "playerId": player_id}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))
        elif parsed_url.path == '/api/global-schedule':
            try:
                authz = self.get_authz()
                if not authz['isEditor']:
                    self.wfile.write(json.dumps({"success": False, "message": "Unauthorized — sign in with an authorized Google account to edit."}).encode('utf-8'))
                    return

                data = json.loads(post_data.decode('utf-8'))
                assignments = data.get('assignments', {})
                editor_name = (data.get('editorName', '') or '').strip() or authz.get('name') or authz.get('email') or 'Authorized Editor'
                action = (data.get('action', '') or '').strip() or 'Updated schedule'

                timestamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())

                with schedule_lock:
                    schedule_data = next_schedule_doc(
                        read_global_schedule(), assignments, timestamp, editor_name)
                    with open(GLOBAL_SCHEDULE_PATH, 'w', encoding='utf-8') as f:
                        json.dump(schedule_data, f, indent=2)

                    history = []
                    if os.path.exists(SCHEDULE_HISTORY_PATH):
                        try:
                            with open(SCHEDULE_HISTORY_PATH, 'r', encoding='utf-8') as hf:
                                history = json.load(hf)
                        except Exception as e:
                            print(f"Error loading history in POST: {e}")

                    history.append({
                        "id": f"rev_{int(time.time() * 1000)}",
                        "timestamp": timestamp,
                        "editorName": editor_name,
                        "action": action,
                        "assignments": assignments
                    })
                    if len(history) > 50:
                        history = history[-50:]

                    with open(SCHEDULE_HISTORY_PATH, 'w', encoding='utf-8') as hf:
                        json.dump(history, hf, indent=2)

                self.wfile.write(json.dumps({"success": True}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))
        elif parsed_url.path == '/api/schedule-revert':
            try:
                authz = self.get_authz()
                if not authz['isEditor']:
                    self.wfile.write(json.dumps({"success": False, "message": "Unauthorized"}).encode('utf-8'))
                    return

                data = json.loads(post_data.decode('utf-8'))
                rev_id = data.get('id', '')
                editor_name = (data.get('editorName', '') or '').strip() or authz.get('name') or authz.get('email') or 'Authorized Editor'

                with schedule_lock:
                    history = []
                    if os.path.exists(SCHEDULE_HISTORY_PATH):
                        try:
                            with open(SCHEDULE_HISTORY_PATH, 'r', encoding='utf-8') as hf:
                                history = json.load(hf)
                        except Exception as e:
                            print(f"Error loading history in Revert: {e}")

                    target_entry = None
                    for entry in history:
                        if entry.get('id') == rev_id:
                            target_entry = entry
                            break

                    if not target_entry:
                        self.wfile.write(json.dumps({"success": False, "message": "Revision not found"}).encode('utf-8'))
                        return

                    assignments = target_entry.get('assignments', {})
                    timestamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())

                    with open(GLOBAL_SCHEDULE_PATH, 'w', encoding='utf-8') as f:
                        json.dump(next_schedule_doc(read_global_schedule(), assignments,
                                                    timestamp, editor_name), f, indent=2)

                    history.append({
                        "id": f"rev_{int(time.time() * 1000)}",
                        "timestamp": timestamp,
                        "editorName": editor_name,
                        "action": f"Reverted to version from {target_entry.get('timestamp')} by {target_entry.get('editorName')}",
                        "assignments": assignments
                    })
                    if len(history) > 50:
                        history = history[-50:]

                    with open(SCHEDULE_HISTORY_PATH, 'w', encoding='utf-8') as hf:
                        json.dump(history, hf, indent=2)

                self.wfile.write(json.dumps({"success": True, "assignments": assignments}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))

        # API Route: Manage editor allowlist (admin only)
        elif parsed_url.path == '/api/editors':
            try:
                authz = self.get_authz()
                if not authz['isAdmin']:
                    self.wfile.write(json.dumps({"success": False, "message": "Forbidden"}).encode('utf-8'))
                    return
                data = json.loads(post_data.decode('utf-8'))
                action = (data.get('action', '') or '').strip().lower()
                email = (data.get('email', '') or '').strip().lower()
                if not email or '@' not in email:
                    self.wfile.write(json.dumps({"success": False, "message": "Valid email required"}).encode('utf-8'))
                    return
                editors = load_editors()
                if action == 'add':
                    editors.add(email)
                elif action == 'remove':
                    editors.discard(email)
                else:
                    self.wfile.write(json.dumps({"success": False, "message": "Unknown action"}).encode('utf-8'))
                    return
                save_editors(editors)
                self.wfile.write(json.dumps({"success": True, "editors": sorted(editors)}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))

        # API Route: Admin edits a single player's submission (upsert)
        elif parsed_url.path == '/api/admin/edit-submission':
            try:
                authz = self.get_authz()
                if not authz['isAdmin']:
                    self.wfile.write(json.dumps({"success": False, "message": "Forbidden"}).encode('utf-8'))
                    return
                submission = json.loads(post_data.decode('utf-8'))
                player_id = str(submission.get('playerId', '')).strip()
                if not player_id:
                    self.wfile.write(json.dumps({"success": False, "message": "Missing Player ID"}).encode('utf-8'))
                    return
                submissions = {}
                if os.path.exists('submissions.json'):
                    try:
                        with open('submissions.json', 'r', encoding='utf-8') as f:
                            submissions = json.load(f)
                    except Exception as e:
                        print(f"Error loading submissions in admin edit: {e}")
                submissions[player_id] = submission
                with open('submissions.json', 'w', encoding='utf-8') as f:
                    json.dump(submissions, f, indent=2)
                self.wfile.write(json.dumps({"success": True}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))

        # API Route: Admin clears one player's entry (submission + assignment)
        elif parsed_url.path == '/api/admin/clear-player':
            try:
                authz = self.get_authz()
                if not authz['isAdmin']:
                    self.wfile.write(json.dumps({"success": False, "message": "Forbidden"}).encode('utf-8'))
                    return
                data = json.loads(post_data.decode('utf-8'))
                player_id = str(data.get('playerId', '')).strip()
                player_name = data.get('name', '')
                if not player_id:
                    self.wfile.write(json.dumps({"success": False, "message": "Missing Player ID"}).encode('utf-8'))
                    return
                # Remove from submissions
                submissions = {}
                if os.path.exists('submissions.json'):
                    try:
                        with open('submissions.json', 'r', encoding='utf-8') as f:
                            submissions = json.load(f)
                    except Exception as e:
                        print(f"Error loading submissions in clear-player: {e}")
                removed = submissions.pop(player_id, None)
                with open('submissions.json', 'w', encoding='utf-8') as f:
                    json.dump(submissions, f, indent=2)
                # Remove from current schedule assignment (keyed by player name)
                name_to_clear = (removed or {}).get('name') or player_name
                if name_to_clear:
                    with schedule_lock:
                        if os.path.exists(GLOBAL_SCHEDULE_PATH):
                            try:
                                with open(GLOBAL_SCHEDULE_PATH, 'r', encoding='utf-8') as f:
                                    sched = json.load(f)
                                if sched.get('assignments', {}).pop(name_to_clear, None) is not None:
                                    with open(GLOBAL_SCHEDULE_PATH, 'w', encoding='utf-8') as f:
                                        json.dump(sched, f, indent=2)
                            except Exception as e:
                                print(f"Error clearing assignment in clear-player: {e}")
                self.wfile.write(json.dumps({"success": True}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))

        # API Route: Admin archives the current KvK, then resets for a fresh one
        elif parsed_url.path == '/api/admin/archive-reset':
            try:
                authz = self.get_authz()
                if not authz['isAdmin']:
                    self.wfile.write(json.dumps({"success": False, "message": "Forbidden"}).encode('utf-8'))
                    return
                data = json.loads(post_data.decode('utf-8'))
                label = (data.get('label', '') or '').strip() or 'Past KvK'
                result = perform_archive_reset(label, authz.get('email'))
                self.wfile.write(json.dumps(result).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))

        # API Route: Admin emails each scheduled player their assigned time (opt-in)
        elif parsed_url.path == '/api/admin/notify-times':
            try:
                authz = self.get_authz()
                if not authz['isAdmin']:
                    self.wfile.write(json.dumps({"success": False, "message": "Forbidden"}).encode('utf-8'))
                    return
                if not email_configured():
                    self.wfile.write(json.dumps({"success": False, "message": "Email is not configured on the server yet (missing SMTP credentials)."}).encode('utf-8'))
                    return

                assignments = {}
                with schedule_lock:
                    if os.path.exists(GLOBAL_SCHEDULE_PATH):
                        try:
                            with open(GLOBAL_SCHEDULE_PATH, 'r', encoding='utf-8') as f:
                                assignments = json.load(f).get('assignments', {})
                        except Exception as e:
                            print(f"Error loading schedule in notify: {e}")

                submissions = {}
                if os.path.exists('submissions.json'):
                    try:
                        with open('submissions.json', 'r', encoding='utf-8') as f:
                            submissions = json.load(f)
                    except Exception as e:
                        print(f"Error loading submissions in notify: {e}")

                by_name = {}
                for pid, sub in submissions.items():
                    if sub.get('name'):
                        by_name[sub['name']] = (pid, sub)

                messages = []
                emailed_pids = []
                skipped_no_email = 0
                for name, slot in assignments.items():
                    if slot is None:
                        continue
                    entry = by_name.get(name)
                    if not entry:
                        continue
                    pid, sub = entry
                    email = (sub.get('email') or '').strip()
                    if not email or '@' not in email:
                        skipped_no_email += 1
                        continue
                    token = get_or_create_confirm_token(pid, {
                        'name': name, 'email': email, 'timeZone': sub.get('timeZone')})
                    q = urllib.parse.urlencode({'pid': pid, 'k': token, 's': int(slot)})
                    confirm_url = f"{PUBLIC_BASE_URL}/confirm?{q}&a=confirm"
                    decline_url = f"{PUBLIC_BASE_URL}/confirm?{q}&a=decline"
                    subject, text_body, html_body = build_notification_email(
                        name, int(slot), sub.get('timeZone'), confirm_url, decline_url)
                    messages.append((email, subject, text_body, html_body))
                    emailed_pids.append((pid, int(slot)))

                if not messages:
                    self.wfile.write(json.dumps({"success": True, "queued": 0, "message": "No scheduled players have an email on file."}).encode('utf-8'))
                    return

                # Record who was emailed (and for which slot) so the UI can show status.
                timestamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
                cdata = load_confirmations()
                for pid, slot in emailed_pids:
                    rec = cdata.get(pid) or {}
                    rec['emailedAt'] = timestamp
                    rec['emailedSlot'] = slot
                    cdata[pid] = rec
                save_confirmations(cdata)

                # Stamp the schedule as "finalized/notified" so the scheduler can
                # re-prompt players to confirm and show an unassigned reason.
                with schedule_lock:
                    sched = {}
                    if os.path.exists(GLOBAL_SCHEDULE_PATH):
                        try:
                            with open(GLOBAL_SCHEDULE_PATH, 'r', encoding='utf-8') as f:
                                sched = json.load(f)
                        except Exception:
                            sched = {}
                    sched['notifiedAt'] = timestamp
                    with open(GLOBAL_SCHEDULE_PATH, 'w', encoding='utf-8') as f:
                        json.dump(sched, f, indent=2)

                threading.Thread(target=send_bulk_emails, args=(messages,), daemon=True).start()
                self.wfile.write(json.dumps({"success": True, "queued": len(messages), "skippedNoEmail": skipped_no_email}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))

        # Public: a player confirms/declines their own slot by ID (portal path)
        elif parsed_url.path == '/api/confirm-slot':
            try:
                data = json.loads(post_data.decode('utf-8'))
                pid = str(data.get('playerId', '')).strip()
                action = (data.get('action', '') or '').strip().lower()
                if not pid:
                    self.wfile.write(json.dumps({"success": False, "message": "Missing player ID"}).encode('utf-8'))
                    return
                if action not in ('confirm', 'decline'):
                    self.wfile.write(json.dumps({"success": False, "message": "Invalid action"}).encode('utf-8'))
                    return
                name, email, tz = self._resolve_contact(pid)
                slot = self._current_assignment_for(name)
                if slot is None:
                    self.wfile.write(json.dumps({"success": False, "message": "You don't have a time slot assigned yet."}).encode('utf-8'))
                    return
                get_or_create_confirm_token(pid, {'name': name, 'email': email, 'timeZone': tz})
                cdata = load_confirmations()
                rec = cdata.get(pid) or {}
                status = 'confirmed' if action == 'confirm' else 'unavailable'
                rec['status'] = status
                rec['slot'] = slot
                rec['name'] = name
                rec['updatedAt'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
                cdata[pid] = rec
                save_confirmations(cdata)
                if status == 'confirmed' and email:
                    try:
                        subject, tbody, hbody = build_confirmation_email(name, int(slot), tz)
                        threading.Thread(target=send_bulk_emails,
                                         args=([(email, subject, tbody, hbody)],), daemon=True).start()
                    except Exception as e:
                        print(f"Error queuing confirmation email: {e}")
                self.wfile.write(json.dumps({"success": True, "status": status, "slot": slot}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))

        # API Route: Editor manually sets a player's confirmation status (organizer
        # override — e.g. player confirmed in-game). Writes ONLY to confirmations.json;
        # never touches the schedule or submissions, and sends NO email.
        elif parsed_url.path == '/api/admin/set-confirmation':
            try:
                authz = self.get_authz()
                if not authz['isEditor']:
                    self.wfile.write(json.dumps({"success": False, "message": "Forbidden"}).encode('utf-8'))
                    return
                data = json.loads(post_data.decode('utf-8'))
                pid = str(data.get('playerId', '')).strip()
                status = (data.get('status', '') or '').strip().lower()
                if not pid:
                    self.wfile.write(json.dumps({"success": False, "message": "Missing player ID"}).encode('utf-8'))
                    return
                if status not in ('confirmed', 'unavailable', 'pending'):
                    self.wfile.write(json.dumps({"success": False, "message": "Invalid status"}).encode('utf-8'))
                    return
                name, email, tz = self._resolve_contact(pid)
                slot = self._current_assignment_for(name)
                if slot is None:
                    self.wfile.write(json.dumps({"success": False, "message": "Player has no scheduled slot to confirm."}).encode('utf-8'))
                    return
                # Ensure a confirmation record + stored contact meta exist (no email sent).
                get_or_create_confirm_token(pid, {'name': name, 'email': email, 'timeZone': tz})
                cdata = load_confirmations()
                rec = cdata.get(pid) or {}
                rec['status'] = status
                rec['slot'] = slot
                rec['name'] = name
                rec['updatedAt'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
                rec['manualBy'] = authz.get('email') or 'editor'
                cdata[pid] = rec
                save_confirmations(cdata)
                self.wfile.write(json.dumps({"success": True, "status": status, "slot": slot}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))

        # API Route: Editor manually (re)sends the time-slot email to ONE player.
        # Unlike /api/admin/notify-times this does NOT stamp the schedule as
        # finalized/notified — it only emails this single player and records that
        # they were emailed (for the ✉ marker).
        elif parsed_url.path == '/api/admin/send-one-email':
            try:
                authz = self.get_authz()
                if not authz['isEditor']:
                    self.wfile.write(json.dumps({"success": False, "message": "Forbidden"}).encode('utf-8'))
                    return
                if not email_configured():
                    self.wfile.write(json.dumps({"success": False, "message": "Email is not configured on the server yet."}).encode('utf-8'))
                    return
                data = json.loads(post_data.decode('utf-8'))
                pid = str(data.get('playerId', '')).strip()
                if not pid:
                    self.wfile.write(json.dumps({"success": False, "message": "Missing player ID"}).encode('utf-8'))
                    return
                name, email, tz = self._resolve_contact(pid)
                email = (email or '').strip()
                if not email or '@' not in email:
                    self.wfile.write(json.dumps({"success": False, "message": "This player has no email on file."}).encode('utf-8'))
                    return
                slot = self._current_assignment_for(name)
                if slot is None:
                    self.wfile.write(json.dumps({"success": False, "message": "Player has no scheduled slot."}).encode('utf-8'))
                    return
                token = get_or_create_confirm_token(pid, {'name': name, 'email': email, 'timeZone': tz})
                q = urllib.parse.urlencode({'pid': pid, 'k': token, 's': int(slot)})
                confirm_url = f"{PUBLIC_BASE_URL}/confirm?{q}&a=confirm"
                decline_url = f"{PUBLIC_BASE_URL}/confirm?{q}&a=decline"
                subject, text_body, html_body = build_notification_email(
                    name, int(slot), tz, confirm_url, decline_url)
                # Record the emailed marker (but not global notifiedAt).
                timestamp = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
                cdata = load_confirmations()
                rec = cdata.get(pid) or {}
                rec['emailedAt'] = timestamp
                rec['emailedSlot'] = int(slot)
                cdata[pid] = rec
                save_confirmations(cdata)
                threading.Thread(target=send_bulk_emails,
                                 args=([(email, subject, text_body, html_body)],), daemon=True).start()
                self.wfile.write(json.dumps({"success": True, "email": email, "slot": int(slot)}).encode('utf-8'))
            except Exception as e:
                self.wfile.write(json.dumps({"success": False, "message": str(e)}).encode('utf-8'))
        else:
            self.wfile.write(json.dumps({"success": False, "message": "Not Found"}).encode('utf-8'))

    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        # Everything this app serves is no-store by default, and stays that way:
        # the board, the submissions and every API answer change under the
        # reader's feet. The one exception is a vendored asset whose directory
        # carries the upstream version (/vendor/outfit-v11/...), where the bytes
        # at that path can never change by construction. Without this the fonts
        # would be re-downloaded on every navigation -- strictly worse than the
        # Google CDN they replaced, on the phones most of these players use.
        # end_headers runs for every response, including ones sent before a
        # request line was ever parsed, so neither attribute is assumed.
        rel = static_relpath(getattr(self, 'path', '/') or '/',
                             getattr(self, 'directory', None) or os.getcwd())
        if rel and IMMUTABLE_VENDOR_RE.match(rel):
            self.send_header('Cache-Control', 'public, max-age=31536000, immutable')
        else:
            self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
            self.send_header('Pragma', 'no-cache')
            self.send_header('Expires', '0')
        super().end_headers()

def run_background_avatar_downloader():
    # Give the server a few seconds to start up
    time.sleep(5)
    print("Background avatar downloader thread started.")
    
    while True:
        csv_path = '1522 KvK 4 Combat Day  (Answers) - Answers.csv' if os.path.exists('1522 KvK 4 Combat Day  (Answers) - Answers.csv') else 'combat_day_answers.csv'
        player_ids = []
        if os.path.exists(csv_path):
            try:
                with open(csv_path, 'r', encoding='utf-8') as f:
                    reader = csv.reader(f)
                    header = next(reader)
                    player_id_idx = 2
                    for idx, col in enumerate(header):
                        if 'player id' in col.lower():
                            player_id_idx = idx
                            break
                    
                    for row in reader:
                        if len(row) > player_id_idx:
                            pid = row[player_id_idx].strip()
                            if pid and pid.isdigit():
                                player_ids.append(pid)
            except Exception as e:
                print(f"Background downloader: Error reading CSV: {e}")
                
        # Also check existing submissions
        submissions_path = 'submissions.json'
        if os.path.exists(submissions_path):
            try:
                with open(submissions_path, 'r', encoding='utf-8') as f:
                    subs = json.load(f)
                    for pid in subs.keys():
                        if pid and pid.isdigit() and pid not in player_ids:
                            player_ids.append(pid)
            except Exception as e:
                print(f"Background downloader: Error reading submissions.json: {e}")

        # Include remembered roster players (so their avatars persist across clears)
        try:
            for pid in load_roster().keys():
                if pid and str(pid).isdigit() and pid not in player_ids:
                    player_ids.append(pid)
        except Exception as e:
            print(f"Background downloader: Error reading roster: {e}")

        # If a data reset just happened, force-refresh roster avatars to catch updates
        if roster_refresh_event.is_set():
            roster_refresh_event.clear()
            try:
                for pid in load_roster().keys():
                    if pid and str(pid).isdigit():
                        try:
                            time.sleep(10)  # respect the ~6 req/min rate limit
                            process_player_avatar_download(pid, force=True)
                        except Exception as ex:
                            print(f"Background downloader: Error refreshing avatar {pid}: {ex}")
            except Exception as e:
                print(f"Background downloader: Error during roster refresh: {e}")

        if player_ids:
            # Filter out already downloaded ones and invalid ones to avoid redundant API queries/sleeps
            invalid_pids = load_invalid_players()
            pids_to_download = []
            for pid in player_ids:
                filepath = os.path.join("avatars", f"{pid}.png")
                if not os.path.exists(filepath) and pid not in invalid_pids:
                    pids_to_download.append(pid)
                    
            if pids_to_download:
                print(f"Background downloader: Found {len(pids_to_download)} avatars to download.")
                for pid in pids_to_download:
                    try:
                        # Sleep 10 seconds to respect the 6 requests per minute limit
                        time.sleep(10)
                        
                        # Process download (fetches details, caches them, downloads image)
                        success = process_player_avatar_download(pid)
                        if success:
                            # Log success
                            pass
                    except Exception as ex:
                        print(f"Background downloader: Error processing player {pid}: {ex}")
            
        # Wait for 15 minutes or until sync triggers scan event
        avatar_scan_event.wait(timeout=900)
        avatar_scan_event.clear()

if __name__ == '__main__':
    # Allow port override
    port = PORT
    if len(sys.argv) > 1:
        try:
            port = int(sys.argv[1])
        except ValueError:
            pass
            
    # Avoid address already in use errors on restart
    socketserver.TCPServer.allow_reuse_address = True
    
    # Start background avatar downloader thread
    t = threading.Thread(target=run_background_avatar_downloader, daemon=True)
    t.start()
    
    try:
        with socketserver.TCPServer(("", port), ProxyHandler) as httpd:
            print(f"Kingshot Gantt proxy server running at http://localhost:{port}")
            httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server.")
    except Exception as e:
        print(f"Failed to start server: {e}")
