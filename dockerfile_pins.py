"""What the Dockerfile's install line asks for, and whether the image obeyed it.

Docker caches a `RUN` on the bytes of the layers above it. This image's install
line sits directly under `WORKDIR /app`, so nothing an ordinary rebuild does can
invalidate it: the layer is re-run only when its own text changes. That is fine
as long as the text names versions — then "install a newer pip" is a source edit
like any other. With bare package names there is no edit that WOULD re-run it,
so the image keeps whatever pip published on the day the layer was first built
and the repo does not record which day that was.

Two pieces, both pure so both are testable:

  pip_pins(text)                 what the Dockerfile asks for
  verify_installed(pins, have)   what the container came back with

`deploy.sh` runs the second against the rebuilt container, which is the only
place a cache hit can actually be caught: a stale layer answers with the old
version while the source says the new one.
"""

import re

_FLAGISH = ("-",)
_OPERATORS = ("==", ">=")


def pip_pins(dockerfile_text):
    """Map every package in the image's `pip install` lines to its version spec.

    A package named with no version maps to None — that is the shape this
    module exists to make visible, not an error to raise here.
    """
    pins = {}
    for command in _run_commands(dockerfile_text):
        if "pip install" not in command:
            continue
        # Everything after the words "pip install" is packages and flags.
        args = command.split("pip install", 1)[1].split()
        for arg in args:
            if arg.startswith(_FLAGISH):
                continue
            name, spec = _split_requirement(arg)
            if name:
                pins[name] = spec
    return pins


def verify_installed(pins, installed):
    """Problems with what the container actually has, one readable line each.

    Empty list means every pin is satisfied by the versions in `installed`.
    """
    problems = []
    for name in sorted(pins):
        spec = pins[name]
        have = installed.get(name)
        if spec is None:
            problems.append("%s names no version in the Dockerfile" % name)
            continue
        if not have:
            problems.append("%s is pinned %s but is not installed at all" % (name, spec))
            continue
        if spec == "?":
            problems.append(
                "%s is pinned in a way this reader does not understand, so nothing "
                "checked what the image installed" % name)
            continue
        operator, wanted = spec[:2], spec[2:]
        if operator == "==":
            if have != wanted:
                problems.append(
                    "%s is pinned ==%s but the image has %s — the install layer was a cache hit"
                    % (name, wanted, have))
        elif operator == ">=":
            order = _compare(have, wanted)
            if order is None:
                problems.append("%s has %s, which cannot be compared with the floor %s"
                                % (name, have, wanted))
            elif order < 0:
                problems.append("%s is floored >=%s but the image has %s" % (name, wanted, have))
    return problems


def _run_commands(dockerfile_text):
    """The Dockerfile's RUN instructions, each with its continuations joined up."""
    joined = dockerfile_text.replace("\\\n", " ")
    commands = []
    for line in joined.splitlines():
        stripped = line.strip()
        if stripped.startswith("RUN "):
            commands.append(stripped[4:])
    return commands


def _split_requirement(arg):
    """`tzdata==2026.4` -> ("tzdata", "==2026.4"); `tzdata` -> ("tzdata", None)."""
    for operator in _OPERATORS:
        if operator in arg:
            name, _, version = arg.partition(operator)
            return name.strip(), operator + version.strip()
    # A requirement pinned some other way (~=, <, a URL) is not a bare name, but
    # this reader does not understand it — say so rather than call it pinned.
    match = re.match(r"^([A-Za-z0-9._-]+)\s*([<>=~!].*)$", arg)
    if match:
        return match.group(1), "?"
    return arg.strip(), None


def _compare(left, right):
    """-1/0/1 for two dotted numeric versions, or None if either is not one."""
    try:
        a = tuple(int(part) for part in left.split("."))
        b = tuple(int(part) for part in right.split("."))
    except ValueError:
        return None
    return (a > b) - (a < b)
