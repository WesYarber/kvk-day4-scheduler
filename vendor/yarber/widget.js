// The in-page sign-in menu. One script tag and one element, on any site on the
// estate:
//
//   <script defer src="/auth/widget.js"></script>
//   <div data-yarber-auth></div>
//
// Clicking the button drops a small menu into the page. Choosing an option opens
// the IdP in a popup WINDOW - not an iframe, and not the page you were reading.
// When the popup finishes it reports back to this page and closes itself, and the
// page you were on is the page you are still on.
//
// Why a popup and not an overlay containing the login form: the form belongs to
// id.wesyarber.net, and an app that could read it would be an app that could
// harvest passwords. This page never sees a credential - it sees a menu, then a
// window, then a message saying it worked. An iframe would keep the login inside
// the page, but Safari does not send the IdP's cookie into a third-party frame
// (so single sign-on would appear broken on the phone this estate is read on),
// and Google refuses to be framed at all.
//
// No build step, no dependencies, ES2017-safe: this is served as-is, and some of
// his screens are an iPad on WebKit 12.

(function () {
  'use strict'

  var script = document.currentScript
  var attr = function (el, name, fallback) {
    var v = el && el.getAttribute(name)
    return v === null || v === undefined ? fallback : v
  }
  var base = attr(script, 'data-base', '/auth')
  var PHONE = '(max-width: 560px)'

  // --- the popup's last stop ------------------------------------------------
  // This same file is loaded by the page the popup ends on. It carries the
  // result on a data attribute (no inline script: the CSP forbids it), reports
  // it to whoever opened the window, and gets out of the way.
  //
  // "Gets out of the way" is the load-bearing part, and it is why this is more
  // than four lines. Two of the three things this window can do are requests the
  // browser is free to refuse: it may have no `opener` to talk to (Safari severs
  // it, a COOP header severs it, and a browser that turned our popup into an
  // ordinary tab never gave us one), and `window.close()` only closes a window
  // the script opened - which, on iOS, none of these are, because every popup
  // there is a tab. Refuse both and the old code did nothing at all: the person
  // was left reading "You can close this window" on a page that would not close,
  // one tab away from the page they were actually on. That reads as a sign-in
  // that did not work.
  //
  // So: tell the opener if there is one, ask to close, and if we are still here
  // a moment later, BE the full-page flow - go to the page they started from.
  // Signed in either way; the only difference is which window they end up in.
  var body = document.body
  var result = body && body.getAttribute('data-yarber-auth-result')
  if (result) {
    var back = body.getAttribute('data-yarber-auth-next') || '/'
    var told = false
    if (window.opener && !window.opener.closed) {
      try {
        // Our own origin, never '*': anybody can window.open one of these, and a
        // wildcard target would hand the result to whoever did.
        window.opener.postMessage({
          type: 'yarber-auth',
          result: result,
          message: body.getAttribute('data-yarber-auth-message') || ''
        }, window.location.origin)
        told = true
      } catch (e) { /* an opener on another origin gets nothing, by design */ }
    }
    // A failure keeps its window and its words. Sending somebody back to the app
    // as though nothing happened is how a broken sign-in becomes a mystery.
    if (result === 'error') return
    if (told) {
      window.close()
      window.setTimeout(function () {
        if (!window.closed) window.location.replace(back)
      }, 800)
    } else {
      window.location.replace(back)
    }
    return
  }

  // --- state ----------------------------------------------------------------

  var state = { signedIn: false, user: null, accountUrl: null, loaded: false, blocked: false }
  var mounts = []
  var panel = null
  var backdrop = null
  var activeMount = null
  var pending = null // { popup, timer, kind }

  function emit(name, detail) {
    var ev
    try {
      ev = new CustomEvent(name, { detail: detail })
    } catch (e) {
      ev = document.createEvent('CustomEvent')
      ev.initCustomEvent(name, false, false, detail)
    }
    document.dispatchEvent(ev)
  }

  function label() {
    if (!state.signedIn) return 'sign in'
    var u = state.user || {}
    return u.name || u.email || 'account'
  }

  function render() {
    for (var i = 0; i < mounts.length; i++) {
      var m = mounts[i]
      m.button.textContent = label()
      m.button.className = 'ya-btn' + (state.signedIn ? ' ya-btn-user' : '')
      m.button.setAttribute('aria-expanded', activeMount === m ? 'true' : 'false')
    }
    if (panel) fillPanel()
  }

  // --- the menu -------------------------------------------------------------

  function ensurePanel() {
    if (panel) return panel
    // On document.body rather than beside the button on purpose: `position:
    // fixed` inside a transformed ancestor is positioned against that ancestor,
    // not the viewport, and plenty of themed pages transform something.
    backdrop = document.createElement('div')
    backdrop.className = 'ya-backdrop'
    backdrop.addEventListener('click', function () { close() })
    panel = document.createElement('div')
    panel.className = 'ya-panel'
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', 'Sign in')
    panel.addEventListener('click', onPanelClick)
    document.body.appendChild(backdrop)
    document.body.appendChild(panel)
    return panel
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  }

  function fillPanel() {
    if (!panel) return
    var here = encodeURIComponent(window.location.pathname + window.location.search)
    var html
    if (pending) {
      html = '<div class="ya-head">' + (pending.kind === 'signout' ? 'signing out' : 'signing in') + '</div>' +
        '<p class="ya-waiting">Waiting for the sign-in window<span class="ya-dots">…</span></p>' +
        '<button class="ya-item ya-quiet" data-action="cancel" type="button">cancel</button>'
    } else if (state.blocked) {
      html = '<div class="ya-head">popup blocked</div>' +
        '<p class="ya-note">Your browser blocked the sign-in window.</p>' +
        '<a class="ya-item" href="' + esc(base) + '/start?next=' + here + '">sign in on a full page</a>'
    } else if (state.signedIn) {
      var u = state.user || {}
      html = '<div class="ya-head">signed in</div>' +
        '<div class="ya-who"><strong>' + esc(u.name || u.email || 'you') + '</strong>' +
        (u.name && u.email ? '<span class="ya-email">' + esc(u.email) + '</span>' : '') + '</div>' +
        (state.accountUrl ? '<a class="ya-item" href="' + esc(state.accountUrl) + '" target="_blank" rel="noopener">manage account</a>' : '') +
        '<button class="ya-item ya-danger" data-action="signout" type="button">sign out</button>'
    } else {
      html = '<div class="ya-head">sign in</div>' +
        '<button class="ya-item ya-go" data-action="google" type="button">continue with Google</button>' +
        '<button class="ya-item" data-action="password" type="button">email &amp; password</button>' +
        '<p class="ya-note">Opens a small window. <a href="' + esc(base) + '/start?next=' + here + '">Use a full page instead</a></p>'
    }
    panel.innerHTML = html
  }

  function open(m) {
    if (!m) return
    ensurePanel()
    activeMount = m
    state.blocked = false
    fillPanel()
    panel.classList.add('ya-open')
    backdrop.classList.add('ya-open')
    position()
    render()
    var first = panel.querySelector('.ya-item')
    if (first && first.focus) first.focus()
  }

  function close() {
    if (!panel) return
    panel.classList.remove('ya-open')
    backdrop.classList.remove('ya-open')
    var mount = activeMount
    activeMount = null
    render()
    if (mount && mount.button.focus) mount.button.focus()
  }

  function isOpen() { return !!panel && panel.classList.contains('ya-open') }

  function position() {
    if (!panel || !activeMount) return
    var sheet = window.matchMedia && window.matchMedia(PHONE).matches
    panel.classList.toggle('ya-sheet', !!sheet)
    if (sheet) {
      // The sheet's position is entirely the stylesheet's business. Leaving an
      // inline left/top here would silently win over it.
      panel.style.left = ''
      panel.style.top = ''
      return
    }
    var r = activeMount.button.getBoundingClientRect()
    var width = panel.offsetWidth || 260
    var left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    panel.style.left = left + 'px'
    panel.style.top = (r.bottom + 8) + 'px'
  }

  function onPanelClick(e) {
    var el = e.target
    while (el && el !== panel && !el.getAttribute('data-action')) el = el.parentNode
    if (!el || el === panel) return
    var action = el.getAttribute('data-action')
    if (action === 'cancel') return cancel()
    if (action === 'signout') return signOut()
    if (action === 'google') return signIn('google')
    if (action === 'password') return signIn(null)
  }

  // --- the popup ------------------------------------------------------------

  function popupFeatures() {
    var w = 460
    var h = 660
    var left = Math.max(0, (window.screenX || 0) + Math.round(((window.outerWidth || w) - w) / 2))
    var top = Math.max(0, (window.screenY || 0) + Math.round(((window.outerHeight || h) - h) / 3))
    return 'width=' + w + ',height=' + h + ',left=' + left + ',top=' + top +
      ',menubar=no,toolbar=no,status=no,scrollbars=yes,resizable=yes'
  }

  function launch(url, kind) {
    // window.open has to be called synchronously inside the click, or every
    // browser treats it as an unrequested popup and blocks it. Some blockers
    // throw rather than answer null, so both count as blocked.
    var popup = null
    try {
      popup = window.open(url, 'yarber-auth', popupFeatures())
    } catch (e) { popup = null }
    if (!popup) {
      state.blocked = true
      pending = null
      fillPanel()
      return
    }
    // Ask the server every couple of seconds until this resolves, rather than
    // trusting the popup to report in. It usually does - but a
    // Cross-Origin-Opener-Policy header anywhere along the sign-in route puts
    // the popup in a different browsing context group, and then `window.opener`
    // is null, the message never arrives, AND `popup.closed` reads true from the
    // moment it navigates. Every signal from the window is a lie in that case;
    // our own session endpoint is not. Three minutes, then give up quietly.
    pending = { popup: popup, kind: kind, timer: null, before: state.signedIn, polls: 0 }
    pending.timer = window.setInterval(poll, 2000)
    fillPanel()
    if (popup.focus) popup.focus()
  }

  /**
   * One "has it landed yet?". Skipped while this page is in the background -
   * which on a phone is the whole time the sign-in window is up, because there
   * the window is a tab and we are the tab behind it. Nothing is lost by
   * skipping: coming back to the page polls immediately.
   */
  function poll() {
    if (!pending || document.hidden) return
    // Three minutes of *visible* waiting, then stop asking. Stop asking - not
    // close the window: somebody hunting for a password manager or a 2FA code
    // takes longer than this, and shutting the window in their face mid-sign-in
    // was the old behavior and was indefensible.
    if (++pending.polls > 90) return giveUp()
    var before = pending.before
    refresh().then(function () {
      if (pending && state.signedIn !== before) finish()
    })
  }

  function signIn(via) {
    var next = encodeURIComponent(window.location.pathname + window.location.search)
    launch(base + '/start?popup=1&next=' + next + (via ? '&via=' + encodeURIComponent(via) : ''), 'signin')
  }

  function signOut() {
    launch(base + '/signout?popup=1', 'signout')
  }

  /** They pressed cancel, so the window they asked for goes away with it. */
  function cancel() {
    if (pending) {
      window.clearInterval(pending.timer)
      try { pending.popup.close() } catch (e) { /* already gone */ }
      pending = null
    }
    fillPanel()
  }

  /** We stopped watching. Their window is theirs and stays open. */
  function giveUp() {
    if (!pending) return
    window.clearInterval(pending.timer)
    pending = null
    fillPanel()
  }

  /** It landed: stop watching, tidy the window away, and tell the page. */
  function finish() {
    if (!pending) return
    window.clearInterval(pending.timer)
    try { if (!pending.popup.closed) pending.popup.close() } catch (e) { /* already gone */ }
    pending = null
    close()
    emit('yarber-auth:change', { signedIn: state.signedIn, user: state.user })
    // A reload by default, because most of these pages are rendered by the
    // server and half of what is on them depends on who is asking. It is the
    // same page and the same scroll position - what it is NOT is a trip to a
    // login screen and back.
    if (shouldReload()) window.location.reload()
    else { fillPanel(); render() }
  }

  function shouldReload() {
    var m = activeMount || mounts[0]
    if (m && m.el.getAttribute('data-reload') === 'false') return false
    return attr(script, 'data-reload', 'true') !== 'false'
  }

  window.addEventListener('message', function (e) {
    // Same origin, and the window we actually opened. Without both checks any
    // page that can reach this one can claim a sign-in happened.
    if (e.origin !== window.location.origin) return
    if (!e.data || e.data.type !== 'yarber-auth') return
    if (!pending || e.source !== pending.popup) return
    // The message is only ever the fast path. What actually decides is the
    // session endpoint, so read it before acting on what the window claimed.
    refresh().then(finish)
  })

  // --- who is this ----------------------------------------------------------

  function refresh() {
    return fetch(base + '/me', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : { signedIn: false } })
      .then(function (data) {
        state.signedIn = !!data.signedIn
        state.user = data.user || null
        if (data.accountUrl) state.accountUrl = data.accountUrl
        state.loaded = true
        render()
        return state
      })
      .catch(function () { return state })
  }

  // --- mounting -------------------------------------------------------------

  function mount(el) {
    for (var i = 0; i < mounts.length; i++) if (mounts[i].el === el) return mounts[i]
    var button = document.createElement('button')
    button.type = 'button'
    button.className = 'ya-btn'
    button.setAttribute('aria-haspopup', 'dialog')
    button.setAttribute('aria-expanded', 'false')
    button.addEventListener('click', function (e) {
      e.preventDefault()
      if (isOpen() && activeMount && activeMount.el === el) close()
      else open(record)
    })
    el.appendChild(button)
    var record = { el: el, button: button }
    mounts.push(record)

    // The server usually already knows - it rendered the page - so trust what it
    // put on the element and skip the round trip. Without this the button says
    // "sign in" for a moment on every page load for somebody who is signed in.
    if (el.getAttribute('data-signed-in') === 'true') {
      state.signedIn = true
      state.user = { email: el.getAttribute('data-email'), name: el.getAttribute('data-name'), sub: null }
      state.loaded = true
    }
    if (el.getAttribute('data-account-url')) state.accountUrl = el.getAttribute('data-account-url')
    return record
  }

  function mountAll() {
    var els = document.querySelectorAll('[data-yarber-auth]')
    for (var i = 0; i < els.length; i++) mount(els[i])
    render()
    if (!state.loaded) refresh()
  }

  function ensureStyles() {
    var href = base + '/widget.css'
    var links = document.getElementsByTagName('link')
    for (var i = 0; i < links.length; i++) {
      if ((links[i].getAttribute('href') || '').indexOf('widget.css') !== -1) return
    }
    var link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = href
    document.head.appendChild(link)
  }

  // Coming back to this page is a reason to ask again. It covers every route by
  // which somebody can be signed in without this page hearing about it: a popup
  // that could never reach its opener, a phone that suspended us while the
  // sign-in tab was up, and the plain case of signing in on a different tab
  // entirely. Without it the button sits there saying "sign in" to somebody who
  // already is - which is exactly what "I had to open it on a new page" feels
  // like from the other side.
  //
  // A sign-in we started reloads the page, because that is what it asked for. A
  // change we merely discovered does not: he may be part-way through typing
  // something, and nothing he did asked this page to go away.
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return
    if (pending) return poll()
    var before = state.signedIn
    refresh().then(function () {
      if (state.signedIn !== before) {
        emit('yarber-auth:change', { signedIn: state.signedIn, user: state.user })
        if (isOpen()) fillPanel()
      }
    })
  })

  document.addEventListener('keydown', function (e) {
    if ((e.key === 'Escape' || e.keyCode === 27) && isOpen()) close()
  })
  window.addEventListener('resize', position)
  window.addEventListener('scroll', position, true)

  ensureStyles()
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountAll)
  else mountAll()

  window.yarberAuth = {
    state: state,
    open: function () { open(mounts[0]) },
    close: close,
    refresh: refresh,
    signIn: signIn,
    signOut: signOut,
    cancel: cancel,
    mountAll: mountAll,
  }
})()
