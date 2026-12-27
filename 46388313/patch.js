// The phone page's one way to redraw a region (WEB.md, How it runs: Redraws keep his place; #1198).
// Each region is drawn as an HTML string. patch(el, html) changes el in place to match it instead of
// replacing it: an element that is still there stays the same element, so a button under a finger stays
// that button and a field being typed in keeps its keyboard, cursor and text. The page never writes the
// value of the field that has focus.
(function () {
  "use strict";

  // What names an element among its siblings: its tag and the attributes the page builds rows and controls from.
  const KEYS = ["id", "class", "type", "data-fp", "data-fold", "data-tl", "data-path", "data-log", "data-id", "data-key", "data-press", "data-arg"];
  function key(n) {
    if (n.nodeType !== 1) return "#" + n.nodeType;
    return n.nodeName + KEYS.map(function (k) { return "|" + (n.getAttribute(k) || ""); }).join("");
  }
  // The same kind of node: an element of this tag (an input of this type) can be changed into the other.
  function kin(a, b) {
    if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false;
    return a.nodeName !== "INPUT" || a.getAttribute("type") === b.getAttribute("type");
  }
  function laterWith(list, from, k) {
    for (let j = from; j < list.length; j++) if (key(list[j]) === k) return true;
    return false;
  }

  // A select's choice in the new markup: the option marked selected, else the first.
  function chosen(sel) {
    const o = sel.querySelector("option[selected]") || sel.querySelector("option");
    return o ? o.getAttribute("value") !== null ? o.getAttribute("value") : o.textContent : "";
  }

  // Live node a takes on the new node b's text, attributes, children and, unless it has focus, its value.
  function morph(a, b) {
    if (a.nodeType !== 1) {
      if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
      return;
    }
    for (let i = a.attributes.length - 1; i >= 0; i--) {
      const name = a.attributes[i].name;
      if (!b.hasAttribute(name)) a.removeAttribute(name);
    }
    for (let i = 0; i < b.attributes.length; i++) {
      const at = b.attributes[i];
      if (a.getAttribute(at.name) !== at.value) a.setAttribute(at.name, at.value);
    }
    const editing = a === a.ownerDocument.activeElement;
    if (a.nodeName === "INPUT") {
      if (editing) return;
      if (a.type === "checkbox" || a.type === "radio") a.checked = b.hasAttribute("checked");
      else if (a.value !== (b.getAttribute("value") || "")) a.value = b.getAttribute("value") || "";
      return;
    }
    const pick = a.nodeName === "SELECT" ? chosen(b) : null; // before b's options move across
    children(a, b);
    if (pick !== null && !editing && a.value !== pick) a.value = pick;
  }

  // a's children become b's. A row added or removed keeps the rows after it: a node that matches a later one on
  // the other side marks an insert or a removal; otherwise the node in the same place is changed in place.
  function children(a, b) {
    const want = Array.prototype.slice.call(b.childNodes);
    let i = 0;
    while (i < want.length) {
      const live = a.childNodes;
      const d = live[i];
      const s = want[i];
      if (!d) {
        a.appendChild(s);
      } else if (key(d) === key(s)) {
        morph(d, s);
      } else if (laterWith(want, i + 1, key(d)) && !laterWith(live, i + 1, key(s))) {
        a.insertBefore(s, d); // s is new
      } else if (laterWith(live, i + 1, key(s)) && !laterWith(want, i + 1, key(d))) {
        a.removeChild(d); // d is gone; compare s again with the next live node
        continue;
      } else if (kin(d, s)) {
        morph(d, s);
      } else {
        a.replaceChild(s, d);
      }
      i++;
    }
    while (a.childNodes.length > want.length) a.removeChild(a.lastChild);
  }

  function patch(el, html) {
    const t = el.ownerDocument.createElement("template");
    t.innerHTML = html;
    children(el, t.content);
  }

  const PagePatch = { patch: patch };
  if (typeof module !== "undefined" && module.exports) module.exports = PagePatch;
  if (typeof globalThis !== "undefined") globalThis.PagePatch = PagePatch;
})();
