// Light or dark, and the highlight colour. Loaded in the head so the
(function () {
  "use strict";
  var THEMES = [["auto", "Device"], ["light", "Light"], ["dark", "Dark"]];
  var ACCENTS = [["yellow", "Yellow"], ["blue", "Blue"], ["green", "Green"], ["purple", "Purple"], ["orange", "Orange"], ["pink", "Pink"]];
  var root = document.documentElement;
  var dark = window.matchMedia("(prefers-color-scheme: dark)");

  var keeps = !root.hasAttribute("data-no-store");
  function read(key, allowed) {
    var value = null;
    try { value = keeps ? localStorage.getItem("notespice." + key) : null; } catch (e) { value = null; }
    for (var i = 0; i < allowed.length; i++) if (allowed[i][0] === value) return value;
    return allowed[0][0];
  }
  function write(key, value) {
    try { if (keeps) localStorage.setItem("notespice." + key, value); } catch (e) { }
  }

  var state = { theme: read("theme", THEMES), accent: read("accent", ACCENTS) };

  function apply() {
    var shown = state.theme === "auto" ? (dark.matches ? "dark" : "light") : state.theme;
    root.setAttribute("data-theme", shown);
    root.setAttribute("data-accent", state.accent);
  }
  function set(key, allowed, value) {
    for (var i = 0; i < allowed.length; i++) {
      if (allowed[i][0] === value) { state[key] = value; write(key, value); apply(); return; }
    }
  }

  dark.addEventListener("change", apply);
  apply();

  window.NotespiceLook = {
    themes: THEMES,
    accents: ACCENTS,
    theme: function () { return state.theme; },
    accent: function () { return state.accent; },
    setTheme: function (value) { set("theme", THEMES, value); },
    setAccent: function (value) { set("accent", ACCENTS, value); },
    pref: read,
    savePref: write,
  };
})();
