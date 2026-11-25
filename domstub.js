/**
 * A DOM small enough to hold the binder, hand-rolled on purpose.
 *
 * happy-dom would do this in one import, but it would then have to exist on the
 * live host too: deploy.sh runs `bun test` there before it will rebuild, so a
 * dev dependency missing from the live checkout turns into a refused
 * deploy. This project is stdlib-only Python and dependency-free JS by design,
 * and the surface i18n-dom.js actually touches is about sixty lines of it.
 *
 * Supports exactly the selectors the binder and these tests use: `tag`,
 * `[attr]`, `tag[attr]` and `#id`.
 */
class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.attributes = {};
    this.children = [];
    this.listeners = {};
    this._text = '';
    this.selected = false;
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name] : null;
  }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  removeAttribute(name) { delete this.attributes[name]; }

  get textContent() {
    if (this.children.length) return this.children.map(c => c.textContent).join('');
    return this._text;
  }
  set textContent(v) { this._text = String(v); this.children = []; }

  // The binder only ever assigns '' or a string of our own catalog text; there
  // is no parsing to do beyond emptying the element.
  get innerHTML() { return this._text; }
  set innerHTML(v) { this._text = String(v); this.children = []; }

  get value() { return this.attributes.value !== undefined ? this.attributes.value : this._value || ''; }
  set value(v) { this._value = String(v); this.attributes.value = String(v); }

  appendChild(child) { this.children.push(child); return child; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  dispatch(type) { (this.listeners[type] || []).forEach(fn => fn({ target: this })); }

  descendants() {
    return this.children.reduce((acc, c) => acc.concat([c], c.descendants()), []);
  }

  matches(selector) {
    const m = /^([a-zA-Z]*)(?:\[([^\]=]+)\])?(?:#([\w-]+))?$/.exec(selector.trim());
    if (!m) return false;
    const [, tag, attr, id] = m;
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    if (attr && !this.hasAttribute(attr)) return false;
    if (id && this.getAttribute('id') !== id) return false;
    return Boolean(tag || attr || id);
  }

  querySelectorAll(selector) {
    if (selector.startsWith('#')) {
      const id = selector.slice(1);
      return this.descendants().filter(e => e.getAttribute('id') === id);
    }
    return this.descendants().filter(e => e.matches(selector));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class Doc {
  constructor() {
    this.documentElement = new El('html', this);
    this.head = new El('head', this);
    this.body = new El('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.title = '';
  }
  createElement(tag) { return new El(tag, this); }
  querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  querySelector(sel) { return this.documentElement.querySelector(sel); }
}

/** `el('button', {'data-i18n': 'key'}, 'Back')` */
function el(doc, tag, attrs, text) {
  const node = doc.createElement(tag);
  Object.keys(attrs || {}).forEach(k => node.setAttribute(k, attrs[k]));
  if (text !== undefined) node.textContent = text;
  return node;
}

module.exports = { El, Doc, el };
